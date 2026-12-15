/* ============================================================
   53Clock 云端中转接口 · Cloudflare Pages Functions（CDF 专属）
   ------------------------------------------------------------
   文件路径：functions/api/relay/[[path]].js
   路由：
     POST /api/relay/<码>/admin?pw=<hash>                   设置/清除管理员密码（空 hash=清除）
     POST /api/relay/<码>/chunk?id=&name=&i=&n=&size=       上传分片（15MB/片，存 KV）
     GET  /api/relay/<码>/poll?dev=<设备ID>                 接收端列出文件（含 n / locked）
     GET  /api/relay/<码>/part/<id>/<i>?dev=<设备ID>        下载单个分片（接收端并行下载后本地合成）
     GET  /api/relay/<码>/file/<id>?dev=<设备ID>            兼容：服务端合成整体下载
     GET  /api/relay/<码>/del/<id>?pw=<hash>                删除（设了密码时校验）
     GET  /api/relay/<码>/stats                             发送端查看各文件被几台设备接收

   部署前需在 Pages 项目里绑定：
     KV namespace  ->  RELAY   （存元数据、分片、设备下载记录、管理员密码哈希）
   说明：分片固定 15MB，单值远小于 KV 25MB 上限，因此不再需要 R2。
   兼容老数据：meta.big=true 的分片仍优先从可选 BUCKET(R2) 读取。

   过期策略：所有 KV 写入带 expirationTtl=3600（1 小时兜底清理）。
   ★ 下载不再触发删除：文件一直留在中转，直到有人删除或 1 小时到期。
     同一码可被多台设备同时接收。删除需要管理员密码（若发送端设置了）。
   ============================================================ */
const TTL = 3600;          // 主数据兜底过期：1 小时
const CACHE_TTL = 60;      // 聚合缓存：Cloudflare KV 的 expirationTtl 硬性下限就是 60 秒，不可再小！
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Max-Age": "86400"
};
const J = (obj, code = 200) => new Response(JSON.stringify(obj), {
  status: code, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});
const BIN = (buf, name) => new Response(buf, {
  headers: {
    ...CORS, "Content-Type": "application/octet-stream", "Cache-Control": "no-store",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name || "download")}`
  }
});
const kMeta = (c, id) => `${c}/${id}/meta`;
const kDone = (c, id) => `${c}/${id}/done`;
const kPart = (c, id, i) => `${c}/${id}/p${i}`;
const kDl   = (c, id) => `${c}/${id}/dl`;     // 下载设备记录：{ devId: timestamp, ... }
const kIdx  = c => `${c}/__idx`;              // 文件索引：完成文件的 id 数组，避免高频 KV.list()
const kCache = c => `${c}/__pollcache`;       // poll 聚合短缓存，压低读次数
const kAdmin = c => `${c}/__admin`;           // 管理员密码哈希（空=无锁）

const devOf = q => (String(q.get("dev") || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "anon");

/** 把 id 加入索引（含竞争重试，避免并发上传丢索引） */
async function idxAdd(KV, code, id) {
  for (let t = 0; t < 5; t++) {
    const cur = await KV.get(kIdx(code), "json");
    const arr = Array.isArray(cur) ? cur : [];
    if (arr.includes(id)) return;
    arr.push(id);
    const before = JSON.stringify(cur);
    await KV.put(kIdx(code), JSON.stringify(arr), { expirationTtl: TTL });
    await KV.delete(kCache(code));
    const check = await KV.get(kIdx(code), "json");
    if (JSON.stringify(check) === JSON.stringify(arr)) return;
  }
}
async function idxRemove(KV, code, id) {
  for (let t = 0; t < 5; t++) {
    const cur = await KV.get(kIdx(code), "json");
    const arr = Array.isArray(cur) ? cur.filter(x => x !== id) : [];
    await KV.put(kIdx(code), JSON.stringify(arr), { expirationTtl: TTL });
    await KV.delete(kCache(code));
    const check = await KV.get(kIdx(code), "json");
    if (JSON.stringify(check) === JSON.stringify(arr)) return;
  }
}

/** 列出该码下所有「已传完」文件的元数据（优先读索引，避免 KV.list） */
async function listMeta(KV, code) {
  let ids = await KV.get(kIdx(code), "json");
  if (!Array.isArray(ids)) {
    const list = await KV.list({ prefix: `${code}/` });
    ids = [];
    for (const k of list.keys) if (k.name.endsWith("/done")) ids.push(k.name.split("/")[1]);
    await KV.put(kIdx(code), JSON.stringify(ids), { expirationTtl: TTL });
  }
  const out = [];
  for (const id of ids) {
    const m = await KV.get(kMeta(code, id), "json");
    if (m) out.push(m);
  }
  return out;
}
async function dlMap(KV, code, id) { return (await KV.get(kDl(code, id), "json")) || {}; }
/** 通用文件清单（含下载设备表），聚合缓存（KV 下限 60s，+ 写入点主动失效），poll/stats 共用 */
async function buildList(KV, code) {
  const cached = await KV.get(kCache(code), "json");
  if (cached && Array.isArray(cached.files)) return cached.files;
  const metas = await listMeta(KV, code);
  const files = [];
  for (const m of metas) {
    const dl = await dlMap(KV, code, m.id);
    files.push({ id: m.id, name: m.name, size: m.size, n: m.n || 1, big: !!m.big, at: m.at, dl });
  }
  // ⚠ Cloudflare KV expirationTtl 最小值为 60 秒：写更小(如 6)会抛异常(错误码 11001)，
  //   使 buildList 抛错 → poll / stats 接口全部返回 500。用 CACHE_TTL 常量；
  //   实时性不依赖 TTL 到期，而由各写入点的 invalidate() 主动失效保证。
  await KV.put(kCache(code), JSON.stringify({ files }), { expirationTtl: CACHE_TTL });
  return files;
}
function invalidate(KV, code) { return KV.delete(kCache(code)); }
/** 彻底清除一个文件（元数据 / 完成标记 / 下载记录 / 全部分片） */
async function purge(KV, R2, code, m) {
  const jobs = [
    KV.delete(kMeta(code, m.id)),
    KV.delete(kDone(code, m.id)),
    KV.delete(kDl(code, m.id))
  ];
  for (let i = 0; i < (m.n || 1); i++) {
    const key = kPart(code, m.id, i);
    jobs.push(m.big && R2 ? R2.delete(key) : KV.delete(key));
  }
  await Promise.allSettled(jobs);
}
/** 读单个分片（兼容老 R2 数据） */
async function readPart(KV, R2, code, m, i) {
  const key = kPart(code, m.id, i);
  if (m.big && R2) {
    const o = await R2.get(key);
    return o ? await o.arrayBuffer() : null;
  }
  return await KV.get(key, "arrayBuffer");
}

export async function onRequest(ctx) {
  const { request, env, params } = ctx;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const KV = env.RELAY, R2 = env.BUCKET;
  if (!KV) return J({ error: "中转服务未配置 KV（绑定名 RELAY）" }, 503);

  const seg = (params.path || []).filter(Boolean);
  const code = String(seg[0] || "PUBLIC").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12) || "PUBLIC";
  const action = seg[1] || "";
  const url = new URL(request.url);
  const q = url.searchParams;

  /* 设置管理员密码：POST /api/relay/<码>/admin?pw=<hash>（空=清除） */
  if (action === "admin" && request.method === "POST") {
    const pw = String(q.get("pw") || "").replace(/[^a-f0-9]/g, "").slice(0, 32);
    if (pw) await KV.put(kAdmin(code), pw, { expirationTtl: TTL });
    else await KV.delete(kAdmin(code));
    await invalidate(KV, code);
    return J({ ok: true, locked: !!pw });
  }

  /* 上传一片：POST /api/relay/<码>/chunk?id=&name=&i=&n=&size=
     固定 15MB 分片，单片 ≤ KV 25MB 上限，统一走 KV（不再强制 R2） */
  if (action === "chunk" && request.method === "POST") {
    const id = String(q.get("id") || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const i = Number(q.get("i")), n = Number(q.get("n")), size = Number(q.get("size") || 0);
    const name = String(q.get("name") || "download").replace(/[\\/\x00-\x1f]/g, "_").slice(0, 180);
    if (!id || !Number.isInteger(i) || !Number.isInteger(n) || i < 0 || n < 1 || i >= n) return J({ error: "参数不合法" }, 400);
    const buf = await request.arrayBuffer();
    if (buf.byteLength > 25 * 1024 * 1024) return J({ error: "单片超过 KV 25MB 上限" }, 413);
    const key = kPart(code, id, i);
    await KV.put(key, buf, { expirationTtl: TTL });

    if (i === 0 || !(await KV.get(kMeta(code, id)))) {
      await KV.put(kMeta(code, id), JSON.stringify({ id, name, size, n, big: false, at: Date.now() }), { expirationTtl: TTL });
    }
    if (i === n - 1) {
      await KV.put(kDone(code, id), "1", { expirationTtl: TTL });
      await idxAdd(KV, code, id);
    }
    return J({ ok: true, i, n });
  }

  /* 接收端列出可下载文件：GET /api/relay/<码>/poll?dev=<设备ID>
     files[].n = 分片数；顶层 locked = 是否设了管理员密码 */
  if (action === "poll") {
    const dev = devOf(q);
    const rows = await buildList(KV, code);
    const files = rows.map(m => ({
      id: m.id, name: m.name, size: m.size, n: m.n || 1, at: m.at,
      downloaded: !!(m.dl && m.dl[dev]), receivers: Object.keys(m.dl || {}).length
    }));
    const adminHash = await KV.get(kAdmin(code));
    return J({ files, locked: !!adminHash });
  }

  /* 发送端查看接收统计：GET /api/relay/<码>/stats */
  if (action === "stats") {
    const rows = await buildList(KV, code);
    const files = rows.map(m => {
      const devs = Object.keys(m.dl || {});
      return { id: m.id, name: m.name, size: m.size, n: m.n || 1, at: m.at, receivers: devs.length, devs };
    });
    return J({ files });
  }

  /* 下载单个分片：GET /api/relay/<码>/part/<id>/<i>?dev=<设备ID>
     接收端并行取回所有分片后本地合成；i=0 时记录下载设备 */
  if (action === "part") {
    const id = String(seg[2] || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const i = Number(seg[3]);
    const dev = devOf(q);
    const m = await KV.get(kMeta(code, id), "json");
    if (!m || !Number.isInteger(i) || i < 0 || i >= (m.n || 1)) return J({ error: "分片不存在或已过期" }, 404);
    const buf = await readPart(KV, R2, code, m, i);
    if (!buf) return J({ error: "分片缺失或已过期" }, 404);
    if (i === 0) {
      const dl = await dlMap(KV, code, id);
      if (!dl[dev]) {
        dl[dev] = Date.now();
        await KV.put(kDl(code, id), JSON.stringify(dl), { expirationTtl: TTL });
        await invalidate(KV, code);
      }
    }
    return BIN(buf, (m.name || "part") + ".part" + i);
  }

  /* 兼容旧下载：GET /api/relay/<码>/file/<id>?dev=  服务端合成整体返回 */
  if (action === "file") {
    const id = String(seg[2] || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const dev = devOf(q);
    const m = await KV.get(kMeta(code, id), "json");
    if (!m) return J({ error: "文件不存在或已过期" }, 404);
    const parts = [];
    for (let i = 0; i < (m.n || 1); i++) {
      const buf = await readPart(KV, R2, code, m, i);
      if (!buf) return J({ error: "分片缺失或已过期" }, 404);
      parts.push(buf);
    }
    const blob = new Blob(parts, { type: "application/octet-stream" });
    const dl = await dlMap(KV, code, id);
    if (!dl[dev]) {
      dl[dev] = Date.now();
      await KV.put(kDl(code, id), JSON.stringify(dl), { expirationTtl: TTL });
      await invalidate(KV, code);
    }
    return new Response(blob, {
      headers: {
        ...CORS, "Content-Type": "application/octet-stream", "Content-Length": String(blob.size), "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(m.name)}`
      }
    });
  }

  /* 删除文件：GET /api/relay/<码>/del/<id>?pw=<hash>
     ★ 若该码设了管理员密码，pw 必须匹配，否则 403；全局生效 */
  if (action === "del") {
    const id = String(seg[2] || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const adminHash = await KV.get(kAdmin(code));
    if (adminHash) {
      const pw = String(q.get("pw") || "").replace(/[^a-f0-9]/g, "").slice(0, 32);
      if (pw !== adminHash) return J({ error: "管理员密码错误" }, 403);
    }
    const m = await KV.get(kMeta(code, id), "json");
    if (m) {
      await purge(KV, R2, code, m);
      await idxRemove(KV, code, id);
    }
    return J({ ok: true });
  }

  return J({ error: "no such action" }, 404);
}
