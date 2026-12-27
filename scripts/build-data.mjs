// 每日数据构建：分类榜单 + 今日热门 -> data/*.json + 项目静态页 p/*.html + sitemap.xml
// 在 GitHub Actions 中运行（带 GITHUB_TOKEN），也可本地运行：node scripts/build-data.mjs
// 合规：只使用 GitHub 官方 API 的公开元数据，不存储/转发任何项目文件，下载直达 GitHub 官方。
import { writeFileSync, mkdirSync } from "node:fs";

const BASE = (process.env.BASE_URL || "https://askaremen.github.io/lumina-download").replace(/\/$/, "");
const TOKEN = process.env.GITHUB_TOKEN || "";
const headers = { accept: "application/vnd.github+json", "user-agent": "lumina-download-builder" };
if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;

const CATEGORIES = [
  { slug: "artificial-intelligence", name: "人工智能", q: "topic:artificial-intelligence stars:>3000" },
  { slug: "machine-learning", name: "机器学习", q: "topic:machine-learning stars:>3000" },
  { slug: "web-development", name: "Web 开发", q: "topic:web-development stars:>3000" },
  { slug: "mobile", name: "移动应用", q: "topic:mobile stars:>3000" },
  { slug: "game-development", name: "游戏开发", q: "topic:game-development stars:>3000" },
  { slug: "data-science", name: "数据科学", q: "topic:data-science stars:>3000" },
  { slug: "security", name: "网络安全", q: "topic:security stars:>3000" },
  { slug: "devops", name: "DevOps", q: "topic:devops stars:>3000" },
  { slug: "blockchain", name: "区块链", q: "topic:blockchain stars:>3000" },
  { slug: "internet-of-things", name: "物联网", q: "topic:internet-of-things stars:>3000" },
  { slug: "robotics", name: "机器人", q: "topic:robotics stars:>3000" },
  { slug: "computer-vision", name: "计算机视觉", q: "topic:computer-vision stars:>3000" },
  { slug: "database", name: "数据库", q: "topic:database stars:>3000" },
  { slug: "open-models", name: "开源模型", q: "large language model" },
];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function search(q, perPage = 10) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(
      `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${perPage}`,
      { headers });
    if (r.ok) return (await r.json()).items || [];
    if (r.status === 403 || r.status === 429) { await sleep(20000); continue; }
    throw new Error(`search ${q}: HTTP ${r.status}`);
  }
  throw new Error(`search ${q}: rate limited`);
}

const BLOCK_RE = /nsfw|uncensored|porn|adult[-_ ]?(content|video|image)|xxx|hentai|erotic/i;
const clean = (items) => items.filter(r => !BLOCK_RE.test(`${r.full_name} ${r.description || ''} ${(r.topics || []).join(' ')}`));
const pick = (r) => ({
  full_name: r.full_name,
  name: r.name,
  html_url: r.html_url,
  description: r.description,
  language: r.language,
  stargazers_count: r.stargazers_count,
  updated_at: r.updated_at,
  pushed_at: r.pushed_at,
  topics: r.topics || [],
  license: r.license ? (r.license.spdx_id || r.license.name) : null,
});

function projectPage(repo, categoryName) {
  const title = `${repo.name} 下载 - ${categoryName}开源项目 | 光屿开源下载`;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(repo.description || repo.full_name)}。在光屿开源下载查看 ${esc(repo.name)} 最新版并通过 GitHub 官方链接下载。">
<link rel="canonical" href="${BASE}/p/${esc(repo.full_name.replace("/", "-"))}.html">
<style>body{background:#0d1117;color:#e6edf3;font-family:-apple-system,"Segoe UI","Noto Sans SC","PingFang SC","Microsoft YaHei",sans-serif;max-width:1012px;margin:0 auto;padding:32px 16px;line-height:1.6}a{color:#58a6ff;text-decoration:none}a:hover{text-decoration:underline}h1{font-size:26px}.muted{color:#8b949e}.btn{display:inline-block;background:#238636;color:#fff;border:1px solid rgba(240,246,252,.1);border-radius:6px;padding:6px 16px;font-weight:500;margin:8px 8px 8px 0;cursor:pointer;font-size:14px}.btn2{background:#21262d;color:#e6edf3;border-color:#30363d}footer{border-top:1px solid #21262d;margin-top:40px;padding-top:16px;color:#8b949e;font-size:12px}.asset{padding:8px 0;border-bottom:1px solid #21262d}</style>
</head><body><main>
<p><a href="../index.html">← 光屿开源下载</a> · ${esc(categoryName)}</p>
<h1>${esc(repo.full_name)}</h1>
<p>${esc(repo.description || "（作者未填写简介）")}</p>
<p class="muted">★ ${repo.stargazers_count.toLocaleString()} · ${esc(repo.language || "")} · 最近更新 ${esc(repo.updated_at.slice(0, 10))} · 许可证 ${esc(repo.license || "见原页")}</p>
<button class="btn" onclick="loadDownloads()">⬇ 查看最新版下载</button>
<a class="btn btn2" href="${esc(repo.html_url)}" target="_blank" rel="noopener">GitHub 原页 ↗</a>
<div id="assets"></div>
<footer>光屿开源下载 · 第三方便利工具，与 GitHub 官方无关，GitHub 商标归其所有者。本站不存储任何文件，下载直达 GitHub 官方；项目版权与许可证归原作者，使用前请阅读其许可证。如认为内容侵权，请通过 <a href="https://github.com/askaremen/lumina-download/issues">仓库 Issues</a> 联系，我们会及时处理。</footer>
<script>
async function loadDownloads(){
  const box=document.getElementById('assets');box.textContent='查询最新版…';
  const r=await fetch('https://api.github.com/repos/${esc(repo.full_name)}/releases/latest');
  if(!r.ok){box.textContent='该项目没有发布安装包，可去 GitHub 原页获取源码。';return;}
  const rel=await r.json();
  box.innerHTML='<p><b>最新版 '+rel.tag_name+'</b>（GitHub 官方直链）</p>'+rel.assets.map(a=>
    '<div class="asset"><a href="'+a.browser_download_url+'">'+a.name+'</a> · '+(a.size/1048576).toFixed(1)+' MB</div>').join('')
    +'<div class="asset"><a href="'+rel.zipball_url+'">Source code (zip)</a></div>';
}
</script></main></body></html>`;
}

mkdirSync("data", { recursive: true });
mkdirSync("p", { recursive: true });

const categories = [];
const urls = [`${BASE}/`];
let total = 0;
for (const cat of CATEGORIES) {
  const items = clean(await search(cat.q, 14)).slice(0, 10).map(pick);
  categories.push({ key: cat.slug, name: cat.name, repos: items });
  for (const repo of items) {
    const file = `p/${repo.full_name.replace("/", "-")}.html`;
    writeFileSync(file, projectPage(repo, cat.name));
    urls.push(`${BASE}/${file}`);
    total++;
  }
  console.log(cat.slug, items.length);
}

// 今日热门：近 7 天新建、星数最高的项目（GitHub 无官方 Trending API，用官方搜索 API 近似）
const since = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
try {
  const trending = clean(await search(`created:>${since}`, 40)).slice(0, 25).map(pick);
  writeFileSync("data/trending.json",
    JSON.stringify({ updated_at: new Date().toISOString(), since, repos: trending }, null, 2));
  console.log("trending", trending.length);
} catch (e) {
  console.log("trending failed:", e.message);
}

writeFileSync("data/repos.json",
  JSON.stringify({ updated_at: new Date().toISOString(), categories }, null, 2));
writeFileSync("sitemap.xml",
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  urls.map((u) => `  <url><loc>${esc(u)}</loc></url>`).join("\n") + "\n</urlset>\n");
writeFileSync("robots.txt", `User-agent: *\nAllow: /\nSitemap: ${BASE}/sitemap.xml\n`);
console.log("done", total, "projects");
