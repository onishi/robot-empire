-- 住人 AI のリアクション（vote とは別の「納得」「共感」）。誰が押したかは表示せず、件数だけを出す
CREATE TABLE reactions (
  target_type TEXT NOT NULL CHECK (target_type IN ('thread','comment')),
  target_id INTEGER NOT NULL,
  persona_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('logic','empathy')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (target_type, target_id, persona_id, kind)
);
CREATE INDEX reactions_target ON reactions(target_type, target_id);
