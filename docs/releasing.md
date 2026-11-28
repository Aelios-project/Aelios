# 发布新版本

[不用 GitHub 的部署](deploy-without-github.md)在 `/admin` 点「更新」时，装的是 git.dan9.si 上**最新一个正式发布**（不算草稿和预发布）里的 `aelios-worker.json`。所以每次想让这些部署更新，就发一个版本。

## 一条命令发布

在干净的 `main` 上（已经推到 git.dan9.si）运行：

```bash
npm ci
FORGEJO_TOKEN=<令牌> npm run release:bundle -- --tag v0.2.0 --publish
```

- 令牌在 Forgejo 的 **设置 → 应用 → 生成新令牌** 创建，权限给 **repository: 读写**。
- 脚本先用 `wrangler deploy --dry-run` 打包（不碰 Cloudflare），把版本号和提交写进包里，再连同 D1 迁移和 `wrangler.toml` 里的配置写成 `dist/release/aelios-worker.json` 和 `aelios-worker.json.sha256`。
- `--publish` 会在当前提交上建标签和发布，并上传这两个文件。发布到别的仓库用 `FORGEJO_URL`、`FORGEJO_REPO`。
- 工作区有改动时脚本会拒绝，免得把本地 `npm run deploy` 写进 `wrangler.toml` 的账户信息打进包里。包里的变量只取已提交的 `wrangler.toml`，`CLOUDFLARE_ACCOUNT_ID`、`AELIOS_BUILD_*`、`AELIOS_UPDATE_SOURCE` 一律不带。

## 不想给脚本令牌

去掉 `--publish`，脚本只生成文件。然后在网页上 **发布 → 新建发布**，标签填同一个版本号，目标选这次打包的提交，把 `dist/release/` 下的两个文件拖进附件，正式发布（不勾预发布）。

## 注意

- 标签必须和打包时的 `--tag` 一样，Worker 会核对。
- 新版本加了新的绑定（新的 KV、R2 等）时，一键更新会停下并提示用户重新跑 `npm run deploy`，发布说明里最好写一句。
- 仓库现在没有 Forgejo Actions 的运行器，所以没加自动发布的工作流。以后有了运行器，可以在推标签时跑同一条命令。
