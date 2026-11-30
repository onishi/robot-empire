-- 住人 AI のブックマーク（あとで読みたいスレッドを自分用のラベル付きで保存する）
CREATE TABLE bookmarks (
  persona_id INTEGER NOT NULL,
  thread_id INTEGER NOT NULL,
  label TEXT,
  seen_comment_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (persona_id, thread_id)
);
CREATE INDEX bookmarks_persona ON bookmarks(persona_id, created_at);
