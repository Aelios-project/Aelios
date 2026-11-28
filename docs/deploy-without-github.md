# 不用 GitHub 的部署

> English: deploy once from your computer with `npm run deploy`, then click **Update** in `/admin`. It needs a Cloudflare API token with **Account · Workers Scripts · Edit** and **Account · D1 · Edit**.

不想要 GitHub 仓库，也可以直接装发布包。第一次在自己电脑上部署，之后在 `/admin` 点「更新」，Worker 会自己从 git.dan9.si 的发布页取最新版本换上。

**第一次部署**（需要 Node.js 22 和一个 Cloudflare 账号）：

1. 打开 [发布页](https://git.dan9.si/Aelios-project/Aelios/releases)，下载最新版本的源码压缩包并解压。用 git 也行：`git clone --branch <版本号> https://git.dan9.si/Aelios-project/Aelios.git aelios`。
2. 在解压出来的目录里运行：

   ```bash
   npm ci
   npx wrangler login
   npm run deploy
   ```

   部署脚本会创建 D1、Vectorize 和 Queue，应用全部数据库迁移，并把这个 Worker 设为「从发布包更新」。
3. 按 [README 的部署](../README.zh-CN.md#1-部署)第 3 步给 Worker 加 `CHATBOX_API_KEY` Secret。

**以后更新：**

1. 在 Cloudflare 创建一个 API 令牌：**My Profile → API Tokens → Create Token → Create Custom Token**。权限只要两项：**Account · Workers Scripts · Edit** 和 **Account · D1 · Edit**，**Account Resources** 选你自己的账户。
2. 用主钥匙登录 `/admin`。有新版本时右上角会出现「设置更新」，点开填三样：账户 ID（控制台右侧栏或 Workers 概览页能看到）、Worker 名（默认 `companion-memory-proxy`）、刚才的令牌。保存时会先用这个令牌读一次 Worker，读不到就不保存。
3. 之后有新版本时点「更新」。按钮上会写当前版本和最新版本。

令牌用主钥匙派生的密钥加密后存在 D1，不会显示，也不会写进日志。不想存在 D1 的，可以改成 Worker Secret `AELIOS_UPDATE_CLOUDFLARE_TOKEN`。换了主钥匙要重新填一次令牌。

点「更新」时 Worker 按这个顺序做，任何一步出错都停下并在按钮上说明原因：

1. 下载发布页上的 `aelios-worker.json` 和它的签名 `.sig`，用代码里写死的作者公钥验签，验不过就停下，什么都不改。
2. 检查这个 Worker 已有新版本需要的绑定（D1、Vectorize、Queue、Workers AI），并通过数据库确认填的 Worker 就是当前这个。
3. 把新代码上传成一个**还没上线**的版本。绑定、Secret 和你在控制台加的变量都沿用，`wrangler.toml` 里的默认变量按新版本写入（和 `npm run deploy` 一样）。
4. 应用新版本带来的 D1 迁移，已经应用过的跳过。
5. 把新版本发布到 100%，再按新版本更新定时任务。

上传被拒时线上 Worker 和数据库都不变。万一迁移做完了但发布失败，按钮会提示马上重试，重试会跳过已做的迁移直接发布。新版本需要新的 Cloudflare 资源时（比如新加了一种绑定），按钮会说明缺什么，这时用新版本的源码重新跑一次 `npm run deploy`。数据库比发布包还新时不会降级。

第一次从源码部署的 Worker 不知道自己的版本号，会显示「未知版本」并提示可更新，点一次之后就有了。以前在本地用 `npm run deploy` 装的老部署，用新版本源码再跑一次 `npm run deploy`，或者在 Worker 变量里加 `AELIOS_UPDATE_SOURCE=release`，就会换成这种更新方式。

## 相关变量

| 名称 | 类型 | 用途 |
| --- | --- | --- |
| `AELIOS_UPDATE_CLOUDFLARE_TOKEN` | **Secret** | 可选。Cloudflare API 令牌，权限为 **Account · Workers Scripts · Edit** 与 **Account · D1 · Edit**。配置后优先于 `/admin` 里保存的那份 |
| `AELIOS_WORKER_NAME` | Variable | 可选。要更新的 Worker 名。`/admin` 里填的优先；都没填时，从 `*.workers.dev` 地址里取 |
| `AELIOS_UPDATE_SOURCE` | Variable | `npm run deploy` 在非 Workers Builds 部署时自动写成 `release`。老的本地部署手动加上它，就能用这种更新方式 |
| `CLOUDFLARE_ACCOUNT_ID` | Variable | 部署脚本已经写入。`/admin` 里填的账户 ID 优先 |

`AELIOS_UPSTREAM_URL` 同样决定从哪个仓库的发布页取包。

作者怎么发布新版本见 [releasing.md](releasing.md)。
