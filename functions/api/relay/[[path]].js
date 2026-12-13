/* ============================================================
   53Clock 云端中转接口 · Cloudflare Pages Functions（CDF 专属）
   ------------------------------------------------------------
   文件路径：functions/api/relay/[[path]].js
   路由：/api/relay/<码>/chunk | /poll | /file/<id>

   部署前需在 Pages 项目里绑定：
     KV namespace  ->  RELAY   （存元数据与小文件分片）
     R2 bucket      ->  BUCKET  （可选，大于 20MB 的文件用它）
   没绑 RELAY 时接口返回 503；GitHub 版不部署此文件。

   过期：KV 写入带 expirationTtl=3600（1 小时自动过期）；
        文件被取走后立即删除全部分片（下载后自动清理）。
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

  /* 列出可接收的文件：GET /api/relay/<码>/poll */
  if (action === "poll") {
    const list = await KV.list({ prefix: `${code}/` });
    const ids = new Set();
    for (const k of list.keys) if (k.name.endsWith("/done")) ids.add(k.name.split("/")[1]);
    const files = [];
    for (const id of ids) {
      const m = await KV.get(kMeta(code, id), "json");
      if (m) files.push({ id: m.id, name: m.name, size: m.size, at: m.at });
    }
    return J({ files });
  }

  /* 取走文件：GET /api/relay/<码>/file/<id> */
  if (action === "file") {
    const id = String(seg[2] || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const m = await KV.get(kMeta(code, id), "json");
    if (!m) return J({ error: "文件不存在或已过期" }, 404);
    const parts = [];
    for (let i = 0; i < m.n; i++) {
      const key = kPart(code, id, i);
      const b = m.big ? (await R2.get(key)) : null;
      const buf = m.big ? (b ? await b.arrayBuffer() : null) : await KV.get(key, "arrayBuffer");
      if (!buf) return J({ error: "分片缺失或已过期" }, 404);
      parts.push(buf);
    }
    const blob = new Blob(parts, { type: "application/octet-stream" });
    // 下载后自动清理（KV 的 expirationTtl 负责超时兜底）
    const jobs = [KV.delete(kMeta(code, id)), KV.delete(kDone(code, id))];
    for (let i = 0; i < m.n; i++) {
      const key = kPart(code, id, i);
      jobs.push(m.big ? R2.delete(key) : KV.delete(key));
    }
    await Promise.allSettled(jobs);
    return new Response(blob, {
      headers: {
        ...CORS, "Content-Type": "application/octet-stream", "Content-Length": String(blob.size),
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(m.name)}`
      }
    });
  }

  return J({ error: "no such action" }, 404);
}
