// 光屿开源下载后端（Cloudflare Worker，免费额度足够）
// 功能：GitHub OAuth 登录 / 会员状态 / 搜索加速代理（带 token+缓存）/ 收藏同步（KV）
// 部署见 worker/README.md。密钥只放 Worker Secrets，绝不进仓库。
const SITE = "https://askaremen.github.io/lumina-download";
const cors = {
  "access-control-allow-origin": "https://askaremen.github.io",
  "access-control-allow-credentials": "true",
  "access-control-allow-headers": "content-type",
};
const json = (o, status = 200, extra = {}) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...cors, ...extra } });

function sessionCookie(value, maxAge) {
  return `lumina_session=${value}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=${maxAge}`;
}
async function sign(env, payload) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return payload + "." + [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function currentUser(env, req) {
  const m = (req.headers.get("cookie") || "").match(/lumina_session=([^;]+)/);
  if (!m) return null;
  const token = decodeURIComponent(m[1]);
  const payload = token.split(".")[0];
  if (await sign(env, payload) !== token) return null;
  try {
    const u = JSON.parse(atob(payload));
    if (u.exp < Date.now()) return null;
    return u;
  } catch { return null; }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });

    // 1) GitHub 登录跳转
    if (url.pathname === "/auth/github") {
      const state = crypto.randomUUID();
      const u = new URL("https://github.com/login/oauth/authorize");
      u.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
      u.searchParams.set("redirect_uri", url.origin + "/auth/callback");
      u.searchParams.set("scope", "read:user");
      u.searchParams.set("state", state);
      return new Response(null, { status: 302, headers: {
        location: u.toString(),
        "set-cookie": `oauth_state=${state}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=600`,
      }});
    }
    // 2) OAuth 回调 -> 建会话
    if (url.pathname === "/auth/callback") {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const saved = (req.headers.get("cookie") || "").match(/oauth_state=([^;]+)/)?.[1];
      if (!code || !state || state !== saved) return json({ error: "bad state" }, 400);
      const tok = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code }),
      }).then(r => r.json());
      if (!tok.access_token) return json({ error: "oauth failed" }, 401);
      const gh = await fetch("https://api.github.com/user", {
        headers: { authorization: `Bearer ${tok.access_token}`, "user-agent": "lumina-download" },
      }).then(r => r.json());
      const payload = btoa(JSON.stringify({ login: gh.login, avatar: gh.avatar_url, exp: Date.now() + 30 * 864e5 }));
      const session = await sign(env, payload);
      return new Response(null, { status: 302, headers: {
        location: SITE + "/?login=ok",
        "set-cookie": sessionCookie(encodeURIComponent(session), 30 * 86400),
      }});
    }
    if (url.pathname === "/auth/logout") {
      return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
    }
    // 3) 当前用户 + 会员状态（KV: member:{login} = 到期时间戳）
    if (url.pathname === "/api/me") {
      const u = await currentUser(env, req);
      if (!u) return json({ user: null });
      const until = Number(await env.KV.get("member:" + u.login) || 0);
      return json({ user: { login: u.login, avatar: u.avatar }, member: until > Date.now(), member_until: until || null });
    }
    // 4) 搜索加速代理：带 token（30 次/分钟）+ 边缘缓存；会员不限流，免费用户同 IP 每分钟 20 次
    if (url.pathname === "/api/search") {
      const q = url.searchParams.get("q") || "";
      const sort = url.searchParams.get("sort") || "stars";
      if (!q) return json({ items: [] });
      const u = await currentUser(env, req);
      const until = u ? Number(await env.KV.get("member:" + u.login) || 0) : 0;
      if (!(until > Date.now())) {
        const ip = req.headers.get("cf-connecting-ip") || "unknown";
        const key = `rl:${ip}:${Math.floor(Date.now() / 60000)}`;
        const n = Number(await env.KV.get(key) || 0) + 1;
        await env.KV.put(key, String(n), { expirationTtl: 120 });
        if (n > 20) return json({ error: "rate_limited", hint: "开通会员可不限流搜索" }, 429);
      }
      const cacheKey = new Request(`https://cache.lumina/search?q=${encodeURIComponent(q)}&sort=${sort}`);
      const cache = caches.default;
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
      const r = await fetch(`https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=${sort}&order=desc&per_page=20`, {
        headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, "user-agent": "lumina-download" },
      });
      const body = await r.text();
      const resp = new Response(body, { status: r.status, headers: { "content-type": "application/json", ...cors, "cache-control": "public, max-age=300" } });
      if (r.ok) await cache.put(cacheKey, resp.clone());
      return resp;
    }
    // 5) 收藏同步
    if (url.pathname === "/api/favorites") {
      const u = await currentUser(env, req);
      if (!u) return json({ error: "login required" }, 401);
      if (req.method === "GET") return json({ items: JSON.parse(await env.KV.get("fav:" + u.login) || "[]") });
      if (req.method === "PUT") {
        const items = await req.json().catch(() => []);
        await env.KV.put("fav:" + u.login, JSON.stringify(Array.isArray(items) ? items.slice(0, 200) : []));
        return json({ ok: true });
      }
    }
    // 6) 管理员开通会员（站长手动确认收款后调用；ADMIN_SECRET 只放 Secrets）
    if (url.pathname === "/api/admin/member" && req.method === "POST") {
      if (req.headers.get("x-admin-secret") !== env.ADMIN_SECRET) return json({ error: "forbidden" }, 403);
      const { login, days } = await req.json();
      const until = Date.now() + (days || 30) * 864e5;
      await env.KV.put("member:" + login, String(until));
      return json({ ok: true, login, member_until: until });
    }
    return json({ error: "not found" }, 404);
  },
};
