-- 收藏 collection：她想留着的图片、视频和文件 (面板「收藏」，REST /v1/collection)
--
-- ！！任何召回、过期、自动整理流程都不要读这张表！！
-- (同手记 0041：网关注入、recall、retention、Dream、rolling、wake_up 都不读它，也没有 MCP 工具，模型看不到。)
--
-- 文件本身在 R2 (绑定 COLLECTION，可选)，这里只有一行目录：叫什么、哪天的、背面写了什么、一张小图。
-- D1 一行最多 2 MB，BLOB 读出来又是数字数组，放不了文件，所以没绑 R2 就不能收藏。
--
-- object_key 是 R2 里的名字，写成「空间/年/日期 名字-短 id.后缀」，桶里就是能直接搬走的原文件；改名、改日期不动它。
-- state：writing 正在往 R2 写；kept 收着；gone 不要了、等着把 R2 里那份删掉。先记账再动 R2，中途断掉的由下次收藏或
--   删除时顺手清 (src/db/v2/collection.ts 的 staleCollectionItems)，不会在桶里留下没人认的文件。
-- serial 是这个空间里第几枚，按现有最大的往上加，中间删掉的不补。
-- item_date 是这件东西是哪天的 (YYYY-MM-DD)，可以改；created_at 是放进来的时间。
-- thumb 是网页存进来时缩好的小图 (data: 网址)，列表直接用它，不用一张张去 R2 取原图。
-- client_key 是调用方给的键：同一空间里同一个键只收一份，再收返回已有的那份。
-- ticket / ticket_until (毫秒)：给 <img>、<video> 和下载用的临时网址，它们带不了 Authorization 头。

CREATE TABLE IF NOT EXISTS collection_items (
  rowid INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  namespace TEXT NOT NULL,
  serial INTEGER NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  note TEXT NOT NULL DEFAULT '',
  item_date TEXT NOT NULL,
  source TEXT NOT NULL,
  client_key TEXT,
  thumb TEXT,
  object_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'writing',
  ticket TEXT,
  ticket_until INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_collection_shown ON collection_items (namespace, state, item_date, serial);
CREATE INDEX IF NOT EXISTS idx_collection_state ON collection_items (state, created_at) WHERE state != 'kept';
CREATE UNIQUE INDEX IF NOT EXISTS idx_collection_client_key ON collection_items (namespace, client_key)
  WHERE client_key IS NOT NULL AND state != 'gone';
