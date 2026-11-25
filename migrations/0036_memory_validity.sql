-- Event-validity time: the window during which a remembered fact was true.
-- memory_lifecycle.valid_as_of already holds the start; valid_until is the end (exclusive).
-- Both stay NULL when nobody said when; recall then behaves exactly as before.
ALTER TABLE memory_lifecycle ADD COLUMN valid_until TEXT;
-- When a newer version closed this window, its id; undoing that replacement reopens the window.
ALTER TABLE memory_lifecycle ADD COLUMN valid_until_closed_by TEXT;

-- An in-place rewrite keeps the old window with the old text.
ALTER TABLE memory_revisions ADD COLUMN valid_as_of TEXT;
ALTER TABLE memory_revisions ADD COLUMN valid_until TEXT;

-- Extraction proposes a window; approval carries it onto the memory.
ALTER TABLE memory_candidates ADD COLUMN valid_from TEXT;
ALTER TABLE memory_candidates ADD COLUMN valid_until TEXT;
