import { Hono, type Context } from 'hono';
import { denyCrossSite, getActor, parseBody, randomId, sha256, type CommunityBindings } from './security';
import { notifyModeration } from './moderation-mail';

type Env = { Bindings: CommunityBindings };
export type UploadFile = { name: string; data: Uint8Array; digest: string };
export async function uploadFile(name: string, data: Uint8Array): Promise<UploadFile> {
  const hash = await crypto.subtle.digest('SHA-256', data.slice());
  return { name, data, digest: Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('') };
}
const errors: Record<string, string> = {
  STORAGE_PAUSED: '管理员已暂停文件上传，请稍后再试',
  STORAGE_FULL: '社区存储已达上限，暂时停止上传',
  ACCOUNT_YOUNG: '注册满 24 小时后才能保存插件草稿或投稿',
  STORAGE_NEW: '存储空间紧张，暂时仅限注册满 7 天的账号上传',
  STALE_DRAFT: '草稿已更新或过期，请刷新列表',
  DRAFT_LIMIT: '最多保留 3 份草稿，请编辑已有草稿',
  PENDING_LIMIT: '已有 2 份待审核插件，请等待审核',
  USER_DAILY: '每个账号 24 小时内最多投稿 3 次',
  IP_DAILY: '当前网络 24 小时内已达到 10 次投稿上限',
  MEDIA_DAILY: '已达今日图片或草稿上传次数上限',
  USER_FULL: '个人存储已达 30 MiB 上限',
  WRITE_LIMIT: '今日上传额度已用完，请明天再试',
};

export async function storeUpload(
  c: Context<Env>,
  owner: string,
  id: string,
  kind: 'image' | 'draft' | 'pending',
  files: UploadFile[],
  commit: D1PreparedStatement[],
  replaces?: string,
) {
  const db = c.env.DB;
  const ip = await sha256('upload:' + c.req.header('CF-Connecting-IP'));
  const reserve = [
    db
      .prepare('INSERT INTO storage_batches(id,owner,kind,ip_hash,replaces,expires_at) VALUES(?,?,?,?,?,unixepoch()+86400)')
      .bind(id, owner, kind, ip, replaces || null),
  ];
  // 每个物理对象使用不可复用的随机路径。同账号重复字节只增加引用，绝不复用尚未写完的对象。
  for (const file of files) {
    reserve.push(
      db
        .prepare(
          `INSERT INTO storage_files(object_key,owner,digest,bytes,writer)
      SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM storage_files WHERE owner=? AND digest=? AND deleting=0)`,
        )
        .bind('storage/' + randomId(), owner, file.digest, file.data.byteLength, id, owner, file.digest),
      db
        .prepare(
          `INSERT INTO storage_refs(batch_id,name,object_key) VALUES(?,?,(SELECT object_key FROM storage_files
        WHERE owner=? AND digest=? AND deleting=0 AND (writer IS NULL OR writer=?)))`,
        )
        .bind(id, file.name, owner, file.digest, id),
    );
  }
  try {
    await db.batch(reserve);
  } catch (e) {
    const message = e instanceof Error ? e.message : '';
    const code = Object.keys(errors).find((key) => message.includes(key));
    if (code) return c.json({ error: errors[code] }, 429);
    if (message.includes('storage_refs.object_key') || message.includes('storage_batches.replaces'))
      return c.json({ error: '相同文件正在保存，请稍后重试' }, 409);
    return c.json({ error: '暂时无法确认可用额度，未上传文件' }, 503);
  }
  try {
    const { results } = await db
      .prepare('SELECT object_key,digest FROM storage_files WHERE writer=?')
      .bind(id)
      .all<{ object_key: string; digest: string }>();
    for (const row of results) {
      const file = files.find((f) => f.digest === row.digest)!;
      await c.env.MEDIA.put(row.object_key, file.data, { httpMetadata: { cacheControl: 'private, no-store' } });
    }
    const ttl = kind === 'draft' ? 7 : kind === 'pending' ? 15 : null;
    await db.batch([
      db
        .prepare("UPDATE storage_batches SET state='live',expires_at=unixepoch()+?*86400 WHERE id=? AND state='writing'")
        .bind(ttl, id),
      db.prepare('UPDATE storage_files SET writer=NULL WHERE writer=?').bind(id),
      ...commit,
    ]);
    return null;
  } catch (e) {
    // D1 回执丢失时不能误删已提交的对象。未完成的预留由定时任务兜底回收。
    try {
      await db.prepare("UPDATE storage_batches SET state='closed',expires_at=NULL WHERE id=? AND state='writing'").bind(id).run();
    } catch {
      // D1 暂时不可用，保留原来的 24 小时预留到期时间。
    }
    if (e instanceof Error && e.message.includes('UNIQUE constraint failed: plugin_submissions'))
      return c.json({ error: '该版本正在处理，请刷新列表' }, 409);
    return c.json({ error: '保存未确认，请刷新列表核对状态' }, 503);
  }
}

export async function fetchStored(c: Context<Env>, id: string, name: string) {
  const ref = await c.env.DB.prepare(
    `SELECT object_key FROM storage_refs r JOIN storage_batches b ON b.id=r.batch_id
    WHERE r.batch_id=? AND r.name=? AND b.state='live'`,
  )
    .bind(id, name)
    .first<{ object_key: string }>();
  if (!ref) return c.notFound();
  const result = await c.env.DB.prepare(
    `UPDATE storage_control SET
    reads=CASE WHEN day=unixepoch()/86400 THEN reads+1 ELSE 1 END,
    writes=CASE WHEN day=unixepoch()/86400 THEN writes ELSE 0 END,day=unixepoch()/86400
    WHERE day<>unixepoch()/86400 OR reads<30000`,
  ).run();
  if (!result.meta.changes) return c.json({ error: '今日读取额度已用完' }, 429);
  const object = await c.env.MEDIA.get(ref.object_key);
  return object ? new Response(object.body) : c.notFound();
}

async function notifyCapacity(env: CommunityBindings) {
  if (!env.MODERATION_QQ_SMTP) return;
  const result = await env.DB.prepare('UPDATE storage_control SET alerted=unixepoch() WHERE used>=1000000000 AND alerted=0').run();
  if (result.meta.changes && !(await notifyModeration(env, 'storage'))) {
    await env.DB.prepare('UPDATE storage_control SET alerted=0').run();
  }
}

export async function maintainStorage(env: CommunityBindings) {
  const db = env.DB;
  await notifyCapacity(env);
  // 待审稿至少提前一天站内提醒。定时任务中断后恢复也保留完整的提醒窗口。
  await db.batch([
    db.prepare(`UPDATE storage_batches SET reminded_at=unixepoch(),expires_at=max(expires_at,unixepoch()+86400)
      WHERE expires_at<=unixepoch()+86400 AND reminded_at IS NULL AND id IN (SELECT id FROM plugin_submissions WHERE status='pending')`),
    db.prepare(`UPDATE plugin_submissions SET status='rejected',reason='待审核已到期，临时文件已清理，可重新投稿',updated_at=unixepoch()
      WHERE status='pending' AND id IN (SELECT id FROM storage_batches WHERE expires_at<=unixepoch() AND reminded_at<=unixepoch()-86400)`),
    db.prepare(`UPDATE storage_batches SET state='closed',expires_at=NULL WHERE id IN (
      SELECT id FROM storage_batches b WHERE expires_at<=unixepoch()
      AND NOT EXISTS (SELECT 1 FROM plugin_submissions p WHERE p.id=b.id AND p.status IN ('pending','publishing')) LIMIT 500)`),
    db.prepare("DELETE FROM storage_batches WHERE state='closed' AND created_at<unixepoch()-86400"),
    db.prepare('UPDATE storage_batches SET ip_hash=NULL WHERE ip_hash IS NOT NULL AND created_at<=unixepoch()-86400'),
  ]);
  // 先让新请求无法引用待删对象，只有 R2 确认成功后才释放字节数。失败时保留下一轮重试。
  const pending = await db.prepare('SELECT object_key FROM storage_files WHERE deleting=1 LIMIT 500').all<{ object_key: string }>();
  const keys = pending.results.map((r) => r.object_key);
  if (!keys.length) return;
  await env.MEDIA.delete(keys);
  await db
    .prepare('DELETE FROM storage_files WHERE deleting=1 AND object_key IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(keys))
    .run();
}

export const storageRoutes = new Hono<Env>();
storageRoutes.use('*', async (c, next) => {
  if (c.req.method === 'POST' && denyCrossSite(c)) return c.json({ error: 'ORIGIN_DENIED' }, 403);
  if (c.req.method !== 'POST' && (await getActor(c))?.role !== 'admin') return c.json({ error: 'FORBIDDEN' }, 403);
  await next();
});
storageRoutes.get('/', async (c) => {
  const db = c.env.DB;
  const stats = await db
    .prepare(
      `SELECT used,paused,alerted,
    CASE WHEN day=unixepoch()/86400 THEN reads ELSE 0 END reads,
    CASE WHEN day=unixepoch()/86400 THEN writes ELSE 0 END writes,
    (SELECT coalesce(sum(bytes),0) FROM storage_files WHERE object_key IN
      (SELECT r.object_key FROM storage_refs r JOIN plugin_submissions p ON r.batch_id=p.id WHERE p.status='pending')) pending,
    (SELECT coalesce(sum(bytes),0) FROM storage_files WHERE deleting=1 OR object_key IN
      (SELECT r.object_key FROM storage_refs r JOIN storage_batches b ON b.id=r.batch_id WHERE b.expires_at<=unixepoch())) expired
    FROM storage_control`,
    )
    .first();
  const { results } = await db
    .prepare(
      `SELECT u.username,sum(f.bytes) bytes FROM storage_files f JOIN users u ON f.owner=u.id
    GROUP BY f.owner ORDER BY bytes DESC LIMIT 10`,
    )
    .all();
  return c.json({ ...stats, top: results });
});
storageRoutes.post('/', async (c) => {
  const body = await parseBody(c, 128);
  if (typeof body?.paused !== 'boolean') return c.json({ error: 'INVALID_INPUT' }, 400);
  const actor = await getActor(c);
  if (actor?.role !== 'admin') return c.json({ error: 'FORBIDDEN' }, 403);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE storage_control SET paused=?').bind(Number(body.paused)),
    c.env.DB.prepare("INSERT INTO audit_logs(id,actor_id,action,target_type,target_id) VALUES(?,?,?,'storage','community')").bind(
      randomId(),
      actor.id,
      body.paused ? 'storage.pause' : 'storage.resume',
    ),
  ]);
  return c.json({ ok: true });
});
