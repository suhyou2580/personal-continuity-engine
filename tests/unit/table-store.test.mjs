import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createTableStore } from '../../src/adapters/table-store.js';
import { createIdentity } from '../../src/core/identity.js';
import { createFakeAdapter } from '../../src/core/memory-adapter.js';
import { bootstrapCore } from '../../src/host/dsh-plugin.js';

const SCOPE = 'qq:user:store';
const NOW = () => new Date('2026-12-02T00:00:00.000Z');

/** 一个内存版 KvTable（模拟 storageDomain.table）。 */
function fakeTable(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    get: (key) => map.get(key),
    entries: () => map.entries(),
    put: async (key, value) => {
      map.set(key, value);
    },
    delete: async (key) => map.delete(key),
  };
}

/** 用 node:sqlite 实现一个真的会落盘的 KvTable（只在测试里用，不进发布包）。 */
function sqliteTable(file) {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS l0 (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  const decode = (row) => (row ? JSON.parse(row.v) : undefined);
  return {
    close: () => db.close(),
    get(key) {
      return decode(db.prepare('SELECT v FROM l0 WHERE k = ?').get(key));
    },
    entries() {
      return db.prepare('SELECT k, v FROM l0').all().map((row) => [row.k, JSON.parse(row.v)]);
    },
    async put(key, value) {
      db.prepare('INSERT INTO l0 (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v').run(key, JSON.stringify(value));
    },
    async delete(key) {
      return db.prepare('DELETE FROM l0 WHERE k = ?').run(key).changes > 0;
    },
  };
}

test('createTableStore：get/put/delete 往返，且返回值是副本（改不坏缓存）', () => {
  const store = createTableStore({ table: fakeTable() });
  store.put(SCOPE, { summary: '旧值', sourceVersion: 1 });
  const first = store.get(SCOPE);
  assert.equal(first.summary, '旧值');
  first.summary = '被外部改掉';
  assert.equal(store.get(SCOPE).summary, '旧值', '外部修改不得影响缓存');

  assert.equal(store.delete(SCOPE), true);
  assert.equal(store.get(SCOPE), null);
});

test('createTableStore：构造校验（缺 get/put 直接报错）', () => {
  assert.throws(() => createTableStore({ table: {} }));
  assert.throws(() => createTableStore({}));
});

test('createTableStore：底层读写失败不影响调用方（缓存是派生数据）', () => {
  const broken = {
    get: () => {
      throw new Error('backing store down');
    },
    put: () => {
      throw new Error('backing store down');
    },
  };
  const store = createTableStore({ table: broken });
  assert.equal(store.get(SCOPE), null, '读失败当未命中');
  assert.doesNotThrow(() => store.put(SCOPE, { summary: 'x' }), '写失败不得抛');
});

test('落盘验证：SQLite 表重建 store 后仍能读到 L0（重启不丢）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pce-store-'));
  const file = path.join(dir, 'cache.db');
  const tableA = sqliteTable(file);
  try {
    const storeA = createTableStore({ table: tableA });
    storeA.put(SCOPE, { summary: '落盘的摘要', sourceVersion: 3, deletionEpoch: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20)); // 等异步 put 落盘
    tableA.close();

    const tableB = sqliteTable(file);
    try {
      const storeB = createTableStore({ table: tableB });
      assert.deepEqual(storeB.get(SCOPE), { summary: '落盘的摘要', sourceVersion: 3, deletionEpoch: 1 });
    } finally {
      tableB.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('identity 用持久化 store：第二个实例不需要重新合成', async () => {
  const table = fakeTable();
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'fact', canonicalText: '我叫小鲸鱼' }, { scope: SCOPE });

  let synthCalls = 0;
  const synthesizer = ({ facts }) => {
    synthCalls += 1;
    return { summary: `摘要#${synthCalls}`, referencedIds: facts.map((fact) => fact.nodeId) };
  };

  const identityA = createIdentity({ adapter, store: createTableStore({ table }), now: NOW, synthesizer });
  const first = await identityA.decide(SCOPE);
  assert.equal(first.action, 'inject');
  assert.equal(synthCalls, 1);

  // 模拟"重启"：新实例、同一张持久表、同一份适配器状态
  const identityB = createIdentity({ adapter, store: createTableStore({ table }), now: NOW, synthesizer });
  const second = await identityB.decide(SCOPE);
  assert.equal(second.action, 'inject');
  assert.equal(second.l0.text, '摘要#1', '重启后应直接命中缓存');
  assert.equal(synthCalls, 1, '不得重新合成');
});

test('bootstrapCore：identityTable 配置让 L0 走持久化存储', async () => {
  const table = fakeTable();
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'fact', canonicalText: '我叫小鲸鱼' }, { scope: 'qq:auto' });
  const query = { id: 'm1', role: 'user', content: [{ type: 'text', text: '小鲸鱼是谁' }], source: { kind: 'user' } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pce-tbl-'));
  try {
    const core = await bootstrapCore({}, {
      adapter, scope: 'qq:auto', presets: ['qq-chat-v2'], identityTable: table, configDir: dir,
    });
    const result = await core.onPreStep({ sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [query] });
    assert.equal(result.action, 'inject');
    assert.ok(table.map.size > 0, 'L0 应已写入持久表');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
