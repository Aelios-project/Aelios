# 发版（给维护的人）

`/admin` 的「更新」装的是 git.dan9.si 上 `Aelios-project/Aelios` **最新一个正式发布**。想让大家更新，就发一个版本：

```bash
git switch main && git pull && npm ci
FORGEJO_TOKEN=<有仓库写权限的令牌> npm run release:bundle -- --tag v1.2.0 --publish
```

- 版本号只能往上走（`v主.次.补`），Worker 不装比自己旧的。
- 发布里是一份签了名的说明 `aelios-worker.json`（D1 迁移、Worker 配置、每个模块的 SHA-256）、它的签名，和各个模块文件。只签说明，模块靠哈希核对，免费档 10ms 的 CPU 也够。
- 签名私钥默认在 `~/.config/aelios-release/ed25519-private.pem`，和 127号公寓共用一把；公钥在 `src/release/publicKey.ts`。私钥丢了，所有人都得手动部署一次才能换新钥匙，所以要另存一份。换钥匙时先发一版把新公钥加进去（旧的留着、用旧的签），下一版再用新的签。
- 新版本要新建资源（新的 KV、R2 之类）时，一键更新会停下并提示手动部署一次，发布说明里写一句。可有可无的资源（如收藏的 R2 桶 `COLLECTION`）不要写进 `wrangler.toml`，写进去就成了必需的，没有它的人会更新不了。
