ALTER TABLE memories ADD COLUMN injection_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE memory_injection_receipts (
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  injected_at TEXT NOT NULL,
  PRIMARY KEY (memory_id, turn_id)
);

CREATE TRIGGER memory_injection_receipt_insert
AFTER INSERT ON memory_injection_receipts
BEGIN
  UPDATE memories SET injection_count = injection_count + 1 WHERE id = NEW.memory_id;
  INSERT INTO memory_lifecycle (memory_id, namespace, seen_count, last_injected_at)
  SELECT id, namespace, 0, NEW.injected_at FROM memories WHERE id = NEW.memory_id
  ON CONFLICT(memory_id) DO UPDATE SET last_injected_at =
    MAX(COALESCE(memory_lifecycle.last_injected_at, ''), excluded.last_injected_at);
END;
