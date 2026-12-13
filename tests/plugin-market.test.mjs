import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { createHash } from 'node:crypto';
import { zipSync, strToU8 } from 'fflate';
import { inspect, pack } from '../src/plugins.ts';

const hooks = registerHooks({
  resolve(id, context, next) {
    return next(
      context.parentURL?.includes('/src/worker/') && id.startsWith('.') && !id.endsWith('.ts') ? id + '.ts' : id,
      context,
    );
  },
});
const { pluginRoutes, registryRoutes } = await import('../src/worker/plugins.ts');
const { storageRoutes, maintainStorage } = await import('../src/worker/storage.ts');
const { default: mediaRoutes } = await import('../src/worker/moderation.ts');
hooks.deregister();

const base = {
  apiVersion: 2,
  id: 'nowenlab.demo',
  name: '社区示例',
  version: '1.0.0',
  runtime: 'sandbox-js',
  main: 'index.js',
  actions: [{ id: 'hello', name: '示例' }],
  permissions: [],
};
const zip = (partial = {}, extra = {}) =>
  zipSync({
    'folder/manifest.json': strToU8(JSON.stringify({ ...base, ...partial })),
    'folder/index.js': strToU8('throw Error("不得运行")'),
    'folder/README.md': strToU8('说明'),
    ...extra,
  });

test('支持源码目录，重新分配社区 ID，拦截危险路径、敏感文件及不受支持的运行时', () => {
  const input = inspect(zip());
  assert.equal(input.description, '说明');
  const item = pack(input, '1234567890123456', 'editor', 'MIT', '介绍');
  assert.equal(item.manifest.publisher, 'community');
  assert.equal(inspect(item.bytes).manifest.id, 'community.u1234567890123456.nowenlab.demo');
  for (const data of [
    zip({ runtime: 'node-action' }),
    zip({ apiVersion: 4 }),
    zip({ runtime: 'declarative' }),
    zip({ main: 'missing.js' }),
    zip({}, { '../extra.js': new Uint8Array() }),
    zip({}, { 'folder/.env': strToU8('secret') }),
    zip({}, { 'folder/data.txt': strToU8('-----BEGIN PRIVATE KEY-----') }),
    zip({}, { 'folder/large.txt': new Uint8Array(4194305) }),
  ])
    assert.throws(() => inspect(data));
  const declaration = {
    ...base,
    runtime: 'declarative',
    main: undefined,
    actions: undefined,
    contributes: { settings: [{ id: 'setting' }] },
  };
  assert.equal(inspect(zipSync({ 'manifest.json': strToU8(JSON.stringify(declaration)) })).manifest.runtime, 'declarative');
});

// 使用实际 SQLite 约束和触发器，R2 用内存对象替代。
function setup() {
  const db = new DatabaseSync(':memory:');
  for (const path of readdirSync('migrations')
    .filter((p) => p.endsWith('.sql'))
    .sort())
    db.exec(readFileSync('migrations/' + path, 'utf8'));
  const objects = new Map();
  const env = {
    LOCAL_TEST_TURNSTILE: '1',
    PLUGIN_QUEUE_TOKEN: 't'.repeat(32),
    MEDIA: {
      put: (k, v) => objects.set(k, v),
      get: (k) => (objects.has(k) ? { body: objects.get(k) } : null),
      delete: (keys) => keys.forEach((k) => objects.delete(k)),
    },
    DB: {
      prepare(sql) {
        return {
          first: () => db.prepare(sql).get(),
          run: () => ({ meta: db.prepare(sql).run() }),
          all: () => ({ results: db.prepare(sql).all() }),
          bind(...args) {
            const stmt = db.prepare(sql);
            return {
              first: () => stmt.get(...args),
              all: () => ({ results: stmt.all(...args) }),
              run: () => ({ meta: stmt.run(...args) }),
            };
          },
        };
      },
      batch(statements) {
        db.exec('BEGIN');
        try {
          const result = statements.map((s) => s.run());
          db.exec('COMMIT');
          return result;
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      },
    },
  };
  const origin = 'http://127.0.0.1';
  const cookie = {};
  for (const [n, role] of ['member', 'admin', 'moderator', 'member'].entries()) {
    const token = String(n).repeat(64);
    db.prepare('INSERT INTO users(id,username,display_name,password_hash,role) VALUES(?,?,?,?,?)').run(
      'u' + n,
      'user' + n,
      role,
      'x',
      role,
    );
    db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(
      createHash('sha256').update(token).digest('hex'),
      'u' + n,
      4000000000,
    );
    cookie[n] = 'nowen_community_session=' + token;
  }
  db.exec('UPDATE users SET created_at=unixepoch()-864000');
  function call(path, user, body, from = origin, routes = pluginRoutes, ip = 'local') {
    return routes.request(
      origin + path,
      {
        method: body ? 'POST' : 'GET',
        headers: {
          Cookie: cookie[user] || '',
          Origin: from,
          'CF-Connecting-IP': ip,
          ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body instanceof FormData ? body : JSON.stringify(body),
      },
      env,
      { waitUntil() {} },
    );
  }
  function queue(path, data, token = env.PLUGIN_QUEUE_TOKEN) {
    return registryRoutes.request(
      origin + path,
      {
        method: data ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      },
      env,
    );
  }
  function submit(version = '1.0.0', user = 0, consent = 'yes', options = {}) {
    const form = new FormData();
    form.set('file', new File([zip({ version, ...options.manifest })], 'plugin.zip'));
    form.set('image', new File([options.image || new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'screen.png'));
    for (const [k, v] of Object.entries({ category: 'editor', license: 'MIT', description: '说明', consent })) form.set(k, v);
    if (options.draft) form.set('draft', '1');
    if (options.draftId) form.set('draftId', options.draftId);
    return call('/', user, form, origin, pluginRoutes, options.ip);
  }
  const list = async (scope = 'market', user) => (await (await call('/?scope=' + scope, user)).json()).items;
  function image(user = 0, bytes = new Uint8Array([255, 216, 255, 123])) {
    return mediaRoutes.request(
      origin + '/uploads',
      { method: 'POST', headers: { Cookie: cookie[user], Origin: origin, 'Content-Type': 'image/jpeg' }, body: bytes },
      env,
    );
  }
  return { db, env, objects, cookie, call, queue, submit, list, origin, image };
}
test('匿名、版主和其他作者不可越权，审核、回执、重试、版本更替和下架只影响目标稿件', async () => {
  const { db, call, queue, submit, list, origin } = setup();
  assert.equal((await call('/?scope=review', 2)).status, 403);
  assert.equal((await call('/?scope=mine')).status, 401);
  assert.equal((await submit('1.0.0', -1)).status, 401);
  assert.equal((await submit('1.0.0', 0, 'no')).status, 400);
  assert.equal((await submit()).status, 201);
  assert.equal((await submit()).status, 409);
  const [first] = await list('review', 1);
  for (const file of ['original', '0', 'package']) {
    for (const user of [undefined, 2, 3]) assert.equal((await call('/' + first.id + '/' + file, user)).status, 404);
    assert.equal((await call('/' + first.id + '/' + file, 0)).status, 200);
  }
  assert.equal((await queue('/next', undefined, 'wrong')).status, 404);
  assert.equal((await queue('/' + first.id + '/package')).status, 404);
  assert.deepEqual(await list(), []);
  const review = (item, action, user = 1, digest = item.digest, from = origin) =>
    call('/' + item.id + '/review', user, { action, digest, reason: '说明' }, from);
  assert.equal((await review(first, 'approve', 0)).status, 403);
  assert.equal((await review(first, 'approve', 2)).status, 403);
  assert.equal((await review(first, 'approve', 1, 'abc')).status, 409);
  assert.equal((await review(first, 'approve', 1, first.digest, 'https://invalid.test')).status, 403);
  assert.equal((await review(first, 'return')).status, 200);
  assert.equal((await review(first, 'approve')).status, 409);
  assert.equal((await submit()).status, 201);
  const [pending] = await list('review', 1);
  assert.equal((await review(pending, 'approve')).status, 200);
  assert.deepEqual(await list(), []);
  const job = async () => (await (await queue('/next')).json()).job;
  const receipt = (item, result) =>
    queue('/' + item.id + '/result', { digest: item.digest, status: item.status, attempts: item.attempts, result });
  const active = await job();
  assert.equal(active.id, pending.id);
  const bytes = await (await queue('/' + active.id + '/package')).arrayBuffer();
  assert.equal(createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), active.digest);
  assert.equal((await receipt(active, 'failed')).status, 200);
  assert.equal((await receipt(active, 'done')).status, 409);
  assert.deepEqual(await list(), []);
  assert.equal((await receipt(await job(), 'done')).status, 200);
  assert.equal((await call('/' + active.id + '/original')).status, 404);
  assert.equal((await call('/' + active.id + '/0')).status, 200);
  assert.equal((await submit()).status, 409);
  assert.equal((await submit('1.0.1')).status, 201);
  assert.equal((await list())[0].version, '1.0.0');
  assert.equal((await review((await list('review', 1))[0], 'approve')).status, 200);
  assert.equal((await receipt(await job(), 'done')).status, 200);
  const market = await list();
  assert.equal(market.length, 1);
  assert.equal(market[0].version, '1.0.1');
  assert.equal((await submit('1.0.2')).status, 429);
  db.exec('UPDATE storage_batches SET created_at=created_at-90000');
  assert.equal((await submit('1.0.2')).status, 201);
  assert.equal((await review(market[0], 'remove')).status, 200);
  assert.equal((await list('mine', 0)).find((item) => item.version === '1.0.2').status, 'returned');
  assert.equal((await receipt(await job(), 'done')).status, 200);
  assert.deepEqual(await list(), []);
  assert.equal(db.prepare('SELECT count(*) n FROM audit_logs').get().n, 4);
  assert.equal(db.prepare('SELECT count(*) n FROM notifications').get().n, 5);
  db.close();
});

const usage = (db) => db.prepare('SELECT * FROM storage_control').get();
test('共享限额在写 R2 前预扣，跨账户并发不会超过 2 GB，未审批管理员不能解除限制', async () => {
  const { db, objects, call, origin, image, submit } = setup();
  const stats = (user, data, from) => call('/', user, data, from, storageRoutes);
  for (const actor of [undefined, 0, 2]) {
    assert.equal((await stats(actor)).status, 403);
    assert.equal((await stats(actor, { paused: true })).status, 403);
  }
  assert.equal((await stats(1, { paused: true }, 'https://bad.invalid')).status, 403);
  assert.equal((await stats(1, { paused: true })).status, 200);
  assert.equal((await image()).status, 429);
  assert.equal((await submit()).status, 429);
  assert.equal(objects.size, 0);
  assert.equal((await stats(1, { paused: false })).status, 200);
  db.exec('UPDATE storage_control SET used=1999999996');
  const results = await Promise.all([image(0), image(3)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 429]);
  assert.equal(objects.size, 1);
  assert.equal(usage(db).used, 2000000000);
  assert.equal((await submit()).status, 429);
  const data = await (await stats(1)).json();
  assert.equal(data.top.length, 1);
  assert.equal(data.top[0].bytes, 4);
  assert.equal(usage(db).writes, 1);
  db.close();
});

test('账号等待期、1.5 GB 门槛、个人 30 MiB 上限、日操作上限均由服务端执行', async () => {
  const { db, objects, submit, image, call } = setup();
  db.exec("UPDATE users SET created_at=unixepoch() WHERE id='u0'");
  assert.equal((await submit()).status, 429);
  assert.equal((await submit('1.0.0', 0, 'yes', { draft: true })).status, 429);
  db.exec("UPDATE users SET created_at=unixepoch()-172800 WHERE id='u0';UPDATE storage_control SET used=1499999999");
  assert.equal((await image()).status, 429);
  db.exec("UPDATE storage_control SET used=0;INSERT INTO storage_files(object_key,owner,bytes) VALUES('prior','u0',31457278)");
  assert.equal((await image()).status, 429);
  assert.equal((await submit()).status, 429);
  assert.equal(objects.size, 0);
  db.exec('UPDATE storage_control SET day=unixepoch()/86400,writes=15000');
  assert.equal((await image(3)).status, 429);
  db.exec('UPDATE storage_control SET day=day-1');
  const upload = await (await image(3)).json();
  assert.equal(usage(db).writes, 1);
  db.exec('UPDATE storage_control SET reads=30000');
  assert.equal((await call('/media/' + upload.id, 3, undefined, undefined, mediaRoutes)).status, 429);
  assert.equal((await call('/media/' + upload.id, 0, undefined, undefined, mediaRoutes)).status, 404);
  db.close();
});

test('同一账号按 SHA-256 去重，拒绝或过期只释放最后一个引用，R2 删除失败不释放额度', async () => {
  const { db, env, objects, image, call } = setup();
  const first = await (await image()).json();
  const second = await (await image()).json();
  assert.equal(objects.size, 1);
  assert.equal(usage(db).used, 4);
  assert.equal((await image(3)).status, 201);
  assert.equal(objects.size, 2);
  for (const item of [first, second]) {
    assert.equal(
      (await call('/admin/uploads/' + item.id + '/review', 1, { action: 'reject' }, undefined, mediaRoutes)).status,
      200,
    );
    db.prepare('UPDATE storage_batches SET expires_at=unixepoch()-1 WHERE id=?').run(item.id);
    if (item === first) {
      await maintainStorage(env);
      assert.equal((await call('/media/' + second.id, 0, undefined, undefined, mediaRoutes)).status, 200);
      assert.equal(objects.size, 2);
    }
  }
  const remove = env.MEDIA.delete;
  env.MEDIA.delete = () => {
    throw Error('R2 不可用');
  };
  await assert.rejects(maintainStorage(env));
  assert.equal(usage(db).used, 8);
  env.MEDIA.delete = remove;
  await maintainStorage(env);
  await maintainStorage(env);
  assert.equal(usage(db).used, 4);
  assert.equal(objects.size, 1);
  db.close();
});

test('草稿、待审、IP 和截图限制独立执行，替换草稿不占第四个名额', async () => {
  const { db, submit, list } = setup();
  const send = (id, extra = {}) => submit('1.0.0', 0, 'yes', { manifest: { id: 'test.p' + id }, ...extra });
  assert.equal((await send(1, { image: new Uint8Array(300001) })).status, 400);
  for (let i = 1; i <= 3; i++) assert.equal((await send(i, { draft: true })).status, 201);
  assert.equal((await send(4, { draft: true })).status, 429);
  const [draft] = await list('mine', 0);
  assert.equal((await send(5, { draft: true, draftId: draft.id })).status, 201);
  assert.equal((await send(6, { draftId: draft.id })).status, 429);
  assert.equal((await send(1)).status, 201);
  assert.equal((await send(2)).status, 201);
  assert.equal((await send(3)).status, 429);
  const ipHash = db.prepare("SELECT ip_hash FROM storage_batches WHERE kind='pending' LIMIT 1").get().ip_hash;
  for (let i = 0; i < 8; i++)
    db.prepare("INSERT INTO storage_batches(id,owner,kind,ip_hash,state) VALUES(?,?,'pending',?,'closed')").run(
      'old' + i,
      'u' + (1 + Math.floor(i / 3)),
      ipHash,
    );
  assert.equal((await submit('1.0.0', 3)).status, 429);
  assert.equal((await submit('1.0.0', 3, 'yes', { ip: 'other' })).status, 201);
  db.close();
});

test('待审过期先通知，审批与过期互斥，发布失败保留文件，验收后切换到 GitHub', async () => {
  const { db, call, env, objects, submit, list, queue } = setup();
  await submit();
  const [item] = await list('mine', 0);
  db.exec('UPDATE storage_batches SET expires_at=unixepoch()-1');
  await maintainStorage(env);
  db.exec('UPDATE storage_batches SET created_at=unixepoch()-90000,expires_at=unixepoch()-1');
  await maintainStorage(env);
  assert.equal(db.prepare('SELECT ip_hash FROM storage_batches').get().ip_hash, null);
  assert.equal(objects.size, 3);
  assert.equal((await list('mine', 0))[0].status, 'pending');
  assert.equal(db.prepare("SELECT count(*) n FROM notifications WHERE dedupe_key LIKE 'expiry:%'").get().n, 1);
  db.exec('UPDATE storage_batches SET expires_at=unixepoch()-1,reminded_at=unixepoch()-90000');
  await maintainStorage(env);
  assert.equal((await list('mine', 0))[0].expired, true);
  assert.equal(objects.size, 0);
  const approve = (x) => call('/' + x.id + '/review', 1, { action: 'approve', digest: x.digest });
  assert.equal((await approve(item)).status, 409);
  await submit('1.1.0');
  const [pending] = await list('review', 1);
  await approve(pending);
  assert.equal((await queue('/' + pending.id + '/original')).status, 404);
  const result = (result, attempts, verified) =>
    queue('/' + pending.id + '/result', { digest: pending.digest, status: 'publishing', result, attempts, verified });
  await result('failed', 0, false);
  assert.equal(db.prepare('SELECT expires_at FROM storage_batches WHERE id=?').get(pending.id).expires_at, null);
  await maintainStorage(env);
  assert.equal(objects.size, 3);
  assert.equal((await result('done', 1, true)).status, 200);
  const ttl = db.prepare('SELECT expires_at-unixepoch() ttl FROM storage_batches WHERE id=?').get(pending.id).ttl;
  assert.ok(ttl >= 86398 && ttl <= 86400);
  db.exec('UPDATE storage_batches SET expires_at=unixepoch()-1');
  await maintainStorage(env);
  assert.equal(objects.size, 0);
  assert.equal(usage(db).used, 0);
  const pkg = await call('/' + pending.id + '/package');
  assert.equal(pkg.status, 302);
  assert.ok(pkg.headers.get('location').endsWith(pending.pluginId + '-1.1.0.nowen-plugin'));
  assert.ok((await call('/' + pending.id + '/0')).headers.get('location').endsWith('screen-0.png'));
  assert.equal((await call('/' + pending.id + '/original', 0)).status, 404);
  db.close();
});

test('写入中断、草稿和退回稿的清理可重试，不误删已批准的帖子图片', async () => {
  const { db, env, objects, submit, call, image, list } = setup();
  const put = env.MEDIA.put;
  env.MEDIA.put = (key, value) => {
    if (objects.size === 1) throw Error('模拟中断');
    return put(key, value);
  };
  assert.equal((await submit('1.0.0', 0, 'yes', { draft: true })).status, 503);
  assert.equal((await list('mine', 0)).length, 0);
  assert.ok(usage(db).used > 0);
  env.MEDIA.put = put;
  await maintainStorage(env);
  assert.equal(usage(db).used, 0);
  const img = await (await image()).json();
  await call('/admin/uploads/' + img.id + '/review', 1, { action: 'approve' }, undefined, mediaRoutes);
  await submit('1.0.0', 0, 'yes', { draft: true });
  await submit('1.1.0');
  const [pending] = await list('review', 1);
  await call('/' + pending.id + '/review', 1, { action: 'return', reason: '修订', digest: pending.digest });
  const ttls = db.prepare("SELECT expires_at-unixepoch() ttl FROM storage_batches WHERE kind<>'image' AND state='live'").all();
  assert.equal(ttls.length, 2);
  assert.ok(ttls.every((x) => x.ttl >= 604798 && x.ttl <= 604800));
  db.exec('UPDATE storage_batches SET expires_at=unixepoch()-1 WHERE expires_at IS NOT NULL');
  await maintainStorage(env);
  assert.equal(usage(db).used, 4);
  assert.equal(objects.size, 1);
  db.close();
});

test('存量图片和旧插件迁移保留原对象映射，未收到归档校验回执的已发布包不自动删除', () => {
  const db = new DatabaseSync(':memory:');
  for (const path of readdirSync('migrations')
    .filter((p) => p.endsWith('.sql') && p < '0007')
    .sort())
    db.exec(readFileSync('migrations/' + path, 'utf8'));
  const id = crypto.randomUUID();
  db.exec(
    "INSERT INTO users(id,username,display_name,password_hash) VALUES('owner','name','name','x');INSERT INTO uploads(id,user_id,object_key,content_type,size_bytes,state) VALUES('photo','owner','pending/original.png','image/png',345,'approved')",
  );
  db.prepare(
    "INSERT INTO plugin_submissions(id,author_id,plugin_id,version,metadata,digest,status) VALUES(?,'owner','legacy.test','1.0.0',?,'abcd','published')",
  ).run(id, JSON.stringify({ images: ['image/png'] }));
  db.exec(readFileSync('migrations/0007_storage_budget.sql', 'utf8'));
  assert.equal(usage(db).used, 345 + 10 * 1024 * 1024);
  assert.equal(db.prepare("SELECT object_key FROM storage_refs WHERE name='image'").get().object_key, 'pending/original.png');
  for (const name of ['0', 'original', 'package']) {
    assert.equal(
      db.prepare('SELECT object_key FROM storage_refs WHERE batch_id=? AND name=?').get(id, name).object_key,
      'plugins/' + id + '/' + name,
    );
  }
  assert.equal(db.prepare('SELECT expires_at FROM storage_batches WHERE id=?').get(id).expires_at, null);
  db.close();
});
