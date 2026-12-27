# 登录 / 会员后端（Cloudflare Worker）

前端是 GitHub Pages 静态站，登录和会员需要一个小后端，放在 Cloudflare Worker（免费额度）。

## 需要站长做的（约 5 分钟）
1. GitHub → Settings → Developer settings → OAuth Apps → New OAuth App
   - Application name: 光屿开源下载
   - Homepage URL: https://askaremen.github.io/lumina-download/
   - Authorization callback URL: https://<你的worker域名>/auth/callback
   - 记下 Client ID，生成 Client Secret（不要发到聊天里）
2. Cloudflare 建 Worker `lumina-download-api`，粘贴 auth-worker.js，绑定 KV 命名空间 `KV`
3. Worker Secrets 里设置：GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET / GITHUB_TOKEN（只读公开仓库的 fine-grained token）/ SESSION_SECRET（随机长字符串）/ ADMIN_SECRET（随机长字符串）
4. 把 Worker 地址填进 index.html 的 API_BASE，重新部署

## 会员开通
- 国内：支付宝收款后站长手动开通（POST /api/admin/member），与光屿壁纸站同价 ¥7/月、¥58/年
- 海外：Dodo Payments 审核通过后接自动开通 webhook

## 国内访问优化（站点镜像）
github.io 在国内同样可能不稳定。把同一仓库再部署一份到 Cloudflare Pages：
1. Cloudflare 控制台 → Workers & Pages → Create → Pages → Connect to Git → 选 askaremen/lumina-download
2. 构建命令留空，输出目录填 `/`，部署
3. 自定义域名绑 `gh.guangyulumina.dpdns.org`（DNS 在 Cloudflare 时自动添加记录）
之后国内用户访问这个镜像域名，内容与 github.io 完全一致、自动同步更新。
后端 Worker 部署后，搜索也走本站域名代理+缓存，用户浏览器不再直连 api.github.com。
