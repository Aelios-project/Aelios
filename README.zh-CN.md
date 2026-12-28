# Aelios

**给 AI 加一颗长期记忆。** 换窗口、换客户端、换模型，记忆始终跟着你走。

简体中文 | [English](README.md) · QQ 群 `1091783659`

Aelios 是运行在 Cloudflare Workers 上的记忆网关。你的 Chatbox、Claude Code、Codex 或自建代理先连接 Aelios，由 Aelios 转发给模型，同时记录对话并在每轮对话中自动带回相关记忆。

```text
你的客户端  →  Aelios（识别助手、召回、记录）  →  上游模型
```

## 最省事：在网页上一键装

用手机或电脑打开 **<https://install.dan9.si>**，照页面上的两步做：去 Cloudflare 拿一把钥匙，粘回来。它会把 Aelios 和住它的家 [127号公寓](https://git.dan9.si/Aelios-project/Apt-127)（原名 Aelios-resident） 一起装进你自己的 Cloudflare 账号，先接上 Workers AI 的免费模型，最后把地址和钥匙交给你。不用 GitHub，也不用敲命令。

已经装过的，在这里再跑一次就是升级，记忆、聊天记录和钥匙都不动。你粘的钥匙只用这一次，装完就删掉。安装页的代码公开在 [Aelios-installer](https://git.dan9.si/Aelios-project/Aelios-installer)。

## 让 AI 帮你配

如果你使用 Claude Code、Codex、Cursor 等能执行命令的 AI，或已连接 Cloudflare MCP 的 AI，把下面这段话直接发给它。

```text
帮我装好、配好 Aelios（我的 AI 记忆网关）。先读 https://git.dan9.si/Aelios-project/Aelios/raw/branch/main/docs/setup-with-ai.md ，照着做。需要我在浏览器里点、或者需要我自己填 key 的时候，停下来告诉我去哪儿填。
```

从空白 Cloudflare 账号或已有部署开始都可以。AI 会帮你把 Aelios 搬到自己的 GitHub 仓库并部署、生成 Cloudflare 令牌、配置第一位助手并按需导入旧记忆或聊天记录，最后交给你地址（Base URL）、API Key 和模型名。你只需准备一个免费的 Cloudflare 账号和模型厂商的 Key，亲自在浏览器里授权登录并将厂商 Key 存进 Cloudflare 后台，凭证全程不经过对话。

推荐同时开启 **API 模式** 与 **MCP 连接器**。API 模式负责每句话的自动记录与自动召回，MCP 让助手能够主动检索、写入和管理笔记。若只有 Claude 订阅而没有 API，可单独接入 MCP（使用 Claude Code 时配合仓库里的 Hook）。

想自己动手部署，照下面三步即可完成。

## 快速开始

### 1. 部署

Aelios 的代码放在 [git.dan9.si/Aelios-project/Aelios](https://git.dan9.si/Aelios-project/Aelios)。先把它搬到你自己的 GitHub 仓库，再让 Cloudflare 从这个仓库构建。以后在 `/admin` 点「更新」或手动 pull 即可升级（见 [更新到最新版](#更新到最新版)）。

1. 把 Aelios 搬到你的 GitHub。最省事的是用 GitHub 的导入功能：打开 <https://github.com/new/import>，源地址填 `https://git.dan9.si/Aelios-project/Aelios.git`，起个仓库名（设成私有也可以）。用命令行也一样：

   ```bash
   git clone https://git.dan9.si/Aelios-project/Aelios.git aelios && cd aelios
   git remote rename origin dan9
   git remote add origin https://github.com/<你>/<你的仓库>.git
   git push -u origin main
   ```

2. 在 Cloudflare 控制台进入 **Workers & Pages → Create → Import a repository**，关联 GitHub 并选中你的仓库。项目名保持 `companion-memory-proxy`，构建命令填 `npm ci`，部署命令填 `npm run deploy`。部署脚本会自动创建 D1 数据库、Vectorize 索引与 Queue 并应用全部数据库迁移。
3. 部署完成后，打开 Worker 的 **Settings → Variables and Secrets**，新增一个类型为 **Secret** 的 `CHATBOX_API_KEY`，填入自编的高强度随机密码（例如 `openssl rand -base64 32` 生成的值）。这是唯一的必填密钥，其余可选密钥说明见 [SECRETS.md](SECRETS.md)。

部署完成后会得到类似下面的 Worker 地址。

```text
https://companion-memory-proxy.<你的子域>.workers.dev
```

部署请始终使用 `npm run deploy`。直接运行 `wrangler deploy` 会跳过资源初始化与迁移。

「Deploy to Cloudflare」一键部署按钮依赖 GitHub 上的源码，暂时拿掉了。以前用按钮装好的部署照常能用，更新方式和其他仓库一样。

### 2. 加一个助手

在浏览器打开管理面板。

```text
https://<你的 Worker 地址>/admin
```

填入 Worker 地址与 `CHATBOX_API_KEY` 登录，进入 **设置**。

1. 在 **模型与上游** 中填入 32 位 Cloudflare 账号 ID（或自定义 OpenAI 兼容地址）。需要通过 Cloudflare AI Gateway 做完整聊天转发时，在 Worker Secrets 中添加 `CLOUDFLARE_API_TOKEN`。
2. 在 **助手** 中点击 **添加助手**，填写以下三项。

   | 字段 | 作用 | 示例 |
   | --- | --- | --- |
   | 名字（`slug`） | URL 中的路径段，小写英文 | `coder` |
   | 主模型 | 仅匹配到的模型触发召回和记录（支持 `*` 通配） | `anthropic/claude-opus-4-5`、`*deepseek*` |
   | 钥匙 | 允许哪些 Worker 密钥访问该助手 | 勾选主钥匙（`CHATBOX_API_KEY`） |

3. 点击 **保存**。

每位助手对应一个独立入口路径，名字为 `coder` 的助手地址如下。

```text
https://<你的 Worker 地址>/coder/v1
```

只有登记在主模型列表中的模型才会启用记忆，后台分类器或杂务小模型会自动静默透传。

Aelios 默认对所有客户端的自动收录过滤代码和工作工具。纯代码输入直接跳过，对话中的围栏代码块记为 `[code]`，读文件、执行命令和改文件等工具的参数与结果不进入记录。可在助手高级选项中关闭「自动收录时过滤代码和工作工具」。

### 3. 连接客户端

客户端 API Key 统一填 `CHATBOX_API_KEY`，模型名需携带厂商前缀（如 `anthropic/claude-opus-4-5` 或 `deepseek/deepseek-chat`）。

| 客户端 | 配置方式 |
| --- | --- |
| Chatbox、Cherry Studio 等 OpenAI 兼容软件 | 地址填 `https://<你的 Worker 地址>/coder/v1` |
| Claude Code | `ANTHROPIC_BASE_URL=https://<你的 Worker 地址>/coder` |
| Codex | `base_url = "https://<你的 Worker 地址>/coder/v1"` 并设置 `wire_api = "responses"` |

省略助手名直接请求 `/v1` 时，自动路由到该密钥有权使用的第一位助手。

发送一句「请记住，我的测试暗号是苹果星星-0428」，过一会儿在新对话里问「我的测试暗号是什么」，能答出即表示接入成功。

## 更新到最新版

**没有 GitHub 仓库的部署**（从源码直接 `npm run deploy` 装的）：`/admin` 右上角的「更新」会直接装 git.dan9.si 上签过名的新版本，不经过 GitHub。第一次会让你去 Cloudflare 拿一把钥匙（按钮点过去，点「创建」，复制粘回来）。记忆和设置不动。

下面是有 GitHub 仓库的部署的做法。

你的仓库会一直停在搬过来时的那个提交，直到再次拉取上游。下面几种方式都是把 git.dan9.si 的 `main` 合进你的 `main`，之后 Cloudflare 自动运行 `npm ci` 与 `npm run deploy`，应用新的 D1 迁移并完成上线。

所有记忆、设置、助手配置和密钥都保存在你的 Cloudflare 账号中。日常参数都在 `/admin` 修改，仓库代码保持干净，更新就不会冲突。

### 在后台一键更新

用 Workers Builds 部署，选生产 `main` 分支。Fork 和独立副本都可以。用主钥匙登录该 Worker 的 `/admin`，有更新时先点右上角「连接 GitHub」。在 GitHub 创建私有更新 App，选 **Only select repositories**，只安装到自己的仓库。安装授权做一次即可，Aelios 会按需从 GitHub 获取有效期一小时的新令牌。

点「更新」会在你的仓库里运行 **Sync from dan9** 工作流（`.github/workflows/sync-from-dan9.yml`）：拉取上游，能快进就快进，不能就合并，然后推到 `main`。按钮会先跟着工作流、再跟着 Cloudflare 构建显示状态，等新 Worker 上线再消失。遇到冲突时什么都不推送，运行记录的摘要里会写明冲突的文件和手动处理的办法。

- 更新 App 需要 **Actions: Read and write** 权限才能启动工作流。之前连接过的 App 没有这项：在 GitHub 打开 **Settings → Developer settings → GitHub Apps →** 你的 Aelios 更新 App **→ Permissions**，把 **Actions** 设为 **Read and write** 并保存，再到安装页批准新权限。
- 如果仓库的 **Actions** 页显示工作流被关闭（新 Fork 默认关闭），先启用。
- GitHub 不允许默认的 `GITHUB_TOKEN` 推送改动了 `.github/workflows/` 的提交。上游改了工作流文件时，运行会停下并提示添加仓库 secret `AELIOS_SYNC_TOKEN`：一个带 `workflow` 权限的个人访问令牌（fine-grained 令牌只选这个仓库，**Contents** 和 **Workflows** 设为 **Read and write**）。在 **Settings → Secrets and variables → Actions** 添加后重新运行即可。
- 也可以在 **Actions** 页手动运行这个工作流。想每周自动同步，就添加仓库变量 `AELIOS_AUTO_SYNC`，值为 `true`。要换上游，把 `AELIOS_UPSTREAM_URL` 同时设成仓库变量（给工作流）和 Worker 变量（给按钮）。

部署重试和已有令牌的用法见[更新设置](SECRETS.md#后台一键更新)。

### 手动更新

在你仓库的本地克隆里运行：

```bash
git remote add dan9 https://git.dan9.si/Aelios-project/Aelios.git
git pull --no-rebase dan9 main
git push
```

第一行只需运行一次。推送后 Cloudflare 会自动构建。

### 老部署怎么迁

从 GitHub 上 Fork `Aelios-project/Aelios` 部署的，原来的上游已经不在，**Sync fork** 和旧版更新按钮都用不了了。Cloudflare 里的数据不受影响。

1. 按 [手动更新](#手动更新) 运行一次那三行命令，同步工作流和新版更新按钮就一起进来了。
2. 等 Cloudflare 部署完，按上面的说明给更新 App 加 **Actions: Read and write**（用令牌的给 `AELIOS_UPDATE_GITHUB_TOKEN` 加）。
3. 以后在 `/admin` 点「更新」即可。

当初用按钮部署时改过 D1 数据库或 Vectorize 索引名的，在 **Settings → Build → Build Variables and Secrets** 保留 `CMP_D1_NAME` 与 `CMP_VECTORIZE_NAME`，让部署脚本复用旧资源。

## 它如何工作

- **住户盒子** 支持在 `POST /v1/memory/recall` 带上 `mode: "auto"`，与网关共用自动筛选和预算。盒子可把返回的记忆段保留在当前会话中。主动 REST 和 MCP 搜索仍用各自的上限。需要配套的住户版本。
- **每轮自动召回** 每次人类发往主模型的对话，Aelios 并行检索 Vectorize（`memo-kb`）与 D1 全文索引，通过 Workers AI 重排模型（`@cf/baai/bge-reranker-base`）一次批量打分，并将高相关原文片段附加到本轮请求。可在 /admin 的「记忆召回」开启「专名优先召回」（`RECALL_LEXICAL_ANCHORS`，默认关）。网关、REST 和 MCP 先选正常命中，有余量时最多补一条低分结果。稀有专名需要记忆正文或标签佐证。黑话正名或别名须独立出现且至少三个字符，才有补位资格。补位看原始重排分，下限默认 0.05，可填 0 到 1。重排失败或超时时，网关只走普通词面回退，不补位。能不能召回取决于查询和记忆的写法，没有角色或身份上下文的嵌入式名字仍可能漏掉。热路径不调用生成式大模型。
- **白天整理（Daytime Dream）** 默认开启（`ROLLING_DREAM`）。白天对话每累积一段（默认 10 条或 8,000 字），先由 `@cf/cloudflare/clef` 筛选，再由 `DREAM_MODEL`（默认 `workers-ai/@cf/openai/gpt-oss-120b`）生成待审候选。同一事项当天反复确认时共用一条待审候选，全天抽取完成后只审核最后一次明确确认。
- **夜间整理与 Clef 自动审核** 每日定时任务（`10 20 * * *` UTC）处理昨天剩余的对话，由 `@cf/cloudflare/clef` 审核待审候选（`CLEF_AUTO_REVIEW` 默认开启，支持逐条撤回），再写日记。有剩余时间才向前回看三天补跑。定时任务也负责周记、月记和留存清理。
- **多空间读取** 每位助手写入一个 `namespace`，可通过 `readNamespaces` 最多同时召回 8 个空间（如读取历史归档库或共享知识库）。
- **溯源与数据留存** 原始聊天默认保留 7 天（`MESSAGES_RETENTION_DAYS`）。长期未改写、未召回、未再提及的记忆 180 天后标记过期（置顶、身份与人格记忆以及手写记忆永不过期），再过 30 天硬删除。首页每条对话的垃圾桶可以「只删这句」，整理出的记忆保留；也可以「连同整理出的记忆一起撤回」，只撤掉明确引用了这句的记忆。

完整的存储、Dream 调度、来源溯源与当前决定投影设计见 [docs/memory-lifecycle.md](docs/memory-lifecycle.md)。

## 日常管理（`/admin`）

打开 `/admin` 即可管理全部记忆空间。侧栏底部支持切换中文/English（默认跟随浏览器语言）以及浅色/深色主题。

| 页面 | 功能 |
| --- | --- |
| **首页** | 今日对话和最近一批白天整理的结果。「昨晚整理」按同一个对话日期显示整理、审核和日记的进度 |
| **待审** | 候选记忆队列。Clef 夜间核对原话时会一并判断白天整理的陌生操作，无法确定的提案会保留并显示原因。已变更的记忆列在 **本周自动处理** 中，支持一键撤回。关闭 Clef 后，候选由人工或助手经 MCP 审核，陌生操作的提案可以记成新记忆或丢弃。导入候选始终在 **导入的** 分栏等待手动确认 |
| **日记** | 每日日记、每周汇总与每月汇总（约五周前的周记自动并入月记），原文仍在保留期内可点击 **用原文重写这篇** |
| **记忆库** | 按 **重要**、**珍贵**、**黑话**、**小本本**、**手记**、**交接信**、**世界知识** 七栏浏览、搜索、编辑、合并与恢复修订历史（**手记** 栏可按日期翻、搜索和删除助手自己写的手记） |
| **收藏** | 一本邮票册，存放图片、视频和文件（单个最大 95 MB），可在背面写字、改日期。文件存放在你自己的 R2，不参与召回，助手也看不到 |
| **星图** | 在独立页面（`/admin/starmap`）展示 3D 记忆星图 |
| **整理记录** | 查看白天重试、夜间批次和实际的记忆变动。展开技术详情可查看模型和任务编号。支持按日期从保存的进度继续 |
| **导入导出** | 全量备份与恢复、导出记忆（`md` 或 `jsonl`）、导入记忆清单、解析聊天记录抽候选，以及零模型调用的聊天原文归档 |
| **设置** | 常用开关、助手配置、模型与上游（含 ChatGPT 套餐与模型清单）、全部设置、密钥状态与排查工具（召回片段、原始消息与向量维护） |

在 **设置 → 助手** 填写 **初识日期**，首页就会显示你与当前助手认识了几天。天数按浏览器所在时区的日历日期计算。相识满 520 天、整百天或每年的初识纪念日（2 月 29 日认识的，平年在 2 月 28 日），打开首页会落一阵 ✨。这些日子里，网关也会在该记忆空间当天的前三条消息里告诉助手（按 `DREAM_TIME_ZONE` 计算日期），方便它提起；编程会话不加。

### 手动补跑某一天的 Dream

需要补跑漏掉的日期或立即整理某一天时，按以下步骤操作。

1. 打开 **整理记录**，确认 **正在查看** 选中了目标空间。
2. 在 **按日期继续整理** 中选择对话日期。从首页点 **继续整理** 会填好日期并关闭预览。
3. 取消勾选 **只预览，不写入**，再点 **继续整理**。任务会从保存的进度在后台执行，入队后可以关掉页面。
4. 每次处理一批（`DREAM_MAX_MESSAGES`，默认 `40` 条）。还有对话待整理时，可以接着处理下一批。对话已经整理完时，也可用这个入口补审核和缺的日记，跳过已完成的抽取。

若某次任务超过 20 分钟未确认完成，确认任务确实已停后，点 **标记为中断**，再从保存的进度继续。

### 导出、导入与聊天档案

**导入导出** 页面中，除全量备份外的操作均针对当前选中的空间。

- **全量备份** 把所有空间的内容打成一个 zip 存到自己的硬盘：记忆（含修订历史）、日记、手记、小本本、黑话、交接信、聊天档案和收藏的原件。`chats/` 是可以直接打开阅读的聊天记录，`files/` 是收藏的原件，`data/` 是全部内容（每行一条 JSON）。密钥不在其中。首页会在 30 天未备份时提醒一次。
- **从备份恢复** 用于更换账号或重新安装：部署好新的 Aelios（要恢复收藏的话先开通它的存储），在同一页选择 zip 文件。已有的内容不会改动（恢复到原来的库时，备份之后删除过的会重新出现），中途断开后重新开始即可继续；向量和搜索索引会重建，在新库撤回过的内容不会恢复。免费版 D1 每天的写入量有上限，内容很多时可能要分几天完成。

- **导出** 支持 `md` 与 `jsonl`。Markdown 每行一条记忆，包含日期、正文、`#标签` 与反引号键名，本地修改后原样导回会按 key 原地更新并保留历史版本。
- **导入整理好的条目** 支持 `- 2025-12-15 [偏好] 喜欢乌龙茶 #饮食`（日期、类型和标签均可省略）以及普通列表或段落。可选择直接入库（完全重复跳过，高度相似转入待审）或全部先进待审队列。
- **导入聊天记录** 在浏览器本地解析 ChatGPT 与 Claude 导出的 `conversations.json`、酒馆 `.jsonl` 以及「名字：内容」文本，按天分片交给 `DREAM_MODEL` 抽候选并写入待审页 **导入的** 分栏。仅保留被候选引用的原话，不受 7 天清理影响，中途关页下次选同一文件自动续传。
- **聊天档案** 选择 **仅归档原文，供关键词搜索** 时零模型调用按会话归档全文。新对话默认自动归档（**自动归档新聊天**，`CHAT_ARCHIVE_ENABLED`），可在 **设置 → 数据留存** 关闭。MCP 客户端使用 `search_chat` 检索 2 至 120 字符原词或短语，并将命中 ID 传给 `search_chat` 的 `around` 参数即可查看同会话上下文。档案默认长期留存（`CHAT_ARCHIVE_RETENTION_DAYS`）。

## 接入方式与可选功能

### 完整 Cloudflare AI Gateway 与自定义模型清单

1. 在 Cloudflare 控制台 **AI → AI Gateway** 创建网关并存入各家厂商 API Key（BYOK）。
2. 在 Worker Secrets 中添加 `CLOUDFLARE_API_TOKEN`（权限建议勾选 `AI Gateway Run`、`AI Gateway Read`、`Workers AI Read`，维护工具另加 `Vectorize Read`）。
3. 在 `/admin` → **设置 → 模型与上游** 填入 32 位 Cloudflare 账号 ID 并添加助手。

未配置 AI Gateway 或 Cloudflare 令牌时，记忆召回、MCP 和 Workers AI 整理同样可以正常运行。

若想精简客户端里看到的模型列表，可在 **设置 → 模型与上游 → 模型清单 → 编辑** 中勾选常用模型、手填自定义 Provider 或动态路由名，并逐个测试连通性。保存后 `GET /v1/models` 按添加顺序返回这份清单，清单外的模型仍可按名称正常调用。

### 使用自己的 ChatGPT Plus / Pro 套餐

通过 OpenAI 的 Sign in with ChatGPT 直接使用个人套餐额度，无需额外 API Key。

1. 打开 `/admin` → **设置 → 模型与上游 → ChatGPT 套餐 → 管理 → Continue with ChatGPT** 完成登录授权。
2. 授权后浏览器跳转到无法打开的 `127.0.0.1` 地址，复制地址栏完整 URL 粘贴回 `/admin` 并点击 **完成登录**。
3. 模型名写成 `chatgpt/<模型名>`（点 **测试** 查看账号可用型号），在助手主模型中加入 `chatgpt/*` 即可启用记忆。

令牌使用由 `CHATBOX_API_KEY` 派生的密钥加密存储在 D1 中（更换 `CHATBOX_API_KEY` 后需重新登录）。Chat Completions、Anthropic Messages 与 Responses 客户端均可走这条线路，支持函数工具与联网搜索，托管工具（文件搜索、代码解释器、远端 MCP）不受支持。生图工具 `image_generation` 不在 Aelios 这里拦下，而是交给套餐：套餐接了，Chat Completions 客户端在 chunk 或 message 的 `images`（`[{ type: "image_url", image_url: { url: "data:…" } }]`）里拿到图；套餐不接，客户端收到套餐自己的 `400`。`DREAM_MODEL` 与 `DIARY_MODEL` 也可填 `chatgpt/<模型名>`，用量计入套餐限额。GPT 模型的召回注入位置与提示词缓存细节见 [docs/memory-gateway.md](docs/memory-gateway.md)。

### 在 Claude 官方 App、Claude Code、Codex 里用 MCP 记忆

将支持远程 Streamable HTTP MCP 的客户端指向以下地址。

```text
https://<你的 Worker 地址>/mcp?token=<CHATBOX_API_KEY>
```

需要跨设备保存带 `?token=` 的地址时，建议使用权限受限的 `MEMORY_MCP_API_KEY`。

- **Claude 官方 App（网页与手机）** 在 `claude.ai/customize/connectors` 添加自定义连接器并填入上述地址，将只读工具组设为 **总是允许**。由于官方 App 不读取 MCP 服务器自带说明，请将以下提示语粘贴到个人偏好或项目说明中。

```text
我给你接了 Aelios 记忆连接器，那是你对我的长期记忆。每个新对话先调 wake_up 再回我；我提到以前的人和事，或者你要猜我的事之前，先 recall；我说了新的事、改了主意、许了约定，当场 remember；聊得差不多了调 log_conversation。
```

- **不经过网关的客户端** 官方 App 的对话不经过 Aelios 网关，需要助手调用 `log_conversation` 提交对话以便白天/夜间整理和写日记。已走网关的客户端自动记录，无需调用 `log_conversation`。
- **工具集合** 默认暴露 13 个常用工具，在地址末尾加上 `&tools=all` 可额外启用 `memory_get` 与 `memory_export`。

### 作为 magpie 插件使用

代理流量已走 [magpie](https://github.com/yetone/magpie) 网关时，可通过 `GET /v1/hook/identities`、`POST /v1/hook/recall` 与 `POST /v1/hook/record` 在不改动上游的前提下接入记忆，接口契约见 [docs/memory-gateway.md](docs/memory-gateway.md#hook-接口magpie-插件用)。

### 仅 Claude 订阅的 Claude Code Hook

只有 Claude 订阅而无法走 API 模式时，可安装仓库自带的零依赖 Python Hook，为 Claude Code 提供每条消息自动召回与批量写回，详见 [integrations/claude-code/README.md](integrations/claude-code/README.md)。

### 看图转发（导盲犬）

添加 Worker Secret `GUIDE_DOG_API_KEY` 后，客户端可将看图请求发往 `https://<你的 Worker 地址>/v1/guide-dog/chat/completions`（或 Base URL `https://<你的 Worker 地址>/v1/guide-dog`，模型名 `companion`）。导盲犬仅负责转述图片，不写记忆。

### 住在 Cloudflare 里的伴侣（127号公寓）

[127号公寓](https://git.dan9.si/Aelios-project/Apt-127)（原名 Aelios-resident）是运行在 Cloudflare Workers 免费档上的独立 Durable Object 伴侣，将 Telegram 与网页聊天合为同一对话线程。在其设置页填入本 Aelios 的地址、密钥和助手名，即可共享长期记忆、交接信、联网搜索与定时问候。

## 常见注意点与 Workers 免费档提示

- **部署命令** 始终运行 `npm run deploy`，确保 D1、Vectorize、Queue 与迁移同步就绪。
- **Workers 免费档额度** 白天整理（`ROLLING_DREAM`，默认开）与夜间整理共用 Workers AI 每日 10,000 neurons 额度。免费档用户可在 `/admin` 设置中关闭 **白天整理**，把抽取统一留在夜间执行。
- **模型命名** 必须带厂商前缀（如 `anthropic/claude-opus-4-5`、`deepseek/deepseek-chat`），仅将主力聊天模型登记进助手主模型列表，避免把杂务小模型混入记忆。
- **助手名字** 会作为 URL 路径段，使用不含空格的小写英文。
- **Vectorize 索引** 保持 `memo-kb`（1024 维余弦）不被手动删除。

## 文档索引

- AI 自动安装与配置指南 [docs/setup-with-ai.md](docs/setup-with-ai.md)
- 网关架构、上游路由、GPT 缓存与 magpie Hook 契约 [docs/memory-gateway.md](docs/memory-gateway.md)
- 记忆存储、召回、白天与夜间整理、溯源与留存机制 [docs/memory-lifecycle.md](docs/memory-lifecycle.md)
- 请求净化、结构校验与 Anthropic thinking 策略矩阵 [docs/request-contract.md](docs/request-contract.md)
- Secrets 与环境变量管理及旧 Fork 轮换指南 [SECRETS.md](SECRETS.md)
- 安全策略与漏洞披露 [SECURITY.md](SECURITY.md)

---

# 给维护的人

## Cloudflare 资源清单

| 资源 | 默认值 |
| --- | --- |
| Worker | `companion-memory-proxy` |
| D1 数据库 | `companion_memory_proxy` |
| Vectorize 索引 | `memo-kb`（1024 维余弦） |
| Queue | `companion-memory`（`max_batch_size = 1`） |
| R2 存储桶（可选，存放收藏） | `aelios-collection`，绑定名 `COLLECTION` |
| Embedding 模型 | `workers-ai/@cf/baai/bge-m3` |
| Reranker 模型 | `@cf/baai/bge-reranker-base` |
| 默认 Dream / 日记模型 | `workers-ai/@cf/openai/gpt-oss-120b` |
| 筛选 / 审核模型 | `@cf/cloudflare/clef` |

协助他人部署时只关联用户自己的 GitHub 仓库，所有 Secret 均保留在用户自己的 Cloudflare 账号内。

## 端点一览

除 `/health` 与 `/admin` 外，全部接口均需 `Authorization: Bearer <key>`（`/mcp` 同时支持 `?token=`）。网关接口按助手钥匙列表鉴权，记忆接口按 `memory:read` / `memory:write` scope 鉴权。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 健康检查与绑定状态 |
| `GET` | `/admin`、`/admin/starmap` | 管理面板与 3D 记忆星图 |
| `GET` | `/v1/models` | 上游模型目录或已保存的 `modelList` |
| `POST` | `/<slug>/v1/chat/completions`、`/messages`、`/responses` | 记忆网关三协议入口（`/v1/...` 走该钥匙第一位助手） |
| `GET` / `PATCH` | `/api/gateway/config`、`/env`、`/spaces`、`/recalls` | 主人配置、默认值、空间列表与召回排查日志 |
| `GET` / `POST` | `/api/gateway/models`、`/models/test`、`/chatgpt/*` | 模型目录、单模型连通测试与 ChatGPT 套餐登录 |
| `GET` / `POST` | `/v1/hook/identities`、`/recall`、`/record` | 外部网关 Hook 接口（magpie 插件） |
| `GET` / `POST` | `/mcp` | Streamable HTTP MCP 服务 |
| `GET` / `POST` / `PATCH` / `DELETE` | `/v1/memories`、`/v1/memories/:id`、`/revisions`、`/export` | 记忆读写、修订历史与 `md`/`jsonl` 导出 |
| `POST` | `/v1/memory/recall`、`/v1/search/memories`、`/v1/ingest/messages` | 动态召回、不记账搜索与对话写入 |
| `DELETE` | `/v1/raw/:id` | 删除原始对话行（默认 `?mode=clean`，`?mode=withdraw` 同步撤回引用该行的衍生记忆） |
| `GET` | `/v1/memory_boot` | 冷启动包（不含当前交接信） |
| `GET` / `PUT` / `DELETE` | `/v1/handoff` | 当前交接信，写删需携带 `expected_revision` 乐观锁 |
| `GET` / `POST` / `PATCH` / `DELETE` | `/v1/notebook`、`/v1/notebook/:id` | 命名小本本页面（`DELETE ?confirm=all` 清空当前空间） |
| `GET` / `POST` / `DELETE` | `/v1/journal`、`/v1/journal/:id` | 助手自己的手记，只增不改：按日期翻（`date`、`from`、`to`）、关键词搜（`q`）、读单条、写入（`content`，可选 `date`、`client_key`）与删单条。不自动召回、不过期、Dream 不碰 |
| `GET` / `POST` / `PATCH` / `DELETE` | `/v1/collection`、`/v1/collection/:id`、`/:id/file`、`/:id/ticket` | 收藏的文件：上传时正文就是文件本身（`name`、`date`、`note`、`client_key` 放在网址里），`PATCH` 改背面的文字、日期与小图，`ticket` 给出几小时内有效的文件网址。需要绑定 R2（`COLLECTION`） |
| `GET` / `POST` / `PUT` | `/v1/backup`、`/rows`、`/file`、`/index`、`/done` | 全量备份与恢复，管理页使用，只接受主密钥和维护密钥；一次读写一小批 |
| `GET` / `POST` / `DELETE` | `/v1/precious`、`/v1/glossary` | 珍贵原话（`POST /v1/precious` 带 `client_key` 时同一个键只存一条，再写返回已有的那条；之前没带键、内容一样的那条会补上这个键，也不新写）与共享黑话 |
| `GET` / `POST` | `/v1/diary`、`/v1/diary/recent`、`/admin/diary-rewrite` | 日记读取与按原文重写单日日记 |
| `GET` / `POST` | `/v1/dream/status`、`/run`、`/resolve`、`/admin/dream/harvest` | Dream 状态、同步或后台手动执行、卡死任务收尾与单晚收成 |
| `GET` / `POST` | `/v1/candidates`、`/decisions`、`/:id/undo`、`/:id/sources` | 待审队列、Clef 自动判定记录、撤回与引用原话 |
| `GET` / `POST` | `/v1/import/*` | 导入接口（`info`、`entries/preview`、`entries`、`batches`、`chat/chunk`、`candidates`） |

## MCP 工具

- **默认 13 个工具** `wake_up`、`recall`、`remember`、`keep_moment`、`forget`、`learn_word`、`read_diary`、`search_chat`、`log_conversation`、`list_memories`、`handoff`、`notebook`、`journal`
- **关闭 `CLEF_AUTO_REVIEW` 时** 额外列出 `memory_candidates` 与 `memory_review`
- **带 `&tools=all` 参数时** 额外列出 `memory_get` 与 `memory_export`
- **旧工具别名** `memory_boot`、`memory_recall`、`memory_search`、`memory_upsert`、`memory_supersede`、`memory_archive`、`memory_delete`、`memory_ingest`、`memory_pin`、`glossary_set`、`diary_get` 与 `memory_list` 仍可调用以兼容旧脚本，不再出现在默认列表里

## Dream 模型与输出预算

白天整理、夜间抽取、周记汇总与聊天导入默认使用 `DREAM_MODEL`（默认 `workers-ai/@cf/openai/gpt-oss-120b`），日记和月记可通过 `DIARY_MODEL` 单独指定。输出长度上限由 `DREAM_MAX_TOKENS` 控制（1 至 65,536）。在 `/admin` 设置中留空任意文本项都会沿用字段旁显示的生效默认值。仓库模板 `wrangler.toml` 将 `DREAM_MAX_TOKENS` 设为 `8000`。若部署层和面板均未提供新旧配置值，Workers AI 默认使用 `8000`，其他网关沿用上游默认上限。`chatgpt/...` 套餐线路始终使用上游自身上限。

## 本地验证

测试依赖 Node.js 22+。

```bash
npm ci
npm run verify
npm run lint
```

`npm run verify` 执行 TypeScript 类型检查、全量单元测试以及 5 项校验脚本（包含对本地临时 D1 逐条应用 `migrations/` 中的全部迁移）。CI 要求 `npm run lint` 零 error，既有的 `noNonNullAssertion` warning 不阻断合并，切勿使用 Biome 自动修复批量将 `x!.y` 改写为 `x?.y`。

## License

AGPL-3.0。你可以自由使用和修改源码，若对外提供基于修改版的网络服务，须按同一许可开源修改后的代码。v1 最终版本封存在 tag `v1-final`（当时为 MIT 许可）。

## 交流

QQ 群 `1091783659`
