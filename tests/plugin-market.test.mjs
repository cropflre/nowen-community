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
test('匿名、版主和其他作者不可越权，审核、回执、重试、版本更替和下架只影响目标稿件', async () => {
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
      batch: (statements) => statements.map((s) => s.run()),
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
  function call(path, user, body, from = origin) {
    return pluginRoutes.request(
      origin + path,
      {
        method: body ? 'POST' : 'GET',
        headers: {
          Cookie: cookie[user] || '',
          Origin: from,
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
  function submit(version = '1.0.0', user = 0, consent = 'yes') {
    const form = new FormData();
    form.set('file', new File([zip({ version })], 'plugin.zip'));
    form.set('image', new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'screen.png'));
    for (const [k, v] of Object.entries({ category: 'editor', license: 'MIT', description: '说明', consent })) form.set(k, v);
    return call('/', user, form);
  }
  const list = async (scope = 'market', user) => (await (await call('/?scope=' + scope, user)).json()).items;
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
  assert.equal((await submit('1.0.2')).status, 201);
  assert.equal((await review(market[0], 'remove')).status, 200);
  assert.equal((await list('mine', 0)).find((item) => item.version === '1.0.2').status, 'returned');
  assert.equal((await receipt(await job(), 'done')).status, 200);
  assert.deepEqual(await list(), []);
  assert.equal(db.prepare('SELECT count(*) n FROM audit_logs').get().n, 4);
  assert.equal(db.prepare('SELECT count(*) n FROM notifications').get().n, 5);
  db.close();
});
