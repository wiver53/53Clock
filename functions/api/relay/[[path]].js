/* ============================================================
   53Clock 云端中转接口 · Cloudflare Pages Functions（CDF 专属）
   ------------------------------------------------------------
   文件路径：functions/api/relay/[[path]].js
   路由：
     POST /api/relay/<码>/chunk?id=&name=&i=&n=&size=   上传分片
     GET  /api/relay/<码>/poll?dev=<设备ID>             接收端列出可下载文件
     GET  /api/relay/<码>/file/<id>?dev=<设备ID>        下载（记录设备，不删除）
     GET  /api/relay/<码>/del/<id>                      删除文件（全局生效）
     GET  /api/relay/<码>/stats                         发送端查看各文件被几台设备接收

   部署前需在 Pages 项目里绑定：
     KV namespace  ->  RELAY   （存元数据、小文件分片、设备下载记录）
     R2 bucket     ->  BUCKET  （可选，大于 20MB 的文件用它）
   没绑 RELAY 时接口返回 503；GitHub 版不部署此文件。

   过期策略：KV 写入带 expirationTtl=3600（1 小时兜底清理）。
   ★ 下载不再触发删除：文件会一直留在中转里，直到有人点「删除」
     或 1 小时到期。同一码可被多台设备同时接收。
   KV 单值上限 25MB，所以大文件必须走 R2。
   ============================================================ */
const TTL = 3600;
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Max-Age": "86400"
};
const J = (obj, code = 200) => new Response(JSON.stringify(obj), {
  status: code, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" }
});
const kMeta = (c, id) => `${c}/${id}/meta`;
const kDone = (c, id) => `${c}/${id}/done`;
const kPart = (c, id, i) => `${c}/${id}/p${i}`;
const kDl   = (c, id) => `${c}/${id}/dl`;     // 下载设备记录：{ devId: timestamp, ... }

const devOf = q => (String(q.get("dev") || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "anon");

/** 列出该码下所有「已传完」文件的元数据 */
async function listMeta(KV, code) {
  const list = await KV.list({ prefix: `${code}/` });
  const ids = new Set();
  for (const k of list.keys) if (k.name.endsWith("/done")) ids.add(k.name.split("/")[1]);
  const out = [];
  for (const id of ids) {
    const m = await KV.get(kMeta(code, id), "json");
    if (m) out.push(m);
  }
  return out;
}
/** 读某文件的下载设备表 */
async function dlMap(KV, code, id) {
  return (await KV.get(kDl(code, id), "json")) || {};
}
/** 彻底清除一个文件（元数据 / 完成标记 / 下载记录 / 全部分片） */
async function purge(KV, R2, code, m) {
  const jobs = [
    KV.delete(kMeta(code, m.id)),
    KV.delete(kDone(code, m.id)),
    KV.delete(kDl(code, m.id))
  ];
  for (let i = 0; i < m.n; i++) {
    const key = kPart(code, m.id, i);
    jobs.push(m.big && R2 ? R2.delete(key) : KV.delete(key));
  }
  await Promise.allSettled(jobs);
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

  /* 上传一片：POST /api/relay/<码>/chunk?id=&name=&i=&n=&size= */
  if (action === "chunk" && request.method === "POST") {
    const id = String(q.get("id") || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const i = Number(q.get("i")), n = Number(q.get("n")), size = Number(q.get("size") || 0);
    const name = String(q.get("name") || "download").replace(/[\\/\x00-\x1f]/g, "_").slice(0, 180);
    if (!id || !Number.isInteger(i) || !Number.isInteger(n) || i < 0 || n < 1 || i >= n) return J({ error: "参数不合法" }, 400);

    const big = size > 20 * 1024 * 1024;          // 20MB 以上走 R2
    if (big && !R2) return J({ error: "大文件需绑定 R2 bucket（BUCKET）" }, 413);
    const buf = await request.arrayBuffer();
    const key = kPart(code, id, i);
    if (big) await R2.put(key, buf);
    else await KV.put(key, buf, { expirationTtl: TTL });

    if (i === 0 || !(await KV.get(kMeta(code, id)))) {
      await KV.put(kMeta(code, id), JSON.stringify({ id, name, size, n, big, at: Date.now() }), { expirationTtl: TTL });
    }
    if (i === n - 1) await KV.put(kDone(code, id), "1", { expirationTtl: TTL });
    return J({ ok: true, i, n });
  }

  /* 接收端列出可下载文件：GET /api/relay/<码>/poll?dev=<设备ID>
     返回 downloaded=本机是否已下载过、receivers=已被几台设备接收 */
  if (action === "poll") {
    const dev = devOf(q);
    const metas = await listMeta(KV, code);
    const files = [];
    for (const m of metas) {
      const dl = await dlMap(KV, code, m.id);
      files.push({
        id: m.id, name: m.name, size: m.size, at: m.at,
        downloaded: !!dl[dev], receivers: Object.keys(dl).length
      });
    }
    return J({ files });
  }

  /* 发送端查看接收统计：GET /api/relay/<码>/stats
     列出该码下每个文件被几台设备接收（devs 为设备 ID 列表） */
  if (action === "stats") {
    const metas = await listMeta(KV, code);
    const files = [];
    for (const m of metas) {
      const dl = await dlMap(KV, code, m.id);
      files.push({
        id: m.id, name: m.name, size: m.size, at: m.at,
        receivers: Object.keys(dl).length, devs: Object.keys(dl)
      });
    }
    return J({ files });
  }

  /* 下载文件：GET /api/relay/<码>/file/<id>?dev=<设备ID>
     ★ 只记录下载设备，不删除文件；其他设备仍可继续下载 */
  if (action === "file") {
    const id = String(seg[2] || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const dev = devOf(q);
    const m = await KV.get(kMeta(code, id), "json");
    if (!m) return J({ error: "文件不存在或已过期" }, 404);
    const parts = [];
    for (let i = 0; i < m.n; i++) {
      const key = kPart(code, id, i);
      const b = m.big && R2 ? (await R2.get(key)) : null;
      const buf = m.big ? (b ? await b.arrayBuffer() : null) : await KV.get(key, "arrayBuffer");
      if (!buf) return J({ error: "分片缺失或已过期" }, 404);
      parts.push(buf);
    }
    const blob = new Blob(parts, { type: "application/octet-stream" });
    // 记录这台设备已下载（续期下载记录，兜底 TTL 仍由分片/meta 控制）
    const dl = await dlMap(KV, code, id);
    if (!dl[dev]) {
      dl[dev] = Date.now();
      await KV.put(kDl(code, id), JSON.stringify(dl), { expirationTtl: TTL });
    }
    return new Response(blob, {
      headers: {
        ...CORS, "Content-Type": "application/octet-stream", "Content-Length": String(blob.size),
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(m.name)}`
      }
    });
  }

  /* 删除文件：GET /api/relay/<码>/del/<id>
     ★ 全局生效：删完后所有设备都看不到、也下载不了 */
  if (action === "del") {
    const id = String(seg[2] || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const m = await KV.get(kMeta(code, id), "json");
    if (m) await purge(KV, R2, code, m);
    return J({ ok: true });
  }

  return J({ error: "no such action" }, 404);
}
