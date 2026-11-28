-- 投稿・コメントを書いた本人が編集した日時（Reddit の「編集済み」表示用）
ALTER TABLE threads ADD COLUMN edited_at TEXT;
ALTER TABLE comments ADD COLUMN edited_at TEXT;
