# 评测

## 召回回归评测 (`recall/`)

```bash
npm run eval:recall                         # 本地跑一遍，打印五类得分和没过的题
npm run eval:recall -- --verbose            # 每道题的命中都列出来
npm run eval:recall -- --ab RELATION_EXPANSION=off  # 同一套题跑两遍，对比一个设置开和关
npm run eval:recall -- --check              # 和 baseline.json 比，有退步就退出码 1
```

题型照 [LongMemEval](https://arxiv.org/abs/2410.10813) 的五类能力出：

| 类别 | 考什么 |
| --- | --- |
| `extraction` | 单条记忆就能答的问题，召回能不能把它排第一 |
| `multi_session` | 答案散在不同时候记下的两三条记忆里，要一起召回 |
| `knowledge_update` | 事实变过（搬家、换领导、换手机），只给新的，不给旧的；问"以前"时要能给旧的 |
| `temporal` | 问题带时间（五一、11月12日、今年），要给对应那次的记忆 |
| `abstention` | 根本没记过的事，应该什么都不给（不能拿沾边的记忆凑数） |

### 题库

`recall/dataset.json` 是一个虚构用户一年里攒下的四十来条记忆，加三十多道题，全是编的，不含任何真人聊天。
记忆按 `at` 的先后走真实写入路径写进去：

- `fact_key`：普通写入 (`upsertMemoryByFactKey`)
- `supersedes: <key>`：替换一条旧记忆 (`supersedeMemory`，旧条变 superseded)
- `rewrites: <key>`：同 fact_key 原地改写 (旧文本进修订表)
- `valid_as_of`：事实从哪天起成立
- `relations`：记忆之间的关系边，和夜间整理建的一样

每道题写清楚期望：`top`（必须排第一）、`all`（必须都在）、`none`（不许出现）、`empty`（应该什么都不给）。
想加自己的真实场景，照格式往里加题，然后 `npm run eval:recall -- --write-baseline` 更新基线。

输出的几列：

- `pass`：这一类过了几道
- `recall@k`：期望的记忆有几成召回了
- `MRR`：第一条期望记忆排第几（倒数的平均）
- `noise/q`：每道题平均多给了几条没人要的

### 本地模式和远端模式

本地模式（默认）不联网、不花钱：D1 用 node:sqlite 跑全部迁移，向量和重排换成确定性的替身——
看问题里的字和二字词有多少出现在记忆里，向量分按 bge-m3 的量程放在 0.3–1 之间。
所以本地分数衡量的是**召回管线的逻辑**：混合检索、版本替换、分数地板、意图识别、关系扩展、有效时间，
不衡量 bge-m3 和 bge-reranker 的语义理解。换个说法、不共享字面的问题，本地替身答不上，这是替身的限制。

远端模式对一个已部署的 Aelios 跑同一套题，用的是真实模型：

```bash
AELIOS_EVAL_KEY=… npm run eval:recall -- --base-url https://你的-aelios.workers.dev
```

- 需要一把能自选空间（`chooseNamespace`）、有 `memory:read` 和 `memory:write` 的 API key。
- 题库写进单独的空间 `eval-recall-<时间戳>`（`--namespace` 可改，但必须以 `eval-recall-` 开头），跑完删掉自己写的记忆（`--keep` 保留）。
- 写入之前先确认空间：`GET /v1/memories` 回报的实际空间必须就是要写的那个（key 绑死了空间就会回报它自己的空间），而且这个空间是空的，否则直接停下；服务端太旧、不回报实际空间时也不跑。之后每个请求都带 `X-Aelios-Require-Namespace: 1`，服务端发现 key 用不了这个空间就在落库前返回 409，不会退回 key 绑定的空间。
- 每一趟的 `fact_key` 带一段随机前缀，写入只会新建或改写这一趟自己的记录。清理只删这一趟自己新建的记录，按写入回报的实际空间删；日志只按真正删掉的条数记，删不掉的逐条报出来，整趟以失败结束，提示手动删除。
  第一条写入如果落到了别的空间，立刻停下并删掉它，不会碰真实记忆。
- REST 没有替换和关系边的写入口：`supersedes` 改成同 fact_key 原地改写，关系边不写，所以依赖关系扩展的题在远端只反映主检索。
- 会花一点 Workers AI 额度（每条记忆一次向量、每道题一次向量加一次重排）。

`--ab` 只在本地有效；远端的设置请在 `/admin` 改。

### 基线

`recall/baseline.json` 记着每道题当前过没过。`npm test` 里的 `tests/recall-eval.test.ts` 会跑本地评测，
原本过的题挂了就失败；改动让某道题新过了，同一个提交里更新基线。

## Dream 抽取（旧 harness 已随 v3-slim 退役）

v3 移除了 4h `extractPipeline` 和 `memory_extract_dryrun` MCP 工具。夜间抽取改由 dream 管线（`src/memory/dreamExtract.ts`）在每日 cron 中执行，产物全部进 candidates 审核队列。

如需评估 dream 抽取质量，使用 `POST /v1/dream/run` 且 `dry_run=true`，查看返回的 `extracted_memories` 与 `routing_plan`。
