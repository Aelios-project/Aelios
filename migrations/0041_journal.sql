-- 手记 journal：模型自己的日记 (MCP journal 工具，REST /v1/journal，面板「记忆库 → 手记」)
--
-- ！！任何召回、过期、自动整理流程都不要读这张表！！
-- (网关每轮注入、recall、REST 召回、retention、Dream 抽取、生命周期、夜审、白天整理 rolling、月度回顾、z_audit……
--  以后新加的整理流程也一样。会读它的只有：journal 工具、/v1/journal、wake_up 的一行条数摘要、导出导入。)
--
-- 为什么单独建表：模型常把带日期的感想、当天过得怎么样写进 remember。那些是日记，不是「以后每次都该想起来的事」，
-- 放在 memories 里会和事实一起参与每轮召回排序、挤占位置，还会被 Dream 改写、合并、过期。
-- 不限制模型记什么、记多少；只是给这类内容一个合适的去处。四个性质都靠「别的流程根本不读这张表」来保证：
--   1. 不参与自动召回：只有模型自己用 journal 翻 (list) 或搜 (search) 才看得到；
--   2. 不过期、不硬删：retention 不扫它，只有人或模型明确按 id 删一条；
--   3. 夜间和白天的自动整理不读、不改、不删、不合并它；
--   4. 能按日期翻、按关键词搜 (下面的 journal_fts)。
-- 只增不改：没有改正文的操作。单条最多 8000 字，条数不设上限，由 src/db/v2/journal.ts 把关。
-- entry_date 是这条记的是哪天 (YYYY-MM-DD，按 Dream 时区算；补记昨天的事可以写昨天)，created_at 是写下的时间。
-- source 是谁写的：mcp (模型通过 journal 工具)、human (面板或 REST 没说是谁)、import (导入)，或 REST 调用方给的值。
-- client_key 是调用方给的键 (同 precious.client_key)：同一空间里同一个键只存一条，重试不会多出一份。

CREATE TABLE IF NOT EXISTS journal_entries (
  rowid INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  namespace TEXT NOT NULL,
  content TEXT NOT NULL,
  entry_date TEXT NOT NULL,
  source TEXT NOT NULL,
  client_key TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_journal_namespace_created ON journal_entries (namespace, created_at);
CREATE INDEX IF NOT EXISTS idx_journal_namespace_date ON journal_entries (namespace, entry_date, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_client_key ON journal_entries (namespace, client_key) WHERE client_key IS NOT NULL;

-- 关键词搜索，做法同 chat_archive_fts：正文只存在 journal_entries，这里只存相邻两字的 bigram 倒排；
-- space 是 namespace 的 sha256。
CREATE VIRTUAL TABLE IF NOT EXISTS journal_fts USING fts5(space, body, content='', contentless_delete=1);

CREATE TRIGGER IF NOT EXISTS journal_entries_delete_fts AFTER DELETE ON journal_entries BEGIN
  DELETE FROM journal_fts WHERE rowid = old.rowid;
END;
