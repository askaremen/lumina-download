# Ace开源下载中转站

面向中文用户的 GitHub 搜索与下载便利站（第三方工具，与 GitHub 官方无关）。

- 中文搜索开源项目，按星数排序
- 最新版文件按系统标注，点击走 GitHub 官方下载链接，本站不存文件、不限大小
- 一键复制 clone 命令；附 GitHub 链接生成器
- GitHub Actions 每日更新分类榜单与项目静态页，自动部署到 GitHub Pages

## 部署

1. 在 GitHub 新建公开仓库（建议名 `lumina-download`），把本目录全部文件推上去。
2. 仓库 Settings → Pages → Source 选 **GitHub Actions**。
3. 把 `.github/workflows/update-data.yml` 里的 `BASE_URL` 改成真实站点地址。
4. Actions 页手动运行一次 *Update rankings and project pages*，再运行 *Deploy to GitHub Pages*。
5. 可选：绑定自有域名（Settings → Pages → Custom domain），并同步修改 `BASE_URL`。

## 本地预览

```bash
node scripts/build-data.mjs   # 生成 data/、p/、sitemap.xml
python3 -m http.server 8000   # 打开 http://localhost:8000
```

项目版权归原作者，下载前请留意许可证。
