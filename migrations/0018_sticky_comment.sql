-- モデレーターがスレッドの先頭に固定するコメント（Reddit のスティッキーコメント）。1スレッドに1件まで
ALTER TABLE comments ADD COLUMN stickied INTEGER NOT NULL DEFAULT 0;
