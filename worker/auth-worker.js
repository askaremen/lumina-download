// Ace开源下载中转站后端（Cloudflare Worker，免费额度足够）
// 功能：邮箱验证码注册/登录（Brevo 发信）/ 会员状态 / 搜索加速代理（带 token+缓存）/ 收藏同步（KV）
// 部署见 worker/README.md。密钥只放 Worker Secrets，绝不进仓库。
const SITE = "https://gh.guangyulumina.dpdns.org";
const ALLOWED = ["https://gh.guangyulumina.dpdns.org","https://lumina-download.pages.dev","https://askaremen.github.io"];
const FROM = { name: "Ace开源下载中转站", email: "champlintremaine2@gmail.com" }; // Brevo 已验证发件人
let cors = {};
function setCors(req){
  const origin = req.headers.get("origin") || "";
  cors = {
    "access-control-allow-origin": ALLOWED.includes(origin) ? origin : ALLOWED[0],
    "access-control-allow-credentials": "true",
    "access-control-allow-headers": "content-type, x-admin-secret",
    "vary": "Origin",
  };
}
const json = (o, status = 200, extra = {}) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...cors, ...extra } });
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
async function hashPassword(env, email, password) {
  // PBKDF2-SHA256 10 万次 + SESSION_SECRET 作 pepper
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", iterations: 100000, salt: enc.encode(email + "|" + env.SESSION_SECRET) }, key, 256);
  return hex(bits);
}
function sessionCookie(value, maxAge) {
  return `lumina_session=${value}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=${maxAge}`;
}
async function makeSession(env, user) {
  const payload = btoa(unescape(encodeURIComponent(JSON.stringify(
    { email: user.email, name: user.name, exp: Date.now() + sessionDays(user) * 864e5 }))));
  return payload + "." + await hmac(env.SESSION_SECRET, payload);
}
async function bump(env, type) {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const k = "stats:" + day + ":" + type;
    await env.KV.put(k, String(Number(await env.KV.get(k) || 0) + 1), { expirationTtl: 86400 * 90 });
  } catch (e) {}
}
async function currentUser(env, req) {
  const m = (req.headers.get("cookie") || "").match(/lumina_session=([^;]+)/);
  if (!m) return null;
  const token = decodeURIComponent(m[1]);
  const payload = token.split(".")[0];
  if (payload + "." + await hmac(env.SESSION_SECRET, payload) !== token) return null;
  try {
    const u = JSON.parse(decodeURIComponent(escape(atob(payload))));
    return u.exp > Date.now() ? u : null;
  } catch { return null; }
}
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const OWNER_EMAIL = "2218960900@qq.com";
const sessionDays = user => user && user.email === OWNER_EMAIL ? 90 : 30; // 站长 90 天免登录，普通用户 30 天
async function isAdmin(env, req) {
  if (env.ADMIN_SECRET && req.headers.get("x-admin-secret") === env.ADMIN_SECRET) return true;
  const me = await currentUser(env, req);
  return !!(me && me.email === OWNER_EMAIL);
}
async function sendCode(env, email, code) {
  // Primary: sister site lumina-api internal relay (QQ SMTP, proven working).
  // Brevo SMTP account is not activated (403 permission_denied), kept as fallback.
  if (env.INTERNAL_MAIL_SECRET) {
    try {
      const ir = await (env.MAIL_RELAY ? env.MAIL_RELAY.fetch("https://lumina-api/api/internal/send-code", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": env.INTERNAL_MAIL_SECRET },
        body: JSON.stringify({ email, code }),
      }) : fetch("https://guangyulumina.dpdns.org/api/internal/send-code", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": env.INTERNAL_MAIL_SECRET },
        body: JSON.stringify({ email, code }),
      }));
      if (ir.ok) return true;
      console.error("internal mail failed", ir.status, (await ir.text().catch(()=>"")).slice(0,300));
    } catch (e) { console.error("internal mail error", String(e && e.message || e)); }
  }
  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: FROM, to: [{ email }],
      subject: `【Ace开源下载中转站】验证码 ${code}`,
      textContent: `你的验证码是 ${code}，10 分钟内有效。如非本人操作请忽略。`,
    }),
  });
  if (!r.ok) console.error("brevo mail failed", r.status, (await r.text().catch(()=>"")).slice(0,500));
  return r.ok;
}

// Sister-site (Ace二次元壁纸) membership sync: same email = same member.
// Approve/admin grant here pushes absolute expiry to lumina-api D1;
// /api/me pulls from there when local KV member is inactive.
async function mainMemberCall(env, path, payload) {
  if (!env.INTERNAL_MAIL_SECRET) return null;
  try {
    const init = { method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": env.INTERNAL_MAIL_SECRET },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(4000) };
    const r = env.MAIL_RELAY ? await env.MAIL_RELAY.fetch("https://lumina-api" + path, init)
      : await fetch("https://guangyulumina.dpdns.org" + path, init);
    return r.ok ? await r.json().catch(() => null) : null;
  } catch { return null; }
}
const mainPullChecked = new Map();
async function memberUntil(env, email) {
  let until = Number(await env.KV.get("member:" + email) || 0);
  if (until > Date.now()) return until;
  const last = mainPullChecked.get(email) || 0;
  if (Date.now() - last < 10 * 60e3) return until;
  mainPullChecked.set(email, Date.now());
  const st = await mainMemberCall(env, "/api/internal/member-status", { email });
  const mainUntil = st && +st.vip_until_ts ? +st.vip_until_ts * 1000 : 0;
  if (mainUntil > until) {
    until = mainUntil;
    if (until > Date.now()) await env.KV.put("member:" + email, String(until)).catch(() => {});
  }
  return until;
}

function trimRepo(r) {
  return { name: r.name, full_name: r.full_name, html_url: r.html_url, description: r.description || "",
    language: r.language || null, stargazers_count: r.stargazers_count || 0, forks_count: r.forks_count || 0,
    topics: r.topics || [], updated_at: r.updated_at, pushed_at: r.pushed_at,
    license: r.license ? { spdx_id: r.license.spdx_id || null } : null,
    owner: r.owner ? { login: r.owner.login } : null };
}

// ---- GitHub 原页式详情：聚合代理 + 图片代理（国内直达，全部云端）----
function ghHeaders(env, accept) {
  const h = { "user-agent": "lumina-download", accept: accept || "application/vnd.github+json" };
  if (env.GITHUB_TOKEN) h.authorization = `Bearer ${env.GITHUB_TOKEN}`;
  return h;
}
async function ghJson(env, path, attempt = 0) {
  let r;
  try { r = await fetch("https://api.github.com" + path, { headers: ghHeaders(env) }); }
  catch (e) {
    if (attempt < 1) { await new Promise(x => setTimeout(x, 700)); return ghJson(env, path, attempt + 1); }
    return { _status: 0, _link: "" };
  }
  if (!r.ok) {
    // 限流/上游抖动只短重试一次，避免放大请求量
    if ((r.status === 403 || r.status === 429 || r.status >= 500) && attempt < 1) {
      const ra = Math.min(Number(r.headers.get("retry-after") || 0), 2);
      await new Promise(x => setTimeout(x, ra ? ra * 1000 : 800));
      return ghJson(env, path, attempt + 1);
    }
    return { _status: r.status, _link: r.headers.get("link") || "",
      _remaining: r.headers.get("x-ratelimit-remaining"), _reset: r.headers.get("x-ratelimit-reset") };
  }
  const d = await r.json().catch(() => null);
  if (d && typeof d === "object") d._link = r.headers.get("link") || "";
  return d;
}
const REPO_FULL_QUERY = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
 name nameWithOwner url description stargazerCount forkCount updatedAt pushedAt homepageUrl isArchived isFork diskUsage createdAt
 issues(states:OPEN){totalCount} watchers{totalCount} primaryLanguage{name}
 repositoryTopics(first:20){nodes{topic{name}}} licenseInfo{name spdxId}
 owner{login avatarUrl __typename} defaultBranchRef{name target{... on Commit{oid message committedDate history{totalCount} author{name user{login avatarUrl}}}}}
 refs(refPrefix:"refs/heads/",first:100){nodes{name}}
 object(expression:"HEAD:"){... on Tree{entries{name type object{... on Blob{byteSize}}}}}
 languages(first:20,orderBy:{field:SIZE,direction:DESC}){edges{size node{name}}}
 releases(first:5,orderBy:{field:CREATED_AT,direction:DESC}){nodes{tagName name publishedAt url isPrerelease description
  releaseAssets(first:50){nodes{name size downloadUrl downloadCount}}}}
}}`;
async function buildRepoFull(env, repo) {
  const [owner, name] = repo.split("/");
  // GraphQL 一次拿齐详情主体 + contributors 一次 = 2 调用（旧版 7 次并发，易触发 secondary rate limit）
  if (env.GITHUB_TOKEN) {
    try {
      const [gr, contributors] = await Promise.all([
        fetch("https://api.github.com/graphql", { method: "POST",
          headers: { ...ghHeaders(env), "content-type": "application/json" },
          body: JSON.stringify({ query: REPO_FULL_QUERY, variables: { owner, name } }) }),
        ghJson(env, `/repos/${repo}/contributors?per_page=14`),
      ]);
      const gj = gr.ok ? await gr.json().catch(() => null) : null;
      const g = gj && gj.data && gj.data.repository;
      if (g) {
        const branch = (g.defaultBranchRef && g.defaultBranchRef.name) || "main";
        const head = g.defaultBranchRef && g.defaultBranchRef.target;
        const langs = {};
        for (const e of ((g.languages && g.languages.edges) || [])) langs[e.node.name] = e.size;
        return { _cached_at: Date.now(),
          repo: { name: g.name, full_name: g.nameWithOwner, html_url: g.url, description: g.description || "",
            language: g.primaryLanguage ? g.primaryLanguage.name : null,
            stargazers_count: g.stargazerCount || 0, forks_count: g.forkCount || 0,
            topics: ((g.repositoryTopics && g.repositoryTopics.nodes) || []).map(x => x.topic.name),
            updated_at: g.updatedAt, pushed_at: g.pushedAt,
            license: g.licenseInfo ? { spdx_id: g.licenseInfo.spdxId || null } : null,
            default_branch: branch, watchers_count: (g.watchers && g.watchers.totalCount) || 0,
            open_issues_count: (g.issues && g.issues.totalCount) || 0, size: g.diskUsage || 0,
            created_at: g.createdAt, homepage: g.homepageUrl || "", archived: !!g.isArchived, fork: !!g.isFork,
            license_name: g.licenseInfo ? (g.licenseInfo.name || g.licenseInfo.spdxId) : null,
            owner: g.owner ? { login: g.owner.login, avatar_url: g.owner.avatarUrl, type: g.owner.__typename } : null },
          branches: ((g.refs && g.refs.nodes) || []).map(b => b.name),
          contents: trimContents((((g.object && g.object.entries) || [])).map(x => ({
            name: x.name, path: x.name, type: x.type === "tree" ? "dir" : "file",
            size: (x.object && x.object.byteSize) || 0 }))),
          latest_commit: head ? { sha: (head.oid || "").slice(0, 7),
            message: String(head.message || "").split("\n")[0], date: head.committedDate,
            author: head.author && head.author.user
              ? { login: head.author.user.login, avatar_url: head.author.user.avatarUrl }
              : { login: (head.author && head.author.name) || "", avatar_url: null } } : null,
          commits_total: head && head.history ? head.history.totalCount : null,
          contributors: (Array.isArray(contributors) ? contributors : []).map(c => ({ login: c.login, avatar_url: c.avatar_url, contributions: c.contributions })),
          languages: langs,
          releases: ((g.releases && g.releases.nodes) || []).map(rel => ({
            tag_name: rel.tagName, name: rel.name, published_at: rel.publishedAt, html_url: rel.url,
            zipball_url: `https://api.github.com/repos/${repo}/zipball/${encodeURIComponent(rel.tagName)}`,
            prerelease: !!rel.isPrerelease, body: String(rel.description || "").slice(0, 4000),
            assets: ((rel.releaseAssets && rel.releaseAssets.nodes) || []).map(a => ({
              name: a.name, size: a.size, browser_download_url: a.downloadUrl, digest: null,
              download_count: a.downloadCount || 0 })) })),
        };
      }
      if (gj && gj.errors && gj.errors.some(e => e.type === "NOT_FOUND")) return { _status: 404 };
    } catch (e) { /* 落到 REST 降级 */ }
  }
  const r = await ghJson(env, `/repos/${repo}`);
  if (!r || r._status) return { _status: (r && r._status) || 502 };
  const branch = r.default_branch || "main";
  const [branches, contents, commits, contributors, languages, releases] = await Promise.all([
    ghJson(env, `/repos/${repo}/branches?per_page=100`),
    ghJson(env, `/repos/${repo}/contents?ref=${encodeURIComponent(branch)}`),
    ghJson(env, `/repos/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=1`),
    ghJson(env, `/repos/${repo}/contributors?per_page=14`),
    ghJson(env, `/repos/${repo}/languages`),
    ghJson(env, `/repos/${repo}/releases?per_page=5`),
  ]);
  return { _cached_at: Date.now(),
    repo: { ...trimRepo(r), default_branch: branch, watchers_count: r.subscribers_count || r.watchers_count || 0,
      open_issues_count: r.open_issues_count || 0, size: r.size || 0, created_at: r.created_at,
      homepage: r.homepage || "", archived: !!r.archived, fork: !!r.fork,
      license_name: r.license ? (r.license.name || r.license.spdx_id) : null,
      owner: r.owner ? { login: r.owner.login, avatar_url: r.owner.avatar_url, type: r.owner.type } : null },
    branches: (Array.isArray(branches) ? branches : []).map(b => b.name),
    contents: trimContents(contents),
    latest_commit: trimCommit(Array.isArray(commits) ? commits[0] : null),
    commits_total: totalFromLink(commits && commits._link),
    contributors: (Array.isArray(contributors) ? contributors : []).map(c => ({ login: c.login, avatar_url: c.avatar_url, contributions: c.contributions })),
    languages: (() => { const l = (languages && !languages._status) ? languages : {}; delete l._link; return l; })(),
    releases: (Array.isArray(releases) ? releases : []).map(trimRelease),
  };
}
async function refreshRepoFull(env, repo) {
  const d = await buildRepoFull(env, repo);
  if (!d || d._status) return d;
  await env.KV.put("repo-full:v3:" + repo.toLowerCase(), JSON.stringify(d), { expirationTtl: 86400 * 7 }).catch(() => {});
  const resp = json(d); resp.headers.set("cache-control", "public, max-age=600");
  await caches.default.put(new Request("https://cache.lumina/repo-full-v3?repo=" + repo), resp).catch(() => {});
  return d;
}
const trimCommit = c => c ? {
  sha: (c.sha || "").slice(0, 7), message: ((c.commit && c.commit.message) || "").split("\n")[0],
  date: c.commit && c.commit.author ? c.commit.author.date : null,
  author: c.author ? { login: c.author.login, avatar_url: c.author.avatar_url } :
    { login: c.commit && c.commit.author ? c.commit.author.name : "", avatar_url: null },
} : null;
const trimContents = list => (Array.isArray(list) ? list : []).map(x => ({
  name: x.name, path: x.path, type: x.type, size: x.size || 0,
})).sort((a, b) => (a.type === "dir" ? 0 : 1) - (b.type === "dir" ? 0 : 1) || a.name.localeCompare(b.name));
const trimRelease = rel => ({
  tag_name: rel.tag_name, name: rel.name, published_at: rel.published_at, html_url: rel.html_url,
  zipball_url: rel.zipball_url, prerelease: !!rel.prerelease,
  body: String(rel.body || "").slice(0, 4000),
  assets: (rel.assets || []).map(a => ({ name: a.name, size: a.size, browser_download_url: a.browser_download_url, digest: a.digest || null, download_count: a.download_count || 0 })),
});
function totalFromLink(link) {
  const m = /[?&]page=(\d+)>;\s*rel="last"/.exec(link || "");
  return m ? Number(m[1]) : null;
}
const IMG_HOSTS = [".githubusercontent.com", "github.com", "img.shields.io", "shields.io",
  "badge.fury.io", "codecov.io", "coveralls.io", "travis-ci.com", "travis-ci.org",
  "circleci.com", "ci.appveyor.com", "opengraph.githubassets.com", "github.githubassets.com",
  "raw.githubusercontent.com", "avatars.githubusercontent.com", "camo.githubusercontent.com",
  "user-images.githubusercontent.com", "private-user-images.githubusercontent.com"];
function imgHostOk(host) {
  host = host.toLowerCase();
  return IMG_HOSTS.some(h => h.startsWith(".") ? host.endsWith(h) : host === h || host.endsWith("." + h));
}

export default {
  async fetch(req, env, ctx) {
    setCors(req);
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};

    // 1) 发送注册验证码（限频：同邮箱 60 秒 1 次、每天 5 次）
    if (url.pathname === "/auth/code" && req.method === "POST") {
      const email = String(body.email || "").trim().toLowerCase();
      if (!EMAIL_RE.test(email)) return json({ error: "邮箱格式不正确" }, 400);
      if (await env.KV.get("user:" + email)) return json({ error: "该邮箱已注册，请直接登录" }, 400);
      const dayKey = `codecnt:${email}:${new Date().toISOString().slice(0, 10)}`;
      const n = Number(await env.KV.get(dayKey) || 0);
      if (n >= 5) return json({ error: "今日验证码次数已达上限" }, 429);
      if (await env.KV.get("codecd:" + email)) return json({ error: "发送太频繁，请 60 秒后再试" }, 429);
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
      await env.KV.put("code:" + email, await hmac(env.SESSION_SECRET, email + code), { expirationTtl: 600 });
      let sent = await sendCode(env, email, code).catch(()=>false);
      if (!sent) { await new Promise(r=>setTimeout(r,800)); sent = await sendCode(env, email, code).catch(()=>false); }
      if (!sent) return json({ error: "验证码发送失败，请稍后再试" }, 502);
      await env.KV.put("codecd:" + email, "1", { expirationTtl: 60 });
      await env.KV.put(dayKey, String(n + 1), { expirationTtl: 86400 });
      return json({ ok: true });
    }
    // 2) 注册：邮箱 + 验证码 + 用户名 + 密码
    if (url.pathname === "/auth/register" && req.method === "POST") {
      const email = String(body.email || "").trim().toLowerCase();
      const name = String(body.name || "").trim().slice(0, 30);
      const password = String(body.password || "");
      if (!EMAIL_RE.test(email) || !name) return json({ error: "请填写邮箱和用户名" }, 400);
      if (password.length < 8) return json({ error: "密码至少 8 位" }, 400);
      if (await env.KV.get("user:" + email)) return json({ error: "该邮箱已注册，请直接登录" }, 400);
      const saved = await env.KV.get("code:" + email);
      if (!saved || saved !== await hmac(env.SESSION_SECRET, email + String(body.code || "")))
        return json({ error: "验证码不正确或已过期" }, 400);
      const user = { email, name, pw: await hashPassword(env, email, password), created: Date.now() };
      await env.KV.put("user:" + email, JSON.stringify(user));
      await env.KV.delete("code:" + email);
      return json({ ok: true, user: { email, name } }, 200,
        { "set-cookie": sessionCookie(encodeURIComponent(await makeSession(env, user)), sessionDays(user) * 86400) });
    }
    // 2b) 验证码登录发码（已注册邮箱，后台站内一键登录用；限频同注册）
    if (url.pathname === "/auth/login-code" && req.method === "POST") {
      const email = String(body.email || "").trim().toLowerCase();
      if (!EMAIL_RE.test(email)) return json({ error: "邮箱格式不正确" }, 400);
      const raw = await env.KV.get("user:" + email);
      if (!raw) return json({ error: "该邮箱未注册" }, 400);
      if (JSON.parse(raw).disabled) return json({ error: "账号已被禁用，请联系站长" }, 403);
      const dayKey = `codecnt:${email}:${new Date().toISOString().slice(0, 10)}`;
      const n = Number(await env.KV.get(dayKey) || 0);
      if (n >= 5) return json({ error: "今日验证码次数已达上限" }, 429);
      if (await env.KV.get("codecd:" + email)) return json({ error: "发送太频繁，请 60 秒后再试" }, 429);
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
      await env.KV.put("code:" + email, await hmac(env.SESSION_SECRET, email + code), { expirationTtl: 600 });
      let sent = await sendCode(env, email, code).catch(()=>false);
      if (!sent) { await new Promise(r=>setTimeout(r,800)); sent = await sendCode(env, email, code).catch(()=>false); }
      if (!sent) return json({ error: "验证码发送失败，请稍后再试" }, 502);
      await env.KV.put("codecd:" + email, "1", { expirationTtl: 60 });
      await env.KV.put(dayKey, String(n + 1), { expirationTtl: 86400 });
      return json({ ok: true });
    }
    // 3) 登录：邮箱 + 密码（失败限频）或邮箱 + 验证码
    if (url.pathname === "/auth/login" && req.method === "POST") {
      const email = String(body.email || "").trim().toLowerCase();
      const failKey = "loginfail:" + email;
      if (Number(await env.KV.get(failKey) || 0) >= 10) return json({ error: "尝试次数过多，请 15 分钟后再试" }, 429);
      const raw = await env.KV.get("user:" + email);
      const user = raw ? JSON.parse(raw) : null;
      if (user && user.disabled) return json({ error: "账号已被禁用，请联系站长" }, 403);
      const codeOk = body.code ? (await env.KV.get("code:" + email)) === await hmac(env.SESSION_SECRET, email + String(body.code)) : false;
      if (!user || !(codeOk || user.pw === await hashPassword(env, email, String(body.password || "")))) {
        await env.KV.put(failKey, String(Number(await env.KV.get(failKey) || 0) + 1), { expirationTtl: 900 });
        return json({ error: "邮箱或密码不正确" }, 401);
      }
      await env.KV.delete(failKey);
      if (codeOk) await env.KV.delete("code:" + email);
      await bump(env, "login");
      return json({ ok: true, user: { email: user.email, name: user.name } }, 200,
        { "set-cookie": sessionCookie(encodeURIComponent(await makeSession(env, user)), sessionDays(user) * 86400) });
    }
    if (url.pathname === "/auth/logout") return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
    // 4) 当前用户 + 会员状态（KV: member:{email} = 到期时间戳）
    if (url.pathname === "/api/me") {
      const u = await currentUser(env, req);
      if (!u) return json({ user: null });
      const rawU = await env.KV.get("user:" + u.email);
      if (rawU && JSON.parse(rawU).disabled) return json({ user: null, disabled: true });
      const until = await memberUntil(env, u.email);
      const avatar = await env.KV.get("avatar:" + u.email);
      return json({ user: { email: u.email, name: u.name, avatar: avatar || null }, member: until > Date.now(), member_until: until || null, is_owner: u.email === OWNER_EMAIL });
    }
    // 4b) 今日热门代理：边缘缓存 10 分钟，免浏览器直连 api.github.com（国内可达、不限流）
    if (url.pathname === "/api/trending") {
      const cache = caches.default;
      const cacheKey = new Request("https://cache.lumina/trending-v1");
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
      const since = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
      const headers = { "user-agent": "lumina-download", accept: "application/vnd.github+json" };
      if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
      const r = await fetch(`https://api.github.com/search/repositories?q=${encodeURIComponent("created:>" + since)}&sort=stars&order=desc&per_page=40`, { headers });
      if (!r.ok) return json({ error: "github_" + r.status, repos: [] }, 502);
      const d = await r.json();
      const resp = json({ updated_at: new Date().toISOString(), since, live: true, repos: (d.items || []).map(trimRepo) });
      resp.headers.set("cache-control", "public, max-age=600");
      await cache.put(cacheKey, resp.clone());
      return resp;
    }
    // 4c) 最新版下载信息代理：查看下载核心链路，缓存 10 分钟
    if (url.pathname === "/api/releases") {
      const repo = url.searchParams.get("repo") || "";
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return json({ error: "bad repo" }, 400);
      const cache = caches.default;
      const cacheKey = new Request("https://cache.lumina/releases?repo=" + repo);
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
      const headers = { "user-agent": "lumina-download", accept: "application/vnd.github+json" };
      if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
      const r = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers });
      if (r.status === 404) return json({ error: "no_release" }, 404);
      if (!r.ok) return json({ error: "github_" + r.status }, 502);
      const rel = await r.json();
      const resp = json({ tag_name: rel.tag_name, name: rel.name, published_at: rel.published_at, html_url: rel.html_url, zipball_url: rel.zipball_url,
        assets: (rel.assets || []).map(a => ({ name: a.name, size: a.size, browser_download_url: a.browser_download_url, digest: a.digest || null })) });
      resp.headers.set("cache-control", "public, max-age=600");
      await cache.put(cacheKey, resp.clone());
      return resp;
    }
    // 4d) 项目详情代理：缓存 30 分钟
    if (url.pathname === "/api/repo") {
      const repo = url.searchParams.get("repo") || "";
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return json({ error: "bad repo" }, 400);
      const cache = caches.default;
      const cacheKey = new Request("https://cache.lumina/repo?repo=" + repo);
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
      const headers = { "user-agent": "lumina-download", accept: "application/vnd.github+json" };
      if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
      const r = await fetch(`https://api.github.com/repos/${repo}`, { headers });
      if (!r.ok) return json({ error: "github_" + r.status }, r.status === 404 ? 404 : 502);
      const resp = json(trimRepo(await r.json()));
      resp.headers.set("cache-control", "public, max-age=1800");
      await cache.put(cacheKey, resp.clone());
      return resp;
    }
    // 5) 搜索加速代理：带 token（30 次/分钟）+ 边缘缓存；会员不限流，免费用户同 IP 每分钟 20 次
    if (url.pathname === "/api/search") {
      const q = (url.searchParams.get("q") || "").slice(0, 200);
      const sort = ["stars", "updated", "forks"].includes(url.searchParams.get("sort")) ? url.searchParams.get("sort") : "stars";
      const page = Math.min(Math.max(parseInt(url.searchParams.get("page") || "1", 10) || 1, 1), 50);
      if (!q) return json({ items: [] });
      const cacheKey0 = new Request(`https://cache.lumina/search2?q=${encodeURIComponent(q)}&sort=${sort}&page=${page}`);
      const hit0 = await caches.default.match(cacheKey0);
      if (hit0) return hit0;
      const u = await currentUser(env, req);
      const until = u ? await memberUntil(env, u.email) : 0;
      if (!(until > Date.now())) {
        const ip = req.headers.get("cf-connecting-ip") || "unknown";
        const key = `rl:${ip}:${Math.floor(Date.now() / 60000)}`;
        const n = Number(await env.KV.get(key) || 0) + 1;
        await env.KV.put(key, String(n), { expirationTtl: 120 });
        if (n > 20) return json({ error: "rate_limited", hint: "开通会员可不限流搜索" }, 429);
      }
      const cacheKey = new Request(`https://cache.lumina/search2?q=${encodeURIComponent(q)}&sort=${sort}&page=${page}`);
      const cache = caches.default;
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
      const r = await fetch(`https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=${sort}&order=desc&per_page=20&page=${page}`, {
        headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, "user-agent": "lumina-download" },
      });
      let bodyText = await r.text();
      if (r.ok) { try { const d = JSON.parse(bodyText); const slim = (d.items || []).map(x => ({ name: x.name, full_name: x.full_name, html_url: x.html_url, description: x.description, homepage: x.homepage, language: x.language, topics: x.topics || [], stargazers_count: x.stargazers_count, forks_count: x.forks_count, watchers_count: x.watchers_count, open_issues_count: x.open_issues_count, size: x.size, archived: x.archived, created_at: x.created_at, updated_at: x.updated_at, pushed_at: x.pushed_at, license: x.license ? { spdx_id: x.license.spdx_id } : null, owner: x.owner ? { login: x.owner.login, avatar_url: x.owner.avatar_url } : null })); bodyText = JSON.stringify({ total_count: d.total_count, incomplete_results: d.incomplete_results, items: slim }); } catch (e) {} }
      const resp = new Response(bodyText, { status: r.status, headers: { "content-type": "application/json", ...cors, "cache-control": "public, max-age=300" } });
      if (r.ok) await cache.put(cacheKey, resp.clone());
      return resp;
    }
    // 6) 收藏同步
    if (url.pathname === "/api/favorites") {
      const u = await currentUser(env, req);
      if (!u) return json({ error: "login required" }, 401);
      if (req.method === "GET") return json({ items: JSON.parse(await env.KV.get("fav:" + u.email) || "[]") });
      if (req.method === "PUT") {
        const items = await req.json().catch(() => []);
        await env.KV.put("fav:" + u.email, JSON.stringify(Array.isArray(items) ? items.slice(0, 200) : []));
        return json({ ok: true });
      }
    }
    if (url.pathname === "/api/translate" && req.method === "POST") { const texts = Array.isArray(body.texts) ? body.texts.slice(0, 30) : []; const out = await Promise.all(texts.map(async (t) => { const text = String(t || "").slice(0, 500); if (!text || /[\u4e00-\u9fff]/.test(text)) return text; const key = "tr:" + [...new TextEncoder().encode(text)].reduce((a, b) => (a * 31 + b) >>> 0, 7).toString(36); let zh = await env.KV.get(key); if (!zh) { try { const r = await env.AI.run("@cf/meta/m2m100-1.2b", { text, source_lang: "en", target_lang: "zh" }); zh = (r && r.translated_text) || text; await env.KV.put(key, zh, { expirationTtl: 86400 * 90 }); } catch (e) { zh = text; } } return zh; })); return json({ texts: out }); } if (url.pathname === "/api/readme") { const repo = url.searchParams.get("repo") || ""; if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return json({ error: "bad repo" }, 400); const cacheKey = new Request("https://cache.lumina/readme?repo=" + repo); const cache = caches.default; const hit = await cache.match(cacheKey); if (hit) return hit; const headers = { accept: "application/vnd.github.html+json", "user-agent": "lumina-download" }; if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`; const r = await fetch(`https://api.github.com/repos/${repo}/readme`, { headers }); const resp = new Response(await r.text(), { status: r.status, headers: { "content-type": "text/html; charset=utf-8", ...cors, "cache-control": "public, max-age=3600" } }); if (r.ok) await cache.put(cacheKey, resp.clone()); return resp; } // 7) 管理员开通会员（站长手动确认收款后调用；ADMIN_SECRET 只放 Secrets）


    // 头像上传（前端压缩后 dataURL，限 150KB）
    if (url.pathname === "/api/avatar" && req.method === "POST") {
      const u = await currentUser(env, req);
      if (!u) return json({ error: "请先登录" }, 401);
      const data = String(body.data || "");
      if (!data.startsWith("data:image/") || data.length > 200000) return json({ error: "图片太大或格式不对" }, 400);
      await env.KV.put("avatar:" + u.email, data);
      return json({ ok: true });
    }
    // 付款申报：用户点「我已付款」-> 存申报 + 邮件通知站长 QQ 邮箱（附一键通过链接）
    if (url.pathname === "/api/member/claim" && req.method === "POST") {
      const u = await currentUser(env, req);
      if (!u) return json({ error: "请先登录" }, 401);
      const plan = body.plan === "yearly" ? "yearly" : "monthly";
      const days = plan === "yearly" ? 365 : 30;
      const ts = Date.now();
      const token = await hmac(env.ADMIN_SECRET, u.email + "|" + plan + "|" + ts);
      await env.KV.put("claim:" + u.email, JSON.stringify({ email: u.email, name: u.name, plan, days, ts, token, status: "pending" }));
      const approveUrl = url.origin + "/api/admin/approve?email=" + encodeURIComponent(u.email) + "&plan=" + plan + "&ts=" + ts + "&token=" + token;
      const notice = "【会员付款提醒】用户 " + (u.name || "") + "（" + u.email + "）申报已付款开通" + (plan === "yearly" ? "年度会员¥58" : "月度会员¥7") + "。核对支付宝到账后点此通过开通：" + approveUrl;
      let mailed = false;
      if (env.INTERNAL_MAIL_SECRET) {
        try {
          const ir = await (env.MAIL_RELAY ? env.MAIL_RELAY.fetch("https://lumina-api/api/internal/send-mail", {
            method: "POST",
            headers: { "content-type": "application/json", "x-internal-secret": env.INTERNAL_MAIL_SECRET },
            body: JSON.stringify({ to: "2218960900@qq.com", subject: "【Ace】有人付款开通会员", text: notice }),
          }) : fetch("https://guangyulumina.dpdns.org/api/internal/send-mail", {
            method: "POST",
            headers: { "content-type": "application/json", "x-internal-secret": env.INTERNAL_MAIL_SECRET },
            body: JSON.stringify({ to: "2218960900@qq.com", subject: "【Ace】有人付款开通会员", text: notice }),
          }));
          mailed = ir.ok;
        } catch (e) { console.error("claim mail error", String(e && e.message || e)); }
      }
      return json({ ok: true, mailed, hint: "已通知站长，确认收款后开通" });
    }


    // 管理员后台：埋点 + 统计
    if (url.pathname === "/api/track" && req.method === "POST") {
      const t = String(body.type || "");
      const me = await currentUser(env, req);
      if (["visit", "download", "search"].includes(t) && !(me && me.email === "2218960900@qq.com")) await bump(env, t);
      return json({ ok: true });
    }
    if (url.pathname === "/api/admin/stats") {
      if (!await isAdmin(env, req)) return json({ error: "unauthorized" }, 401);
      const days = [];
      for (let i = 13; i >= 0; i--) {
        const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
        const row = { day };
        for (const t of ["visit", "search", "download", "login", "register", "claim", "feedback"])
          row[t] = Number(await env.KV.get("stats:" + day + ":" + t) || 0);
        days.push(row);
      }
      const users = await env.KV.list({ prefix: "user:", limit: 1000 });
      const members = await env.KV.list({ prefix: "member:", limit: 1000 });
      const claims = await env.KV.list({ prefix: "claim:", limit: 100 });
      const claimList = [];
      for (const k of claims.keys) { const v = await env.KV.get(k.name); if (v) { const c = JSON.parse(v); if (c.status === "pending") claimList.push({ email: c.email, name: c.name, plan: c.plan, days: c.days, ts: c.ts }); } }
      claimList.sort((a, b) => b.ts - a.ts);
      let activeMembers = 0;
      for (const k of members.keys) { if (Number(await env.KV.get(k.name) || 0) > Date.now()) activeMembers++; }
      const recentUsers = [];
      for (const k of users.keys) {
        const v = await env.KV.get(k.name);
        if (v) { const u = JSON.parse(v); recentUsers.push({ email: u.email, name: u.name, created: u.created || null, disabled: !!u.disabled }); }
      }
      recentUsers.sort((a, b) => (b.created || 0) - (a.created || 0));
      return json({ days, totals: { users: users.keys.length, members: activeMembers, pendingClaims: claimList.length }, claimList, recentUsers: recentUsers.slice(0, 50) });
    }
    // 问题反馈：用户留言 -> 邮件直达站长 QQ 邮箱
    if (url.pathname === "/api/feedback" && req.method === "POST") {
      const msg = String(body.message || "").trim().slice(0, 2000);
      if (msg.length < 2) return json({ error: "请填写反馈内容" }, 400);
      const contact = String(body.contact || "").trim().slice(0, 100);
      const ip = req.headers.get("cf-connecting-ip") || "unknown";
      const rlKey = "fbrl:" + ip;
      const count = Number(await env.KV.get(rlKey) || 0);
      if (count >= 5) return json({ error: "发送太频繁，请稍后再试" }, 429);
      await env.KV.put(rlKey, String(count + 1), { expirationTtl: 3600 });
      const u = await currentUser(env, req);
      const text = "【Ace开源下载中转站 · 问题反馈】\n\n" + msg
        + "\n\n---\n联系方式：" + (contact || "未留")
        + "\n登录用户：" + (u ? (u.name || "") + "（" + u.email + "）" : "未登录")
        + "\n页面：" + String(body.page || "").slice(0, 200);
      let mailed = false;
      if (env.INTERNAL_MAIL_SECRET) {
        try {
          const ir = await (env.MAIL_RELAY ? env.MAIL_RELAY.fetch("https://lumina-api/api/internal/send-mail", {
            method: "POST",
            headers: { "content-type": "application/json", "x-internal-secret": env.INTERNAL_MAIL_SECRET },
            body: JSON.stringify({ to: "2218960900@qq.com", subject: "【Ace】用户问题反馈", text }),
          }) : fetch("https://guangyulumina.dpdns.org/api/internal/send-mail", {
            method: "POST",
            headers: { "content-type": "application/json", "x-internal-secret": env.INTERNAL_MAIL_SECRET },
            body: JSON.stringify({ to: "2218960900@qq.com", subject: "【Ace】用户问题反馈", text }),
          }));
          mailed = ir.ok;
        } catch (e) { console.error("feedback mail error", String(e && e.message || e)); }
      }
      if (!mailed) return json({ error: "发送失败，请稍后再试" }, 502);
      return json({ ok: true });
    }
    // 站长一键通过（邮件链接，HMAC 签名防伪造）
    if (url.pathname === "/api/admin/approve") {
      const email = (url.searchParams.get("email") || "").toLowerCase();
      const plan = url.searchParams.get("plan") || "monthly";
      const ts = url.searchParams.get("ts") || "";
      const token = url.searchParams.get("token") || "";
      const expect = await hmac(env.ADMIN_SECRET, email + "|" + plan + "|" + ts);
      const page = (t) => new Response("<meta charset=utf-8><body style='font-family:sans-serif;text-align:center;padding:60px'><h2>" + t + "</h2></body>",
        { headers: { "content-type": "text/html; charset=utf-8" } });
      if (token !== expect) return page("链接无效");
      const days = plan === "yearly" ? 365 : 30;
      const cur = Number(await env.KV.get("member:" + email) || 0);
      const until = Math.max(cur, Date.now()) + days * 864e5;
      await env.KV.put("member:" + email, String(until));
      await env.KV.delete("claim:" + email);
      await mainMemberCall(env, "/api/internal/member-grant", { email, until_ms: until });
      return page("✅ 已开通会员：" + email + "（" + (plan === "yearly" ? "年度" : "月度") + "），到期 " + new Date(until).toLocaleDateString("zh-CN"));
    }
    // 后台账号管理：站长登录态（或 ADMIN_SECRET）才能用，绝不裸奔
    if (url.pathname === "/api/admin/users" && req.method === "GET") {
      if (!await isAdmin(env, req)) return json({ error: "unauthorized" }, 401);
      const q = (url.searchParams.get("q") || "").trim().toLowerCase().slice(0, 80);
      const filter = url.searchParams.get("filter") || "all";
      const list = await env.KV.list({ prefix: "user:", limit: 1000 });
      const out = [];
      for (const k of list.keys) {
        const v = await env.KV.get(k.name); if (!v) continue;
        const u = JSON.parse(v);
        const until = Number(await env.KV.get("member:" + u.email) || 0);
        const claimRaw = await env.KV.get("claim:" + u.email);
        const claim = claimRaw ? JSON.parse(claimRaw) : null;
        const row = { email: u.email, name: u.name, created: u.created || null, disabled: !!u.disabled,
          member: until > Date.now(), member_until: until || null,
          member_days_left: until > Date.now() ? Math.ceil((until - Date.now()) / 864e5) : 0,
          claim: claim && claim.status === "pending" ? { plan: claim.plan, days: claim.days, ts: claim.ts } : null,
          is_owner: u.email === OWNER_EMAIL };
        if (q && !(row.email.includes(q) || (row.name || "").toLowerCase().includes(q))) continue;
        if (filter === "member" && !row.member) continue;
        if (filter === "disabled" && !row.disabled) continue;
        if (filter === "claim" && !row.claim) continue;
        out.push(row);
      }
      out.sort((a, b) => (b.created || 0) - (a.created || 0));
      return json({ ok: true, users: out.slice(0, 200), total: out.length });
    }
    if (url.pathname === "/api/admin/user-action" && req.method === "POST") {
      if (!await isAdmin(env, req)) return json({ error: "unauthorized" }, 401);
      const email = String(body.email || "").trim().toLowerCase();
      const action = String(body.action || "");
      if (!EMAIL_RE.test(email)) return json({ error: "邮箱不正确" }, 400);
      if (action === "grant") {
        const days = Math.floor(Number(body.days) || 0);
        if (days < 1 || days > 3650) return json({ error: "天数需为 1–3650" }, 400);
        const cur = Number(await env.KV.get("member:" + email) || 0);
        const until = Math.max(cur, Date.now()) + days * 864e5;
        await env.KV.put("member:" + email, String(until));
        await mainMemberCall(env, "/api/internal/member-grant", { email, until_ms: until });
        return json({ ok: true, email, member_until: until, message: "已开通/延长 " + days + " 天（双站同步）" });
      }
      if (action === "disable" || action === "enable") {
        if (email === OWNER_EMAIL) return json({ error: "不能禁用站长账号" }, 400);
        const raw = await env.KV.get("user:" + email);
        if (!raw) return json({ error: "用户不存在（可能只在壁纸站注册）" }, 404);
        const u = JSON.parse(raw); u.disabled = action === "disable";
        await env.KV.put("user:" + email, JSON.stringify(u));
        return json({ ok: true, email, disabled: u.disabled, message: u.disabled ? "已禁用（下载站无法登录）" : "已解除禁用" });
      }
      if (action === "claim-approve" || action === "claim-reject") {
        const raw = await env.KV.get("claim:" + email);
        if (!raw) return json({ error: "没有待处理申报" }, 404);
        const c = JSON.parse(raw);
        await env.KV.delete("claim:" + email);
        if (action === "claim-reject") return json({ ok: true, message: "已驳回申报" });
        const days = c.days || (c.plan === "yearly" ? 365 : 30);
        const cur = Number(await env.KV.get("member:" + email) || 0);
        const until = Math.max(cur, Date.now()) + days * 864e5;
        await env.KV.put("member:" + email, String(until));
        await mainMemberCall(env, "/api/internal/member-grant", { email, until_ms: until });
        return json({ ok: true, email, member_until: until, message: "已通过并开通 " + days + " 天（双站同步）" });
      }
      return json({ error: "未知操作" }, 400);
    }
    if (url.pathname === "/api/admin/member" && req.method === "POST") {
      if (!await isAdmin(env, req)) return json({ error: "forbidden" }, 403);
      const { email, days } = body;
      const em = String(email).toLowerCase();
      const cur = Number(await env.KV.get("member:" + em) || 0);
      const until = Math.max(cur, Date.now()) + (days || 30) * 864e5;
      await env.KV.put("member:" + em, String(until));
      await mainMemberCall(env, "/api/internal/member-grant", { email: em, until_ms: until });
      return json({ ok: true, email, member_until: until });
    }
    // Sister-site membership sync (shared secret, local KV only, no loop)
    if ((url.pathname === "/api/internal/member-status" || url.pathname === "/api/internal/member-grant") && req.method === "POST") {
      if (!env.INTERNAL_MAIL_SECRET || req.headers.get("x-internal-secret") !== env.INTERNAL_MAIL_SECRET)
        return json({ ok: false, error: "forbidden" }, 403);
      const email = String(body.email || "").trim().toLowerCase();
      if (!EMAIL_RE.test(email)) return json({ ok: false, error: "bad_request" }, 400);
      if (url.pathname === "/api/internal/member-status") {
        const until = Number(await env.KV.get("member:" + email) || 0);
        return json({ ok: true, member: until > Date.now(), member_until: until || null });
      }
      const until = Math.floor(+body.until_ms || 0);
      if (!until) return json({ ok: false, error: "bad_request" }, 400);
      const cur = Number(await env.KV.get("member:" + email) || 0);
      if (until > cur) await env.KV.put("member:" + email, String(until));
      return json({ ok: true, applied: true, member_until: Math.max(until, cur) });
    }
    // 图片云端代理：README 图片/头像/徽章国内直达（白名单域名防 SSRF，边缘缓存 7 天）
    if (url.pathname === "/api/img") {
      const target = url.searchParams.get("u") || "";
      let tu;
      try { tu = new URL(target); } catch { return json({ error: "bad url" }, 400); }
      if (tu.protocol !== "https:" || !imgHostOk(tu.hostname)) return json({ error: "host not allowed" }, 403);
      const cacheKey = new Request("https://cache.lumina/img?u=" + encodeURIComponent(tu.href));
      const hit = await caches.default.match(cacheKey);
      if (hit) return hit;
      const r = await fetch(tu.href, { headers: { "user-agent": "lumina-download", accept: "image/*" }, redirect: "follow" });
      const ct = r.headers.get("content-type") || "";
      if (!r.ok || !/^image\//.test(ct)) return json({ error: "not image", status: r.status }, 502);
      const resp = new Response(r.body, { status: 200, headers: {
        "content-type": ct, "cache-control": "public, max-age=604800, immutable",
        "access-control-allow-origin": "*", "x-content-type-options": "nosniff" } });
      await caches.default.put(cacheKey, resp.clone());
      return resp;
    }
    // 详情聚合：KV 旧缓存兜底（7天）+ 1小时后后台刷新；无缓存才同步拉 GitHub（2 调用）
    if (url.pathname === "/api/repo-full") {
      const repo = url.searchParams.get("repo") || "";
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return json({ error: "bad repo" }, 400);
      const cacheKey = new Request("https://cache.lumina/repo-full-v3?repo=" + repo);
      const hit = await caches.default.match(cacheKey);
      if (hit) return hit;
      const kv = await env.KV.get("repo-full:v3:" + repo.toLowerCase()).catch(() => null);
      if (kv) {
        let d = null; try { d = JSON.parse(kv); } catch {}
        if (d && d.repo) {
          if (Date.now() - (d._cached_at || 0) > 3600e3 && ctx && ctx.waitUntil)
            ctx.waitUntil(refreshRepoFull(env, repo).catch(() => {}));
          const resp = json(d);
          resp.headers.set("cache-control", "public, max-age=600");
          resp.headers.set("x-ace-cache", Date.now() - (d._cached_at || 0) > 3600e3 ? "stale" : "kv");
          await caches.default.put(cacheKey, resp.clone()).catch(() => {});
          return resp;
        }
      }
      let d = await refreshRepoFull(env, repo);
      if (!d || d._status) { // 限流时再等一拍重试一次，仍失败才报错（前端也会自动重试）
        await new Promise(x => setTimeout(x, 1200));
        d = await refreshRepoFull(env, repo);
      }
      if (!d || d._status) return json({ error: "github_" + ((d && d._status) || 502), retry: true },
        d && d._status === 404 ? 404 : 502);
      const resp = json(d); resp.headers.set("cache-control", "public, max-age=600");
      resp.headers.set("x-ace-cache", "miss");
      return resp;
    }
    // 目录浏览（切分支/进子目录）：文件列表 + 该路径最新提交（缓存 10 分钟）
    if (url.pathname === "/api/contents") {
      const repo = url.searchParams.get("repo") || "";
      const path = (url.searchParams.get("path") || "").replace(/^\/+/, "").slice(0, 300);
      const ref = (url.searchParams.get("ref") || "").slice(0, 100);
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || path.includes("..")) return json({ error: "bad repo" }, 400);
      const cacheKey = new Request(`https://cache.lumina/contents-v2?repo=${repo}&path=${encodeURIComponent(path)}&ref=${encodeURIComponent(ref)}`);
      const hit = await caches.default.match(cacheKey);
      if (hit) return hit;
      const encPath = path.split("/").map(encodeURIComponent).join("/");
      const [contents, commits] = await Promise.all([
        ghJson(env, `/repos/${repo}/contents/${encPath}${ref ? "?ref=" + encodeURIComponent(ref) : ""}`),
        ghJson(env, `/repos/${repo}/commits?per_page=1${ref ? "&sha=" + encodeURIComponent(ref) : ""}${path ? "&path=" + encodeURIComponent(path) : ""}`),
      ]);
      if (!Array.isArray(contents)) return json({ error: "not dir" }, 404);
      const resp = json({ path, ref, contents: trimContents(contents),
        latest_commit: trimCommit(Array.isArray(commits) ? commits[0] : null),
        commits_total: totalFromLink(commits && commits._link) });
      resp.headers.set("cache-control", "public, max-age=600");
      await caches.default.put(cacheKey, resp.clone());
      return resp;
    }
    // 文件查看：文本返回内容（截断 200KB），Markdown 返回渲染 HTML，图片走 /api/img
    if (url.pathname === "/api/file") {
      const repo = url.searchParams.get("repo") || "";
      const path = (url.searchParams.get("path") || "").replace(/^\/+/, "").slice(0, 300);
      const ref = (url.searchParams.get("ref") || "").slice(0, 100);
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !path || path.includes("..")) return json({ error: "bad repo" }, 400);
      const cacheKey = new Request(`https://cache.lumina/file?repo=${repo}&path=${encodeURIComponent(path)}&ref=${encodeURIComponent(ref)}`);
      const hit = await caches.default.match(cacheKey);
      if (hit) return hit;
      const encPath = path.split("/").map(encodeURIComponent).join("/");
      const isMd = /\.(md|markdown)$/i.test(path);
      const r = await fetch(`https://api.github.com/repos/${repo}/contents/${encPath}${ref ? "?ref=" + encodeURIComponent(ref) : ""}`,
        { headers: ghHeaders(env, isMd ? "application/vnd.github.html+json" : "application/vnd.github.raw+json") });
      if (!r.ok) return json({ error: "github_" + r.status }, r.status === 404 ? 404 : 502);
      let resp;
      if (isMd) {
        resp = json({ path, kind: "html", html: (await r.text()).slice(0, 800000) });
      } else {
        const buf = await r.arrayBuffer();
        const bytes = new Uint8Array(buf.slice(0, 8192));
        const isBinary = bytes.includes(0);
        resp = json({ path, kind: isBinary ? "binary" : "text", size: buf.byteLength,
          text: isBinary ? "" : new TextDecoder().decode(buf.slice(0, 200000)),
          truncated: buf.byteLength > 200000 });
      }
      resp.headers.set("cache-control", "public, max-age=600");
      await caches.default.put(cacheKey, resp.clone());
      return resp;
    }
    // 提交历史（最近 20 条，缓存 10 分钟）
    if (url.pathname === "/api/commits") {
      const repo = url.searchParams.get("repo") || "";
      const ref = (url.searchParams.get("ref") || "").slice(0, 100);
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return json({ error: "bad repo" }, 400);
      const cacheKey = new Request(`https://cache.lumina/commits?repo=${repo}&ref=${encodeURIComponent(ref)}`);
      const hit = await caches.default.match(cacheKey);
      if (hit) return hit;
      const list = await ghJson(env, `/repos/${repo}/commits?per_page=20${ref ? "&sha=" + encodeURIComponent(ref) : ""}`);
      if (!Array.isArray(list)) return json({ error: "github" }, 502);
      const resp = json({ commits: list.map(trimCommit) });
      resp.headers.set("cache-control", "public, max-age=600");
      await caches.default.put(cacheKey, resp.clone());
      return resp;
    }
    return json({ error: "not found" }, 404);
  },
};

