/**
 * 灵犀 LinkChat · Cloudflare Workers + KV 云端中继（灵犀码模型）
 *
 * 部署：
 *   1. Cloudflare 控制台新建 Worker，粘贴本文件；
 *   2. KV 命名空间绑定变量名 RELAY；
 *   3. 记下 Worker 域名（如 https://53clock.pages.dev），填进 App「连接 → 云端中继」。
 *
 * 模型：
 *   - 每个用户在云端拥有一个 6 位灵犀码 u/<code>，资料存 KV；
 *   - 发消息 = 往对方 u/<code>/inbox/ 写一条信封，对方轮询时取走即删，TTL 1 小时；
 *   - 群 = g/<gcode> 元数据（名称/简介/头像/群主/成员/验证问题答案）；
 *     群消息扇出到每个成员的收件箱，离线成员上线后补收；
 *   - 所有帧（好友申请/同意/拒绝/删除、群邀请/加群/退群/解散/更新、文件分片 fmeta/fchunk）都放在信封 frame 里原样转发。
 */

const KV_TTL = 3600;
const PROFILE_TTL = 7 * 24 * 3600;
const MAX_CODE = 16;
const MAX_BODY = 2 * 1024 * 1024;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });
}

function normCode(s) {
  return String(s || "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, MAX_CODE);
}

function msgId() {
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

async function listKeys(kv, prefix) {
  const out = [];
  let cursor;
  for (;;) {
    const r = await kv.list({ prefix, cursor, limit: 200 });
    out.push(...r.keys.map((k) => k.name));
    if (!r.list_continued) break;
    cursor = r.cursor;
  }
  return out;
}

function profileOf(u) {
  if (!u) return { name: "未知", bio: "", avatar: "av1", avd: "", color: 0 };
  return { name: u.name || "未知", bio: u.bio || "", avatar: u.avatar || "av1", avd: u.avd || "", color: Number(u.color || 0) };
}

async function getUser(kv, code) {
  const raw = await kv.get(`u/${code}`);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (_) { return null; }
}

async function getGroup(kv, gcode) {
  const raw = await kv.get(`g/${gcode}`);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (_) { return null; }
}

async function saveUser(kv, code, body) {
  const old = (await getUser(kv, code)) || {};
  const u = {
    code,
    dev: String(body.dev || old.dev || "").slice(0, 64),
    ...profileOf({ ...old, ...body, name: body.name || old.name }),
    updatedAt: Date.now(),
  };
  await kv.put(`u/${code}`, JSON.stringify(u), { expirationTtl: PROFILE_TTL });
  return u;
}

async function userGroups(kv, code) {
  const raw = await kv.get(`u/${code}/groups`);
  if (!raw) return [];
  try {
    const a = JSON.parse(raw);
    return Array.isArray(a) ? a : [];
  } catch (_) { return []; }
}

async function setUserGroups(kv, code, arr) {
  await kv.put(`u/${code}/groups`, JSON.stringify(Array.from(new Set(arr))), { expirationTtl: PROFILE_TTL * 4 });
}

async function addUserGroup(kv, code, gcode) {
  const gs = await userGroups(kv, code);
  if (!gs.includes(gcode)) { gs.push(gcode); await setUserGroups(kv, code, gs); }
}

function pubGroup(g) {
  return {
    code: g.code,
    name: g.name,
    bio: g.bio || "",
    avatar: g.avatar || "av1",
    owner: g.owner,
    ownerName: g.ownerName || "",
    memberCount: (g.members || []).length,
    verify: !!g.verify,
    vq: g.verify ? (g.vq || "") : "",
    dissolved: !!g.dissolved,
  };
}

async function pushInbox(kv, to, envelope) {
  await kv.put(`u/${to}/inbox/${envelope.id}`, JSON.stringify(envelope), { expirationTtl: KV_TTL });
}

async function fanout(kv, targets, envelope, skip) {
  for (const t of targets) {
    if (!t || t === skip) continue;
    await pushInbox(kv, t, envelope);
  }
}

export async function handleChat(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);
    const kv = env.CHAT || env.RELAY;
    if (!kv) return json({ ok: false, error: "KV 绑定 RELAY 未配置" }, 500);
    const path = url.pathname.replace(/\/+$/, "");

    try {
      if (path === "/api/ping") return json({ ok: true, time: Date.now() });

      if (path === "/api/register" && req.method === "POST") {
        const body = await req.json().catch(() => null);
        const code = normCode(body && body.code);
        if (!code) return json({ ok: false, error: "缺少灵犀码" }, 400);
        const u = await saveUser(kv, code, body);
        return json({ ok: true, user: u });
      }

      if (path === "/api/poll") {
        let body;
        if (req.method === "POST") body = await req.json().catch(() => null);
        const code = normCode((body && body.code) || url.searchParams.get("code"));
        if (!code) return json({ ok: false, error: "缺少灵犀码" }, 400);
        const u = await saveUser(kv, code, body || {});
        const keys = await listKeys(kv, `u/${code}/inbox/`);
        const msgs = [];
        for (const k of keys) {
          const raw = await kv.get(k);
          if (raw) {
            try {
              const e = JSON.parse(raw);
              if (e.from !== code) msgs.push(e);
            } catch (_) {}
          }
          await kv.delete(k);
        }
        msgs.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        const gcodes = await userGroups(kv, code);
        const groups = [];
        for (const gc of gcodes) {
          const g = await getGroup(kv, gc);
          if (g && !g.dissolved) groups.push(pubGroup(g));
        }
        return json({ ok: true, serverTime: Date.now(), user: u, groups, msgs });
      }

      if (path === "/api/send" && req.method === "POST") {
        if (Number(req.headers.get("Content-Length") || 0) > MAX_BODY) return json({ ok: false, error: "消息过大" }, 413);
        const body = await req.json().catch(() => null);
        if (!body) return json({ ok: false, error: "JSON 格式不对" }, 400);
        const from = normCode(body.from);
        const to = normCode(body.to);
        const frame = body.frame || {};
        if (!from || !to) return json({ ok: false, error: "缺少 from 或 to" }, 400);

        const fromUser = await saveUser(kv, from, { ...body, name: body.fromName || body.name });
        const envelope = { id: msgId(), ts: Date.now(), from, profile: profileOf(fromUser), frame };

        const g = await getGroup(kv, to);
        if (g) {
          if (g.dissolved) return json({ ok: false, error: "该群已被群主解散" }, 410);
          if (!(g.members || []).includes(from)) return json({ ok: false, error: "你不在这个群里" }, 403);
          await fanout(kv, g.members, envelope, from);
          return json({ ok: true, id: envelope.id, ts: envelope.ts });
        }

        const target = await getUser(kv, to);
        if (!target) return json({ ok: false, error: "对方灵犀码不存在或未连接过云端" }, 404);
        await pushInbox(kv, to, envelope);
        return json({ ok: true, id: envelope.id, ts: envelope.ts });
      }

      if (path === "/api/group/info") {
        let body;
        if (req.method === "POST") body = await req.json().catch(() => null);
        const gcode = normCode((body && body.gcode) || url.searchParams.get("gcode"));
        if (!gcode) return json({ ok: false, error: "缺少群灵犀码" }, 400);
        const g = await getGroup(kv, gcode);
        if (!g) return json({ ok: true, exists: false });
        return json({ ok: true, exists: true, group: pubGroup(g) });
      }

      if (path === "/api/group/create" && req.method === "POST") {
        const body = await req.json().catch(() => null);
        const code = normCode(body && body.code);
        const gcode = normCode(body && body.gcode);
        if (!code || !gcode) return json({ ok: false, error: "缺少灵犀码" }, 400);
        const existing = await getGroup(kv, gcode);
        if (existing) {
          if (existing.dissolved) return json({ ok: false, error: "dissolved", msg: "该群已被群主解散，换一个灵犀码" }, 410);
          return json({ ok: false, error: "exists", msg: "该群聊已存在", group: pubGroup(existing) }, 409);
        }
        const owner = await saveUser(kv, code, body);
        const g = {
          code: gcode,
          name: String(body.gname || "").trim().slice(0, 20) || ("群聊 " + gcode),
          bio: String(body.gbio || "").trim().slice(0, 60),
          avatar: String(body.gavatar || "av1").slice(0, 16),
          owner: code,
          ownerName: owner.name,
          members: [code],
          verify: !!body.verify,
          vq: String(body.vq || "").slice(0, 40),
          vanswer: String(body.vanswer || "").slice(0, 40),
          dissolved: false,
          created: Date.now(),
        };
        await kv.put(`g/${gcode}`, JSON.stringify(g));
        await addUserGroup(kv, code, gcode);
        return json({ ok: true, group: pubGroup(g) });
      }

      if (path === "/api/group/join" && req.method === "POST") {
        const body = await req.json().catch(() => null);
        const code = normCode(body && body.code);
        const gcode = normCode(body && body.gcode);
        if (!code || !gcode) return json({ ok: false, error: "缺少灵犀码" }, 400);
        const g = await getGroup(kv, gcode);
        if (!g) return json({ ok: false, error: "nosuch", msg: "群聊不存在，请确认灵犀码" }, 404);
        if (g.dissolved) return json({ ok: false, error: "dissolved", msg: "该群已被群主解散，无法加入" }, 410);
        const u = await saveUser(kv, code, body);
        const already = (g.members || []).includes(code);
        if (!already) {
          if (g.verify) {
            const ans = String(body.answer || "").trim();
            if (!ans || ans !== String(g.vanswer || "")) {
              return json({ ok: false, error: "wrong", msg: g.vq ? ("验证答案不正确：" + g.vq) : "验证答案不正确" }, 403);
            }
          }
          g.members = g.members || [];
          g.members.push(code);
          await kv.put(`g/${gcode}`, JSON.stringify(g));
          await addUserGroup(kv, code, gcode);
          const env = {
            id: msgId(), ts: Date.now(), from: code, profile: profileOf(u),
            frame: { t: "gjoin", g: gcode, name: u.name, bio: u.bio || "", avatar: u.avatar || "av1", avd: u.avd || "", color: Number(u.color || 0) },
          };
          await fanout(kv, g.members, env, code);
        }
        return json({ ok: true, group: pubGroup(g) });
      }

      if (path === "/api/group/leave" && req.method === "POST") {
        const body = await req.json().catch(() => null);
        const code = normCode(body && body.code);
        const gcode = normCode(body && body.gcode);
        const g = await getGroup(kv, gcode);
        if (!g) return json({ ok: false, error: "nosuch" }, 404);
        const u = (await getUser(kv, code)) || { name: code };
        if (body && body.dissolve && g.owner === code) {
          g.dissolved = true;
          await kv.put(`g/${gcode}`, JSON.stringify(g));
          const env = { id: msgId(), ts: Date.now(), from: code, profile: profileOf(u), frame: { t: "gdissolve", g: gcode, name: u.name } };
          await fanout(kv, g.members || [], env, code);
          for (const m of g.members || []) {
            const gs = await userGroups(kv, m);
            await setUserGroups(kv, m, gs.filter((x) => x !== gcode));
          }
          return json({ ok: true, dissolved: true });
        }
        g.members = (g.members || []).filter((m) => m !== code);
        await kv.put(`g/${gcode}`, JSON.stringify(g));
        const gs = await userGroups(kv, code);
        await setUserGroups(kv, code, gs.filter((x) => x !== gcode));
        const env = { id: msgId(), ts: Date.now(), from: code, profile: profileOf(u), frame: { t: "gquit", g: gcode, name: u.name } };
        await fanout(kv, g.members, env, code);
        return json({ ok: true });
      }

      if (path === "/api/group/update" && req.method === "POST") {
        const body = await req.json().catch(() => null);
        const code = normCode(body && body.code);
        const gcode = normCode(body && body.gcode);
        const g = await getGroup(kv, gcode);
        if (!g) return json({ ok: false, error: "nosuch" }, 404);
        if (g.dissolved) return json({ ok: false, error: "群已解散" }, 410);
        if (g.owner !== code) return json({ ok: false, error: "只有群主可以修改群资料" }, 403);
        if (body.gname !== undefined) g.name = String(body.gname || "").trim().slice(0, 20) || g.name;
        if (body.gbio !== undefined) g.bio = String(body.gbio || "").trim().slice(0, 60);
        if (body.gavatar !== undefined) g.avatar = String(body.gavatar || "av1").slice(0, 16);
        if (body.verify !== undefined) g.verify = !!body.verify;
        if (body.vq !== undefined) g.vq = String(body.vq || "").slice(0, 40);
        if (body.vanswer !== undefined) g.vanswer = String(body.vanswer || "").slice(0, 40);
        await kv.put(`g/${gcode}`, JSON.stringify(g));
        const u = (await getUser(kv, code)) || { name: code };
        const env = { id: msgId(), ts: Date.now(), from: code, profile: profileOf(u), frame: { t: "gupdate", g: gcode, group: pubGroup(g) } };
        await fanout(kv, g.members || [], env, code);
        return json({ ok: true, group: pubGroup(g) });
      }

      if (path === "/api/group/members") {
        let body;
        if (req.method === "POST") body = await req.json().catch(() => null);
        const gcode = normCode((body && body.gcode) || url.searchParams.get("gcode"));
        const code = normCode((body && body.code) || url.searchParams.get("code"));
        const g = await getGroup(kv, gcode);
        if (!g) return json({ ok: false, error: "nosuch" }, 404);
        if (code && !(g.members || []).includes(code)) return json({ ok: false, error: "你不在这个群里" }, 403);
        const members = [];
        for (const m of g.members || []) {
          const u = await getUser(kv, m);
          members.push({ code: m, ...profileOf(u), online: !!u && Date.now() - (u.updatedAt || 0) < 30000 });
        }
        return json({ ok: true, group: pubGroup(g), members });
      }

      return json({ ok: false, error: "路径不存在" }, 404);
    } catch (e) {
      return json({ ok: false, error: String((e && e.message) || e) }, 500);
    }
}
