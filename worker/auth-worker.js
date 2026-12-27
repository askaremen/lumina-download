// 光屿开源下载后端（Cloudflare Worker）
// 邮箱验证码注册 + 邮箱/密码登录 / 会员状态 / 搜索加速代理 / 收藏同步（KV）
// 密钥只放 Worker Secrets：SESSION_SECRET / ADMIN_SECRET / GITHUB_TOKEN / BREVO_API_KEY
const SITE = "https://gh.guangyulumina.dpdns.org";
const ALLOWED = ["https://gh.guangyulumina.dpdns.org", "https://lumina-download.pages.dev", "https://askaremen.github.io"];
let cors = {};
function setCors(req) {
  const origin = req.headers.get("origin") || "";
  cors = {
    "access-control-allow-origin": ALLOWED.includes(origin) ? origin : ALLOWED[0],
    "access-control-allow-credentials": "true",
    "access-control-allow-headers": "content-type",
    "vary": "Origin",
  };
}
const json = (o, status = 200, extra = {}) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...cors, ...extra } });
const enc = new TextEncoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function hashPassword(password, saltB64) {
  const salt = saltB64 ? unb64(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, key, 256);
  return { salt: b64(salt), hash: b64(bits) };
}
async function sign(env, payload) {
  const key = await crypto.subtle.importKey("raw", enc.encode(env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return payload + "." + [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function sessionCookie(value, maxAge) {
  return `lumina_session=${value}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=${maxAge}`;
}
async function currentUser(env, req) {
  const m = (req.headers.get("cookie") || "").match(/lumina_session=([^;]+)/);
  if (!m) return null;
  const token = decodeURIComponent(m[1]);
  const payload = token.split(".")[0];
  if ((await sign(env, payload)) !== token) return null;
  try {
    const u = JSON.parse(atob(payload));
    return u.exp < Date.now() ? null : u;
  } catch { return null; }
}
async function makeSession(env, user) {
  const payload = btoa(JSON.stringify({ email: user.email, username: user.username, exp: Date.now() + 30 * 864e5 }));
  return sessionCookie(encodeURIComponent(await sign(env, payload)), 30 * 86400);
}
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || "");

async function sendCode(env, email, code) {
  // Brevo 免费版：验证单个发件邮箱即可给任意用户发信（300 封/天）
  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { name: "光屿开源下载", email: env.SENDER_EMAIL || "champlintremaine2@gmail.com" },
      to: [{ email }],
      subject: `【光屿开源下载】验证码 ${code}`,
      textContent: `你的验证码是 ${code}，10 分钟内有效。如非本人操作请忽略。`,
    }),
  });
  if (!r.ok) throw new Error("mail failed " + r.status);
}

export default {
  async fetch(req, env) {
    setCors(req);
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};

    // 发送注册验证码（任意邮箱）
    if (url.pathname === "/auth/code" && req.method === "POST") {
      const email = String(body.email || "").trim().toLowerCase();
      if (!validEmail(email)) return json({ error: "邮箱格式不正确" }, 400);
      if (await env.KV.get("user:" + email)) return json({ error: "该邮箱已注册，请直接登录" }, 409);
      const ip = req.headers.get("cf-connecting-ip") || "unknown";
      const rlKey = `code-rl:${ip}:${Math.floor(Date.now() / 3600000)}`;
      const n = Number((await env.KV.get(rlKey)) || 0) + 1;
      await env.KV.put(rlKey, String(n), { expirationTtl: 3600 });
      if (n > 5) return json({ error: "验证码发送太频繁，请一小时后再试" }, 429);
      const code = String(Math.floor(100000 + Math.random() * 900000));
      await env.KV.put("code:" + email, code, { expirationTtl: 600 });
      try { await sendCode(env, email, code); }
      catch (e) { return json({ error: "验证码邮件发送失败，请稍后再试" }, 502); }
      return json({ ok: true, hint: "验证码已发送，10 分钟内有效" });
    }
    // 注册：邮箱 + 验证码 + 用户名 + 密码
    if (url.pathname === "/auth/register" && req.method === "POST") {
      const email = String(body.email || "").trim().toLowerCase();
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const code = String(body.code || "").trim();
      if (!validEmail(email)) return json({ error: "邮箱格式不正确" }, 400);
      if (username.length < 2 || username.length > 20) return json({ error: "用户名需 2-20 个字符" }, 400);
      if (password.length < 6) return json({ error: "密码至少 6 位" }, 400);
      if ((await env.KV.get("code:" + email)) !== code) return json({ error: "验证码不正确或已过期" }, 400);
      if (await env.KV.get("user:" + email)) return json({ error: "该邮箱已注册" }, 409);
      if (await env.KV.get("name:" + username.toLowerCase())) return json({ error: "用户名已被占用" }, 409);
      const { salt, hash } = await hashPassword(password);
      const user = { email, username, salt, hash, created_at: Date.now() };
      await env.KV.put("user:" + email, JSON.stringify(user));
      await env.KV.put("name:" + username.toLowerCase(), email);
      await env.KV.delete("code:" + email);
      return json({ ok: true, user: { email, username } }, 200,
        { "set-cookie": await makeSession(env, user) });
    }
    // 登录：邮箱 + 密码
    if (url.pathname === "/auth/login" && req.method === "POST") {
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const raw = await env.KV.get("user:" + email);
      if (!raw) return json({ error: "邮箱或密码不正确" }, 401);
      const user = JSON.parse(raw);
      const { hash } = await hashPassword(password, user.salt);
      if (hash !== user.hash) return json({ error: "邮箱或密码不正确" }, 401);
      return json({ ok: true, user: { email: user.email, username: user.username } }, 200,
        { "set-cookie": await makeSession(env, user) });
    }
    if (url.pathname === "/auth/logout") return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });

    // 当前用户 + 会员状态
    if (url.pathname === "/api/me") {
      const u = await currentUser(env, req);
      if (!u) return json({ user: null });
      const until = Number((await env.KV.get("member:" + u.email)) || 0);
      return json({ user: { email: u.email, username: u.username }, member: until > Date.now(), member_until: until || null });
    }
    // 搜索加速代理：带 token + 缓存；会员不限流，免费同 IP 每分钟 20 次
    if (url.pathname === "/api/search") {
      const q = url.searchParams.get("q") || "";
      const sort = url.searchParams.get("sort") || "stars";
      const page = Math.min(Math.max(parseInt(url.searchParams.get("page") || "1", 10) || 1, 1), 50);
      if (!q) return json({ items: [] });
      const u = await currentUser(env, req);
      const until = u ? Number((await env.KV.get("member:" + u.email)) || 0) : 0;
      if (!(until > Date.now())) {
        const ip = req.headers.get("cf-connecting-ip") || "unknown";
        const key = `rl:${ip}:${Math.floor(Date.now() / 60000)}`;
        const n = Number((await env.KV.get(key)) || 0) + 1;
        await env.KV.put(key, String(n), { expirationTtl: 120 });
        if (n > 20) return json({ error: "rate_limited", hint: "开通会员可不限流搜索" }, 429);
      }
      const cacheKey = new Request(`https://cache.lumina/search?q=${encodeURIComponent(q)}&sort=${sort}&page=${page}`);
      const cache = caches.default;
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
      const headers = { "user-agent": "lumina-download" };
      if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
      const r = await fetch(`https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=${sort}&order=desc&per_page=20&page=${page}`, { headers });
      const resp = new Response(await r.text(), { status: r.status,
        headers: { "content-type": "application/json", ...cors, "cache-control": "public, max-age=300" } });
      if (r.ok) await cache.put(cacheKey, resp.clone());
      return resp;
    }
    // 收藏同步
    if (url.pathname === "/api/favorites") {
      const u = await currentUser(env, req);
      if (!u) return json({ error: "请先登录" }, 401);
      if (req.method === "GET") return json({ items: JSON.parse((await env.KV.get("fav:" + u.email)) || "[]") });
      if (req.method === "PUT") {
        const items = await req.json().catch(() => []);
        await env.KV.put("fav:" + u.email, JSON.stringify(Array.isArray(items) ? items.slice(0, 200) : []));
        return json({ ok: true });
      }
    }

    // 中文翻译（Workers AI m2m100，KV 缓存）：POST {texts:[...]} -> {texts:[中文...]}
    if (url.pathname === "/api/translate" && req.method === "POST") {
      const texts = Array.isArray(body.texts) ? body.texts.slice(0, 30) : [];
      const out = [];
      for (const t of texts) {
        const text = String(t || "").slice(0, 500);
        if (!text || /[\u4e00-\u9fff]/.test(text)) { out.push(text); continue; }
        const key = "tr:" + [...new TextEncoder().encode(text)].reduce((a, b) => (a * 31 + b) >>> 0, 7).toString(36);
        let zh = await env.KV.get(key);
        if (!zh) {
          try {
            const r = await env.AI.run("@cf/meta/m2m100-1.2b", { text, source_lang: "en", target_lang: "zh" });
            zh = (r && r.translated_text) || text;
            await env.KV.put(key, zh, { expirationTtl: 86400 * 90 });
          } catch (e) { zh = text; }
        }
        out.push(zh);
      }
      return json({ texts: out });
    }
    // README 代理（带 token + 缓存，解决国内直连失败）
    if (url.pathname === "/api/readme") {
      const repo = url.searchParams.get("repo") || "";
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return json({ error: "bad repo" }, 400);
      const cacheKey = new Request("https://cache.lumina/readme?repo=" + repo);
      const cache = caches.default;
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
      const headers = { accept: "application/vnd.github.html+json", "user-agent": "lumina-download" };
      if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
      const r = await fetch(`https://api.github.com/repos/${repo}/readme`, { headers });
      const resp = new Response(await r.text(), { status: r.status,
        headers: { "content-type": "text/html; charset=utf-8", ...cors, "cache-control": "public, max-age=3600" } });
      if (r.ok) await cache.put(cacheKey, resp.clone());
      return resp;
    }
    // 管理员开通会员（手动确认收款后）
    if (url.pathname === "/api/admin/member" && req.method === "POST") {
      if (req.headers.get("x-admin-secret") !== env.ADMIN_SECRET) return json({ error: "forbidden" }, 403);
      const email = String(body.email || "").trim().toLowerCase();
      const until = Date.now() + (body.days || 30) * 864e5;
      await env.KV.put("member:" + email, String(until));
      return json({ ok: true, email, member_until: until });
    }
    return json({ error: "not found" }, 404);
  },
};
