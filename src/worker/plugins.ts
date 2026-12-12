import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { categories, licenses, inspect, pack, InputError, type Submission } from '../plugins';
import {
  getActor,
  denyCrossSite,
  parseBody,
  randomId,
  rateLimit,
  sha256,
  seconds,
  stringField,
  type CommunityBindings,
} from './security';
import { verifyTurnstile } from './turnstile';
import { detectMime } from './moderation';
import { notifyModeration } from './moderation-mail';

type Env = { Bindings: CommunityBindings };
type Row = Pick<Submission, 'id' | 'version' | 'digest' | 'status' | 'attempts' | 'reason'> & {
  author_id: string;
  plugin_id: string;
  metadata: string;
};
export const pluginRoutes = new Hono<Env>();
export const registryRoutes = new Hono<Env>();
const publicStates = ['published', 'removing'];
const key = (id: string, file: string) => 'plugins/' + id + '/' + file;
const summary = (row: Row, privateView: boolean): Submission => ({
  ...JSON.parse(row.metadata),
  id: row.id,
  pluginId: row.plugin_id,
  version: row.version,
  status: row.status,
  digest: row.digest,
  ...(privateView ? { reason: row.reason, attempts: row.attempts } : { warnings: [] }),
});

pluginRoutes.use('*', async (c, next) => {
  if (c.req.method === 'POST' && denyCrossSite(c)) return c.json({ error: '请从社区页面操作' }, 403);
  await next();
});

pluginRoutes.get('/', async (c) => {
  const scope = c.req.query('scope') || 'market';
  const user = await getActor(c);
  if (scope === 'review' && user?.role !== 'admin') return c.json({ error: '仅管理员可审核插件' }, 403);
  if (scope === 'mine' && !user) return c.json({ error: '请先登录' }, 401);
  const filter = scope === 'review' ? "status<>'draft'" : scope === 'mine' ? 'author_id=?' : "status IN ('published','removing')";
  const args = scope === 'mine' ? [user!.id] : [];
  const submission = c.req.query('submission');
  const id = submission || c.req.query('plugin');
  if (id) args.push(id);
  const page = Math.max(0, Math.min(10000, Number.parseInt(c.req.query('page') || '0', 10) || 0));
  const { results } = await c.env.DB.prepare(
    'SELECT * FROM plugin_submissions WHERE ' +
      filter +
      (submission ? ' AND id=?' : id ? ' AND plugin_id=?' : '') +
      (scope === 'review' ? " ORDER BY status='pending' DESC, updated_at DESC,id" : ' ORDER BY updated_at DESC,id') +
      ' LIMIT 21 OFFSET ?',
  )
    .bind(...args, page * 20)
    .all<Row>();
  return c.json({
    items: results.slice(0, 20).map((row) => summary(row, scope === 'review' || scope === 'mine')),
    more: results.length > 20,
  });
});

pluginRoutes.get('/:id/:file', async (c) => {
  const { id, file } = c.req.param();
  const row = await c.env.DB.prepare('SELECT * FROM plugin_submissions WHERE id=?').bind(id).first<Row>();
  const user = await getActor(c);
  const visible =
    row &&
    (user?.id === row.author_id ||
      (user?.role === 'admin' && row.status !== 'draft') ||
      (publicStates.includes(row.status) && file !== 'original'));
  if (!visible || !['package', 'original', '0', '1', '2'].includes(file)) return c.notFound();
  const object = await c.env.MEDIA.get(key(id, file));
  if (!object) return c.notFound();
  const image = JSON.parse(row.metadata).images[Number(file)];
  return new Response(object.body, {
    headers: {
      'Content-Type': image || 'application/octet-stream',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': image
        ? 'inline'
        : 'attachment; filename="' + row.plugin_id + '-' + row.version + (file === 'original' ? '.zip"' : '.nowen-plugin"'),
    },
  });
});

pluginRoutes.post('/', bodyLimit({ maxSize: 11 * 1024 * 1024, onError: (c) => c.json({ error: '文件过大' }, 413) }), async (c) => {
  const user = await getActor(c);
  if (!user) return c.json({ error: '请先登录' }, 401);
  if (!(await rateLimit(c, 'plugin:' + user.id, 15, 3600))) return c.json({ error: '提交过于频繁，请稍后再试' }, 429);
  if (!(await verifyTurnstile(c, c.req.header('X-Turnstile-Token'))))
    return c.json({ error: '验证已过期，请等待验证完成再试' }, 403);
  const form = await c.req.formData().catch(() => null);
  const file = form?.get('file');
  const draft = form?.get('draft') === '1';
  const description = String(form?.get('description') || '').trim();
  const license = String(form?.get('license') || '');
  const category = String(form?.get('category') || '');
  if (
    !form ||
    !(file instanceof File) ||
    !/\.(zip|nowen-plugin)$/i.test(file.name) ||
    !file.size ||
    file.size > 4194304 ||
    !Object.hasOwn(categories, category) ||
    (!licenses.includes(license) && (!draft || license)) ||
    description.length > 1000 ||
    (!draft && (!description || form.get('consent') !== 'yes'))
  )
    return c.json({ error: '请检查压缩包、介绍、分类、许可证及开源授权' }, 400);
  const original = new Uint8Array(await file.arrayBuffer());
  const owner = (await sha256(user.id)).slice(0, 16);
  let input, artifact;
  try {
    input = inspect(original);
    artifact = pack(input, owner, category, license, description);
  } catch (e) {
    return c.json({ error: e instanceof InputError ? e.message : '请检查 ZIP 和 UTF-8 编码的 manifest.json' }, 400);
  }
  const { id: pluginId, name, version, runtime } = artifact.manifest;
  const existing = await c.env.DB.prepare(
    "SELECT version,status,author_id FROM plugin_submissions WHERE plugin_id=? AND status IN ('published','publishing','pending','removing','removed')",
  )
    .bind(pluginId)
    .all<Row>();
  if (
    !draft &&
    existing.results.some(
      (row) =>
        row.author_id !== user.id ||
        !['published', 'removed'].includes(row.status) ||
        version.localeCompare(row.version, 'en', { numeric: true }) <= 0,
    )
  )
    return c.json({ error: '该插件正在处理，或版本号没有高于已发布版本' }, 409);
  const images: string[] = [];
  const files: [string, Uint8Array][] = [
    ['original', original],
    ['package', artifact.bytes],
  ];
  for (const image of form.getAll('image')) {
    if (images.length === 3 || !(image instanceof File) || image.size > 2097152)
      return c.json({ error: '最多 3 张截图，每张不超过 2 MB' }, 400);
    const data = new Uint8Array(await image.arrayBuffer());
    const type = detectMime(data);
    if (!type) return c.json({ error: '截图请使用 PNG、JPEG 或 WebP' }, 400);
    files.push([String(images.length), data]);
    images.push(type);
  }
  const id = randomId();
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', artifact.bytes.slice())), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
  const metadata = JSON.stringify({
    name,
    description,
    category,
    license,
    runtime,
    author: user.displayName,
    permissions: input.permissions,
    hosts: input.hosts,
    warnings: input.warnings,
    images,
  });
  const status = draft ? 'draft' : 'pending';
  const stored: string[] = [];
  try {
    for (const [file, data] of files) {
      await c.env.MEDIA.put(key(id, file), data);
      stored.push(key(id, file));
    }
    const db = c.env.DB;
    const insert = db
      .prepare(
        'INSERT OR IGNORE INTO plugin_submissions(id,author_id,plugin_id,version,metadata,digest,status) VALUES(?,?,?,?,?,?,?)',
      )
      .bind(id, user.id, pluginId, version, metadata, digest, status);
    const draftId = String(form.get('draftId') || '');
    const [result, replaced] = await db.batch([
      insert,
      db
        .prepare("DELETE FROM plugin_submissions WHERE changes()=1 AND id=? AND author_id=? AND status='draft'")
        .bind(draftId, user.id),
    ]);
    if (replaced.meta.changes) {
      c.executionCtx.waitUntil(c.env.MEDIA.delete(['package', 'original', '0', '1', '2'].map((file) => key(draftId, file))));
    }
    if (!result.meta.changes) {
      await c.env.MEDIA.delete(stored);
      return c.json({ error: '该版本已提交，请刷新列表' }, 409);
    }
  } catch {
    // 提交响应可能丢失，只清理能确认没有记录的对象。
    if (!(await c.env.DB.prepare('SELECT id FROM plugin_submissions WHERE id=?').bind(id).first()))
      await c.env.MEDIA.delete(stored);
    return c.json({ error: '保存失败，请先刷新我的插件核对状态' }, 503);
  }
  if (!draft && c.env.MODERATION_QQ_SMTP) c.executionCtx.waitUntil(notifyModeration(c.env, 'plugin'));
  return c.json({ id, status }, 201);
});

pluginRoutes.post('/:id/review', async (c) => {
  const admin = await getActor(c);
  if (admin?.role !== 'admin') return c.json({ error: '仅管理员可审核插件' }, 403);
  const body = await parseBody(c, 3000);
  const action = body?.action;
  const reason = (body && stringField(body, 'reason', 500)?.trim()) || '';
  const id = c.req.param('id');
  if (
    !body ||
    typeof action !== 'string' ||
    !['approve', 'return', 'reject', 'remove'].includes(action) ||
    (action !== 'approve' && !reason)
  )
    return c.json({ error: '请填写处理原因，最多 500 字' }, 400);
  const db = c.env.DB;
  const row = await db.prepare('SELECT * FROM plugin_submissions WHERE id=?').bind(id).first<Row>();
  if (!row || row.status !== (action === 'remove' ? 'published' : 'pending') || row.digest !== body.digest)
    return c.json({ error: '稿件已变化，请刷新后再审' }, 409);
  const next =
    action === 'remove' ? 'removing' : action === 'approve' ? 'publishing' : action === 'return' ? 'returned' : 'rejected';
  // 下架时一并退回尚未审批的新版，避免作者持续提交阻塞紧急撤销。
  const changes = await db.batch([
    ...(action === 'remove'
      ? [
          db
            .prepare(
              "UPDATE plugin_submissions SET status='returned',reason='插件正在下架，请联系管理员',updated_at=? WHERE plugin_id=? AND status='pending' AND EXISTS(SELECT 1 FROM plugin_submissions WHERE id=? AND status='published')",
            )
            .bind(seconds(), row.plugin_id, id),
        ]
      : []),
    db
      .prepare('UPDATE OR IGNORE plugin_submissions SET status=?,reason=?,updated_at=? WHERE id=? AND status=? AND digest=?')
      .bind(next, reason, seconds(), id, row.status, row.digest),
    db
      .prepare("INSERT INTO audit_logs(id,actor_id,action,target_type,target_id) SELECT ?,?,?,'plugin',? WHERE changes()=1")
      .bind(randomId(), admin.id, 'plugin.' + action, id),
  ]);
  if (!changes[changes.length - 2].meta.changes) return c.json({ error: '稿件状态冲突，请核对是否有版本正在发布' }, 409);
  return c.json({ status: next });
});

// 发布端仅能读取已批准的不可变包，不能批准投稿或浏览私有草稿。
registryRoutes.use('*', async (c, next) => {
  const token = c.env.PLUGIN_QUEUE_TOKEN;
  if (!token || token.length < 32 || c.req.header('Authorization') !== 'Bearer ' + token) return c.notFound();
  await next();
});
registryRoutes.get('/next', async (c) => {
  const row = await c.env.DB.prepare(
    "SELECT * FROM plugin_submissions WHERE status IN ('publishing','removing') ORDER BY attempts,status='removing' DESC,updated_at,id LIMIT 1",
  ).first<Row>();
  return c.json({ job: row ? summary(row, true) : null });
});
registryRoutes.get('/:id/package', async (c) => {
  const id = c.req.param('id');
  const row = await c.env.DB.prepare("SELECT id FROM plugin_submissions WHERE id=? AND status='publishing'").bind(id).first();
  if (!row) return c.notFound();
  const object = await c.env.MEDIA.get(key(id, 'package'));
  return object ? new Response(object.body) : c.notFound();
});
registryRoutes.post('/:id/result', async (c) => {
  const body = await parseBody(c, 2000);
  if (
    !body ||
    typeof body.digest !== 'string' ||
    !['publishing', 'removing'].includes(String(body.status)) ||
    !['done', 'failed', 'invalid'].includes(String(body.result))
  )
    return c.json({ error: '无效回执' }, 400);
  if (
    !Number.isSafeInteger(body.attempts) ||
    typeof body.status !== 'string' ||
    typeof body.result !== 'string' ||
    (body.result === 'invalid' && body.status !== 'publishing')
  )
    return c.json({ error: '无效回执' }, 400);
  const invalid = body.result === 'invalid';
  const status = invalid
    ? 'returned'
    : body.result === 'done'
      ? body.status === 'publishing'
        ? 'published'
        : 'removed'
      : body.status;
  const change = await c.env.DB.prepare(
    'UPDATE plugin_submissions SET status=?,attempts=?,updated_at=?,reason=COALESCE(?,reason) WHERE id=? AND digest=? AND status=? AND attempts=?',
  )
    .bind(
      status,
      body.result === 'failed' ? Number(body.attempts) + 1 : 0,
      seconds(),
      invalid ? '未通过 Nowen 安装校验，请核对 manifest.json 和插件入口后重提' : null,
      c.req.param('id'),
      body.digest,
      body.status,
      body.attempts,
    )
    .run();
  return change.meta.changes ? c.json({ status }) : c.json({ error: '任务已变化' }, 409);
});
