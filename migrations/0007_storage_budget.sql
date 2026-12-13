-- 覆盖社区唯一的私有 R2 桶。预留、待删除和使用中的对象都计入总量。
ALTER TABLE plugin_submissions ADD COLUMN archived_at INTEGER;
CREATE TABLE storage_control (
 id INTEGER PRIMARY KEY CHECK(id=1), paused INTEGER NOT NULL DEFAULT 0,
 used INTEGER NOT NULL DEFAULT 0 CHECK(used>=0), alerted INTEGER NOT NULL DEFAULT 0,
 day INTEGER NOT NULL DEFAULT 0, writes INTEGER NOT NULL DEFAULT 0, reads INTEGER NOT NULL DEFAULT 0
);
INSERT INTO storage_control(id) VALUES(1);
CREATE TABLE storage_batches (
 id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), kind TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'writing', ip_hash TEXT, replaces TEXT,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()), expires_at INTEGER, reminded_at INTEGER
);
CREATE INDEX storage_owner ON storage_batches(owner,kind,created_at);
CREATE INDEX storage_ip ON storage_batches(ip_hash,kind,created_at);
CREATE INDEX storage_expiry ON storage_batches(expires_at);
CREATE UNIQUE INDEX storage_edit ON storage_batches(replaces) WHERE state='writing';
CREATE TABLE storage_files (
 object_key TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), digest TEXT,
 bytes INTEGER NOT NULL CHECK(bytes>0), writer TEXT, deleting INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX storage_digest ON storage_files(owner,digest) WHERE deleting=0;
CREATE INDEX storage_usage ON storage_files(owner,bytes);
CREATE INDEX storage_deleting ON storage_files(deleting);
CREATE TABLE storage_refs (
 batch_id TEXT NOT NULL REFERENCES storage_batches(id), name TEXT NOT NULL,
 object_key TEXT NOT NULL REFERENCES storage_files(object_key), PRIMARY KEY(batch_id,name)
);
CREATE INDEX storage_ref_key ON storage_refs(object_key);

-- 原有社区图片有真实字节数。旧插件无大小记录，按原限制保守预留，未确认归档的版本不清理。
INSERT INTO storage_batches(id,owner,kind,state,created_at,expires_at)
 SELECT id,user_id,'image','live',created_at,CASE WHEN state='deleted' THEN unixepoch()+86400 END FROM uploads;
INSERT INTO storage_files(object_key,owner,bytes) SELECT object_key,user_id,size_bytes FROM uploads;
INSERT INTO storage_refs SELECT id,'image',object_key FROM uploads;
INSERT INTO storage_batches(id,owner,kind,state,created_at,expires_at)
 SELECT id,author_id,CASE WHEN status='draft' THEN 'draft' ELSE 'pending' END,'live',created_at,
 unixepoch()+CASE status WHEN 'pending' THEN 1296000 WHEN 'draft' THEN 604800 WHEN 'returned' THEN 604800 WHEN 'rejected' THEN 86400 END
 FROM plugin_submissions;
INSERT INTO storage_files(object_key,owner,bytes)
 SELECT 'plugins/'||id||'/original',author_id,4194304 FROM plugin_submissions
 UNION ALL SELECT 'plugins/'||id||'/package',author_id,4194304 FROM plugin_submissions
 UNION ALL SELECT 'plugins/'||p.id||'/'||j.key,p.author_id,2097152 FROM plugin_submissions p,json_each(p.metadata,'$.images') j;
INSERT INTO storage_refs SELECT substr(object_key,9,36),substr(object_key,46),object_key FROM storage_files WHERE object_key LIKE 'plugins/%';
UPDATE storage_control SET used=(SELECT COALESCE(sum(bytes),0) FROM storage_files);

-- D1 batch 是一个事务。所有限额都在写锁内检查，避免并发请求先读后写穿透。
CREATE TRIGGER storage_admit BEFORE INSERT ON storage_batches BEGIN
 SELECT CASE
  WHEN coalesce((SELECT paused FROM storage_control),1)=1 THEN RAISE(ABORT,'STORAGE_PAUSED')
  WHEN (SELECT used FROM storage_control)>=2000000000 THEN RAISE(ABORT,'STORAGE_FULL')
  WHEN NEW.kind<>'image' AND (SELECT created_at FROM users WHERE id=NEW.owner)>unixepoch()-86400 THEN RAISE(ABORT,'ACCOUNT_YOUNG')
  WHEN (SELECT used FROM storage_control)>=1500000000 AND (SELECT created_at FROM users WHERE id=NEW.owner)>unixepoch()-604800 THEN RAISE(ABORT,'STORAGE_NEW')
  WHEN NEW.replaces IS NOT NULL AND NOT EXISTS(SELECT 1 FROM storage_batches WHERE id=NEW.replaces AND owner=NEW.owner AND kind='draft' AND state='live') THEN RAISE(ABORT,'STALE_DRAFT')
  WHEN NEW.kind='draft' AND NEW.replaces IS NULL AND (SELECT count(*) FROM storage_batches WHERE owner=NEW.owner AND kind='draft' AND state<>'closed')>=3 THEN RAISE(ABORT,'DRAFT_LIMIT')
  WHEN NEW.kind='pending' AND (SELECT count(*) FROM plugin_submissions WHERE author_id=NEW.owner AND status='pending')+
    (SELECT count(*) FROM storage_batches WHERE owner=NEW.owner AND kind='pending' AND state='writing')>=2 THEN RAISE(ABORT,'PENDING_LIMIT')
  WHEN NEW.kind='pending' AND (SELECT count(*) FROM storage_batches WHERE owner=NEW.owner AND kind='pending' AND created_at>unixepoch()-86400)>=3 THEN RAISE(ABORT,'USER_DAILY')
  WHEN NEW.kind='pending' AND (SELECT count(*) FROM storage_batches WHERE ip_hash=NEW.ip_hash AND kind='pending' AND created_at>unixepoch()-86400)>=10 THEN RAISE(ABORT,'IP_DAILY')
  WHEN NEW.kind<>'pending' AND ((SELECT count(*) FROM storage_batches WHERE owner=NEW.owner AND kind=NEW.kind AND created_at>unixepoch()-86400)>=20
     OR (SELECT count(*) FROM storage_batches WHERE ip_hash=NEW.ip_hash AND kind=NEW.kind AND created_at>unixepoch()-86400)>=60) THEN RAISE(ABORT,'MEDIA_DAILY')
 END;
END;

CREATE TRIGGER storage_charge BEFORE INSERT ON storage_files BEGIN
 SELECT CASE
  WHEN (SELECT used FROM storage_control)+NEW.bytes>2000000000 THEN RAISE(ABORT,'STORAGE_FULL')
  WHEN (SELECT used FROM storage_control)+NEW.bytes>1500000000 AND (SELECT created_at FROM users WHERE id=NEW.owner)>unixepoch()-604800 THEN RAISE(ABORT,'STORAGE_NEW')
  WHEN (SELECT COALESCE(sum(bytes),0) FROM storage_files WHERE owner=NEW.owner)+NEW.bytes>31457280 THEN RAISE(ABORT,'USER_FULL')
  WHEN (SELECT writes FROM storage_control WHERE day=unixepoch()/86400)>=15000 THEN RAISE(ABORT,'WRITE_LIMIT')
 END;
 UPDATE storage_control SET used=used+NEW.bytes, writes=CASE WHEN day=unixepoch()/86400 THEN writes+1 ELSE 1 END,
 reads=CASE WHEN day=unixepoch()/86400 THEN reads ELSE 0 END,day=unixepoch()/86400;
END;
CREATE TRIGGER storage_release AFTER DELETE ON storage_files BEGIN
 UPDATE storage_control SET used=used-OLD.bytes,alerted=CASE WHEN used-OLD.bytes<1000000000 THEN 0 ELSE alerted END;
END;
CREATE TRIGGER storage_unlink AFTER DELETE ON storage_refs BEGIN
 UPDATE storage_files SET deleting=1 WHERE object_key=OLD.object_key AND NOT EXISTS(SELECT 1 FROM storage_refs WHERE object_key=OLD.object_key);
END;
CREATE TRIGGER storage_finish AFTER UPDATE OF state ON storage_batches WHEN NEW.state='closed' BEGIN
 DELETE FROM storage_refs WHERE batch_id=NEW.id;
END;
CREATE TRIGGER storage_draft_replaced AFTER DELETE ON plugin_submissions WHEN OLD.status='draft' BEGIN
 UPDATE storage_batches SET state='closed',expires_at=NULL WHERE id=OLD.id;
END;
CREATE TRIGGER storage_review AFTER UPDATE OF status ON plugin_submissions WHEN NEW.status<>OLD.status BEGIN
 UPDATE storage_batches SET expires_at=CASE
  WHEN NEW.archived_at IS NOT NULL THEN NEW.archived_at+86400
  WHEN NEW.status='returned' THEN unixepoch()+604800
  WHEN NEW.status='rejected' THEN min(coalesce(expires_at,unixepoch()+86400),unixepoch()+86400) END
 WHERE id=NEW.id AND state='live';
END;
CREATE TRIGGER storage_image_rejected AFTER UPDATE OF state ON uploads WHEN NEW.state='deleted' BEGIN
 UPDATE storage_batches SET expires_at=unixepoch()+86400 WHERE id=NEW.id;
END;
CREATE INDEX storage_writer ON storage_files(writer) WHERE writer IS NOT NULL;
CREATE INDEX storage_closed ON storage_batches(created_at) WHERE state='closed';
CREATE INDEX storage_ip_expiry ON storage_batches(created_at) WHERE ip_hash IS NOT NULL;
CREATE TRIGGER storage_reminder AFTER UPDATE OF reminded_at ON storage_batches WHEN OLD.reminded_at IS NULL AND NEW.reminded_at IS NOT NULL BEGIN
 INSERT INTO notifications(id,user_id,kind,target_id,dedupe_key)
 VALUES(lower(hex(randomblob(16))),NEW.owner,'plugin_review',NEW.id,'expiry:'||NEW.id);
END;
