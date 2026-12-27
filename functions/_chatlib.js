/**
 * 灵犀 LinkChat · 云端中继共享逻辑（嵌入 53Clock Pages Functions）
 * KV 绑定：优先 CHAT，兼容 RELAY
 * 路由（由 functions/api/*.js 分发）：
 *   GET  /api/ping
 *   GET  /api/poll?code=<码>&dev=<uid>
 *   POST /api/send
 *   GET  /api/users?code=<码>
 */
const KV_TTL = 3600;
const MAX_CODE = 24;
const MAX_DEV = 64;
const MAX_BODY = 2 * 1024 * 1024;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400"
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS }
  });
}
function normCode(s) {
  return String(s || "").trim().replace(/[^A-Za-z0-9_-]/g, "").slice(0, MAX_CODE);
}
function normDev(s) {
  return String(s || "").trim().replace(/[^A-Za-z0-9_:-]/g, "").slice(0, MAX_DEV);
}
function msgId() {
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}
async function listKeys(kv, prefix) {
  const out = [];
  let cursor;
  for (;;) {
    const r = await kv.list({ prefix, cursor, limit: 200 });
    out.push(...r.keys.map(k => k.name));
    if (!r.list_continued) break;
    cursor = r.cursor;
  }
  return out;
}
async function readInbox(kv, code, dev) {
  const targets = [`${code}/inbox/${dev}/`, `${code}/inbox/*/`];
  const keys = [];
  for (const p of targets) keys.push(...(await listKeys(kv, p)));
  const msgs = [];
  for (const k of keys) {
    const raw = await kv.get(k);
    if (raw) {
      try { msgs.push(JSON.parse(raw)); } catch (_) { }
    }
    await kv.delete(k);
  }
  msgs.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  return msgs;
}
async function readUsers(kv, code) {
  const keys = await listKeys(kv, `${code}/u/`);
  const users = [];
  for (const k of keys) {
    const raw = await kv.get(k);
    if (raw) {
      try { users.push(JSON.parse(raw)); } catch (_) { }
    }
  }
  return users;
}
async function saveProfile(kv, code, dev, body) {
  if (!dev) return;
  const profile = {
    dev,
    name: String(body.fromName || body.name || dev).slice(0, 20),
    bio: String(body.bio || "").slice(0, 120),
    avatar: String(body.avatar || "av1").slice(0, 16),
    avd: String(body.avd || ""),
    color: Number(body.color || 0),
    port: Number(body.port || 0),
    online: true,
    lastTs: Date.now()
  };
  await kv.put(`${code}/u/${dev}`, JSON.stringify(profile), { expirationTtl: KV_TTL });
}

/** 由各路由文件调用，path 为接口名：ping / poll / send / users */
export async function handleChat(ctx, path) {
  const { request, env } = ctx;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const kv = env.CHAT || env.RELAY;
  if (!kv) return json({ ok: false, error: "KV binding CHAT 未配置" }, 500);
  const url = new URL(request.url);
  try {
    if (path === "ping") return json({ ok: true, time: Date.now() });

    if (path === "poll") {
      const code = normCode(url.searchParams.get("code"));
      const dev = normDev(url.searchParams.get("dev"));
      if (!code || !dev) return json({ ok: false, error: "缺少 code 或 dev" }, 400);
      const msgs = await readInbox(kv, code, dev);
      const users = await readUsers(kv, code);
      return json({ ok: true, serverTime: Date.now(), users, msgs });
    }

    if (path === "users") {
      const code = normCode(url.searchParams.get("code"));
      if (!code) return json({ ok: false, error: "缺少 code" }, 400);
      return json({ ok: true, users: await readUsers(kv, code) });
    }

    if (path === "send") {
      if (request.body && Number(request.headers.get("Content-Length") || 0) > MAX_BODY) {
        return json({ ok: false, error: "消息过大" }, 413);
      }
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ ok: false, error: "JSON 格式不对" }, 400);
      const code = normCode(body.code);
      const from = normDev(body.from);
      const to = String(body.to || "*").trim() === "*" ? "*" : normDev(body.to);
      if (!code || !from || !to) return json({ ok: false, error: "缺少 code/from/to" }, 400);
      await saveProfile(kv, code, from, body);
      const frame = body.frame || body;
      const envelope = {
        id: msgId(),
        ts: Date.now(),
        from,
        frame,
        profile: {
          name: String(body.fromName || body.name || frame.name || from).slice(0, 20),
          bio: String(body.bio || "").slice(0, 120),
          avatar: String(body.avatar || "av1").slice(0, 16),
          avd: String(body.avd || ""),
          color: Number(body.color || 0),
          port: Number(body.port || 0)
        }
      };
      if (to === "*") {
        const users = await readUsers(kv, code);
        const targets = users.filter(u => u.dev && u.dev !== from).map(u => u.dev);
        if (targets.length === 0) targets.push("*");
        for (const t of targets) {
          await kv.put(`${code}/inbox/${t}/${envelope.id}`, JSON.stringify(envelope), { expirationTtl: KV_TTL });
        }
      } else {
        await kv.put(`${code}/inbox/${to}/${envelope.id}`, JSON.stringify(envelope), { expirationTtl: KV_TTL });
      }
      return json({ ok: true, id: envelope.id, ts: envelope.ts });
    }

    return json({ ok: false, error: "路径不存在" }, 404);
  } catch (e) {
    return json({ ok: false, error: String(e && e.message || e) }, 500);
  }
}
