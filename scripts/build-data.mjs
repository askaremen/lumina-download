// 每日数据构建：预抓分类榜单 -> data/repos.json + 项目静态页 p/*.html + sitemap.xml
// 在 GitHub Actions 中运行（带 GITHUB_TOKEN），也可本地运行：node scripts/build-data.mjs
import { writeFileSync, mkdirSync } from "node:fs";

const BASE = (process.env.BASE_URL || "https://example.github.io/lumina-download").replace(/\/$/, "");
const TOKEN = process.env.GITHUB_TOKEN || "";
const headers = { accept: "application/vnd.github+json", "user-agent": "lumina-download-builder" };
if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;

const CATEGORIES = [
  { slug: "wallpaper", name: "壁纸", q: "wallpaper" },
  { slug: "video-downloader", name: "视频下载", q: "video downloader" },
  { slug: "ai-image", name: "AI 绘画", q: "ai image generator" },
  { slug: "screenshot", name: "截图工具", q: "screenshot tool" },
  { slug: "music-player", name: "音乐播放器", q: "music player" },
];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function search(q) {
  const r = await fetch(
    `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&per_page=10`,
    { headers });
  if (!r.ok) throw new Error(`search ${q}: HTTP ${r.status}`);
  return (await r.json()).items;
}

function projectPage(repo, categoryName) {
  const title = `${repo.name} 下载 - ${categoryName}开源项目 | 光屿开源下载`;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(repo.description || repo.full_name)}。在光屿开源下载查看 ${esc(repo.name)} 最新版并通过 GitHub 官方链接下载。">
<link rel="canonical" href="${BASE}/p/${esc(repo.full_name.replace("/", "-"))}.html">
<style>body{background:#0d1117;color:#e6edf3;font-family:-apple-system,"Segoe UI","Noto Sans SC","PingFang SC","Microsoft YaHei",sans-serif;max-width:1012px;margin:0 auto;padding:32px 16px;line-height:1.6}a{color:#58a6ff;text-decoration:none}a:hover{text-decoration:underline}h1{font-size:26px}.muted{color:#8b949e}.btn{display:inline-block;background:#238636;color:#fff;border:1px solid rgba(240,246,252,.1);border-radius:6px;padding:6px 16px;font-weight:500;margin:8px 8px 8px 0}.btn2{background:#21262d;color:#e6edf3;border-color:#30363d}header{border-bottom:1px solid #21262d;padding-bottom:16px;margin-bottom:20px}footer{border-top:1px solid #21262d;margin-top:40px;padding-top:16px;color:#8b949e;font-size:12px}</style>
</head><body><main>
<p><a href="../index.html">← 光屿开源下载</a> · ${esc(categoryName)}</p>
<h1>${esc(repo.full_name)}</h1>
<p class="meta">${esc(repo.description || "（作者未填写简介）")}</p>
<p class="meta">★ ${repo.stargazers_count.toLocaleString()} · ${esc(repo.language || "")} · 最近更新 ${esc(repo.updated_at.slice(0, 10))} · 许可证 ${esc(repo.license?.spdx_id || "见原页")}</p>
<button onclick="loadDownloads()">查看最新版下载</button>
<a href="${esc(repo.html_url)}" target="_blank" rel="noopener">GitHub 原页</a>
<div class="assets" id="assets"></div>
<p class="meta">下载走 GitHub 官方链接，本站不存文件。项目版权归原作者。</p>
<script>
async function loadDownloads(){
  const box=document.getElementById('assets');box.textContent='查询最新版…';
  const r=await fetch('https://api.github.com/repos/${esc(repo.full_name)}/releases/latest');
  if(!r.ok){box.textContent='该项目没有发布安装包，可去 GitHub 原页获取源码。';return;}
  const rel=await r.json();
  box.innerHTML='<b>最新版 '+rel.tag_name+'</b><br>'+rel.assets.map(a=>
    '<a href="'+a.browser_download_url+'">'+a.name+'</a> · '+(a.size/1048576).toFixed(1)+' MB').join('<br>');
}
</script></main></body></html>`;
}

mkdirSync("data", { recursive: true });
mkdirSync("p", { recursive: true });

const all = [];
const urls = [`${BASE}/`];
for (const cat of CATEGORIES) {
  const items = await search(cat.q);
  for (const repo of items) {
    all.push({ category: cat.slug, full_name: repo.full_name, stars: repo.stargazers_count });
    const file = `p/${repo.full_name.replace("/", "-")}.html`;
    writeFileSync(file, projectPage(repo, cat.name));
    urls.push(`${BASE}/${file}`);
  }
  console.log(cat.slug, items.length);
}

writeFileSync("data/repos.json", JSON.stringify({ updated: new Date().toISOString(), items: all }, null, 2));
writeFileSync("sitemap.xml",
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  urls.map((u) => `  <url><loc>${esc(u)}</loc></url>`).join("\n") + "\n</urlset>\n");
writeFileSync("robots.txt", `User-agent: *\nAllow: /\nSitemap: ${BASE}/sitemap.xml\n`);
console.log("done", all.length, "projects");
