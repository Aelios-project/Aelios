# 发布新版本

[不用 GitHub 的部署](deploy-without-github.md)在 `/admin` 点「更新」时，装的是 git.dan9.si 上**最新一个正式发布**（不算草稿和预发布）里的 `aelios-worker.json`。所以每次想让这些部署更新，就发一个版本。

## 第一次：生成签名钥匙

Worker 只装用你的私钥签过名的包，所以就算 git.dan9.si 被人改了发布页，也装不上别人的代码。钥匙只需要生成一次：

```bash
npm run release:keygen
git add src/release/publicKey.ts
git commit -m "Add release signing key"
```

- 私钥存在你电脑的 `~/.aelios/release-signing-key.pem`（Windows 是 `C:\Users\你的用户名\.aelios\`），只有你能读。另存一份备份到 U 盘或密码管理器里，不要提交，不要发给任何人。
- 公钥自动写进 `src/release/publicKey.ts`，要提交。只有带着这个公钥的版本装上之后，一键更新才会出现：在那之前，Worker 不知道该信谁，就不提供更新。
- 私钥丢了：再生成一把，用户得用新版本源码手动跑一次 `npm run deploy` 才能继续一键更新。私钥泄露了也一样处理，并且尽快发新版本。
- 想换钥匙又不打扰用户：先发一个公钥列表里同时有新旧两把、用旧私钥签的版本，之后的版本再用新私钥签。

## 每次发布

在干净的 `main` 上（已经推到 git.dan9.si）运行：

```bash
npm ci
FORGEJO_TOKEN=<令牌> npm run release:bundle -- --tag v0.2.0 --publish
```

- 令牌在 Forgejo 的 **设置 → 应用 → 生成新令牌** 创建，权限给 **repository: 读写**。
- 私钥不在默认位置时，加 `--key <私钥文件>`，或者设 `AELIOS_RELEASE_KEY`。脚本会先确认这把私钥的公钥已经提交在 `src/release/publicKey.ts` 里，不在就拒绝。
- 脚本先用 `wrangler deploy --dry-run` 打包（不碰 Cloudflare），把版本号和提交写进包里，再连同 D1 迁移和 `wrangler.toml` 里的配置写成 `dist/release/aelios-worker.json`，并用私钥签名写成 `aelios-worker.json.sig`。
- `--publish` 会在当前提交上建标签和发布，并上传这两个文件。发布到别的仓库用 `FORGEJO_URL`、`FORGEJO_REPO`。
- 工作区有改动时脚本会拒绝，免得把本地 `npm run deploy` 写进 `wrangler.toml` 的账户信息打进包里。包里的变量只取已提交的 `wrangler.toml`，`CLOUDFLARE_ACCOUNT_ID`、`AELIOS_BUILD_*`、`AELIOS_UPDATE_SOURCE` 一律不带。

## 不想给脚本令牌

去掉 `--publish`，脚本只生成文件。然后在网页上 **发布 → 新建发布**，标签填同一个版本号，目标选这次打包的提交，把 `dist/release/` 下的两个文件拖进附件，正式发布（不勾预发布）。

## 注意

- 标签必须和打包时的 `--tag` 一样，Worker 会核对。版本号要往上涨，比当前版本旧的发布不会被当成更新。
- 新版本加了新的绑定（新的 KV、R2 等）时，一键更新会停下并提示用户重新跑 `npm run deploy`，发布说明里最好写一句。
- 仓库现在没有 Forgejo Actions 的运行器，所以没加自动发布的工作流。就算以后有了，私钥也最好留在你自己电脑上签。
