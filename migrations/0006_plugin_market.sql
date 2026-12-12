CREATE TABLE plugin_submissions (
 id TEXT PRIMARY KEY NOT NULL,
 author_id TEXT NOT NULL REFERENCES users(id),
 plugin_id TEXT NOT NULL,
 version TEXT NOT NULL,
 metadata TEXT NOT NULL,
 digest TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('draft','pending','returned','rejected','publishing','published','superseded','removing','removed')),
 reason TEXT NOT NULL DEFAULT '',
 attempts INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE UNIQUE INDEX plugin_in_review ON plugin_submissions(plugin_id) WHERE status IN ('pending','publishing','removing');
CREATE UNIQUE INDEX plugin_released ON plugin_submissions(plugin_id,version) WHERE status IN ('publishing','published','superseded','removing','removed');
CREATE INDEX plugin_owner ON plugin_submissions(author_id,updated_at);
CREATE INDEX plugin_queue ON plugin_submissions(status,updated_at);

-- 沿用 0005 的迁移方式保留历史通知和已读状态。
CREATE TABLE notifications_plugins (
 id TEXT PRIMARY KEY NOT NULL,
 user_id TEXT NOT NULL REFERENCES users(id),
 kind TEXT NOT NULL CHECK(kind IN ('topic_published','reply_approved','best_answer','plugin_review')),
 target_id TEXT NOT NULL,
 dedupe_key TEXT NOT NULL UNIQUE,
 read_at INTEGER,
 created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
INSERT INTO notifications_plugins SELECT id,user_id,kind,target_id,dedupe_key,read_at,created_at FROM notifications;
DROP TABLE notifications;
ALTER TABLE notifications_plugins RENAME TO notifications;
CREATE INDEX notifications_user_idx ON notifications(user_id,read_at,created_at);

CREATE TRIGGER notify_plugin_review AFTER UPDATE OF status ON plugin_submissions
WHEN NEW.status IN ('returned','rejected','published','removed') AND OLD.status <> NEW.status
BEGIN
 INSERT INTO notifications(id,user_id,kind,target_id,dedupe_key)
 VALUES(lower(hex(randomblob(16))),NEW.author_id,'plugin_review',NEW.id,'plugin:'||NEW.id||':'||NEW.status);
END;

CREATE TRIGGER replace_plugin_version AFTER UPDATE OF status ON plugin_submissions
WHEN NEW.status='published'
BEGIN
 UPDATE plugin_submissions SET status='superseded' WHERE plugin_id=NEW.plugin_id AND status='published' AND id<>NEW.id;
END;
