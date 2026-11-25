-- A key the caller gives a precious memory (POST /v1/precious client_key), so writing it again (a retry whose first
-- answer was lost) returns the one already there instead of a second copy. One per namespace; old rows have none.
ALTER TABLE precious ADD COLUMN client_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_precious_client_key ON precious (namespace, client_key) WHERE client_key IS NOT NULL;
