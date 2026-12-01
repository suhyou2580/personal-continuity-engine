import test from 'node:test';
import assert from 'node:assert/strict';

import { createEngineAdapter } from '../../src/adapters/memory-engine.js';
import { assertAdapter, MEMORY_ADAPTER_METHODS } from '../../src/core/memory-adapter.js';
import { ERROR_CODES, PceError } from '../../src/core/errors.js';

/** 一个"长得像 engine service"的替身：只验证字段映射与错误归一。 */
function stubService(overrides = {}) {
  const calls = [];
  const stub = {
    calls,
    search(query, options) {
      calls.push(['search', query, options]);
      return {
        ok: true,
        candidates: [{
          node_id: 'M_1', memory_type: 'preference', state: 'active', summary: '我讨厌香菜',
          source_type: 'user_explicit', created_at: '2026-12-01T00:00:00.000Z',
          relevance: 0.8, score: 0.42, last_recalled_at: null,
        }],
        meta: { candidates: 1, returned: 1, fts_degraded: false },
      };
    },
    commitUsage(input, options) {
      calls.push(['commitUsage', input, options]);
      return { ok: true, counted: true, injected: input.injectedIds.length };
    },
    history(input, options) {
      calls.push(['history', input, options]);
      return {
        ok: true,
        topic_key: 'topic',
        order: 'asc',
        versions: [{ node_id: 'M_1', state: 'superseded', created_at: '2026-12-01T00:00:00.000Z', supersedes: null, canonical_preview: '旧值' }],
      };
    },
    scopeVersion(options) {
      calls.push(['scopeVersion', options]);
      return { owner_scope: options.scope, source_version: 3, deletion_epoch: 1, updated_at: '2026-12-02T00:00:00.000Z' };
    },
    list(filter, options) {
      calls.push(['list', filter, options]);
      return {
        total: 1,
        limit: filter.limit ?? 20,
        offset: 0,
        memories: [{
          node_id: 'M_1', memory_type: 'preference', state: 'active', summary: '我讨厌香菜',
          valid_until: null, created_at: '2026-12-01T00:00:00.000Z',
        }],
      };
    },
    writeStructured(input, options) {
      calls.push(['writeStructured', input, options]);
      return { ok: true, node_id: 'M_9', state: 'active', deduplicated: false };
    },
    correct(input, options) {
      calls.push(['correct', input, options]);
      return { ok: true, newNodeId: 'M_10', supersededNodeId: input.nodeId };
    },
    forget(input, options) {
      calls.push(['forget', input, options]);
      return { ok: true, nodeId: input.nodeId, state: 'deleted' };
    },
    detail(nodeId, options) {
      calls.push(['detail', nodeId, options]);
      return {
        ok: true,
        memory: {
          node_id: nodeId, state: 'active', canonical_text: '我讨厌香菜', summary: '我讨厌香菜',
          source_type: 'user_explicit', sources: [{ source_id: 'qq:msg:1' }],
          last_recalled_at: '2026-12-02T00:00:00.000Z', strength_base: 0.9,
        },
      };
    },
    ...overrides,
  };
  return stub;
}

test('适配器满足 PCE 的 Adapter 契约形状', () => {
  const adapter = createEngineAdapter({ service: stubService() });
  assert.doesNotThrow(() => assertAdapter(adapter));
  for (const method of MEMORY_ADAPTER_METHODS) assert.equal(typeof adapter[method], 'function');
});

test('search：字段映射 + scope/limit 透传', async () => {
  const service = stubService();
  const adapter = createEngineAdapter({ service });
  const result = await adapter.search('香菜', { scope: 'qq:user:a', limit: 5, includeHistorical: true });
  assert.equal(result.candidates[0].nodeId, 'M_1');
  assert.equal(result.candidates[0].type, 'preference');
  assert.equal(result.candidates[0].text, '我讨厌香菜');
  assert.equal(result.candidates[0].relevance, 0.8);
  assert.deepEqual(result.candidates[0].sourceRefs, []);
  const [, query, options] = service.calls[0];
  assert.equal(query, '香菜');
  assert.equal(options.scope, 'qq:user:a');
  assert.equal(options.limit, 5);
  assert.equal(options.includeHistorical, true);
});

test('search：engine 失败映射为 backend_unavailable（让 retriever 降级）', async () => {
  const adapter = createEngineAdapter({ service: stubService({ search: () => ({ ok: false, error: 'db_locked', message: '锁住了' }) }) });
  await assert.rejects(
    () => adapter.search('香菜', { scope: 'qq:user:a' }),
    (error) => error instanceof PceError && error.code === ERROR_CODES.BACKEND_UNAVAILABLE,
  );
});

test('commitUsage：ok=false 不抛错，返回归一后的错误码', async () => {
  const adapter = createEngineAdapter({ service: stubService({ commitUsage: () => ({ ok: false, error: 'commit_failed', message: 'x' }) }) });
  const result = await adapter.commitUsage({ scope: 'qq:user:a', packageId: 'p1', injectedIds: ['M_1'] });
  assert.equal(result.ok, false);
  assert.equal(result.error, ERROR_CODES.BACKEND_UNAVAILABLE);
});

test('history：nodeId/topicKey 二选一传参，结果映射为 versions', async () => {
  const adapter = createEngineAdapter({ service: stubService() });
  const byNode = await adapter.history({ scope: 'qq:user:a', nodeId: 'M_1' });
  assert.equal(byNode.versions[0].nodeId, 'M_1');
  assert.equal(byNode.versions[0].state, 'superseded');
  assert.equal(byNode.versions[0].preview, '旧值');

  const byTopic = await adapter.history({ scope: 'qq:user:a', topicKey: 'topic' });
  assert.ok(byTopic.order === 'asc');
});

test('history：not_found 映射为 NOT_FOUND', async () => {
  const adapter = createEngineAdapter({ service: stubService({ history: () => ({ ok: false, error: 'not_found' }) }) });
  await assert.rejects(
    () => adapter.history({ scope: 'qq:user:a', nodeId: 'M_x' }),
    (error) => error instanceof PceError && error.code === ERROR_CODES.NOT_FOUND,
  );
});

test('scopeVersion：snake_case → camelCase', async () => {
  const adapter = createEngineAdapter({ service: stubService() });
  const version = await adapter.scopeVersion('qq:user:a');
  assert.deepEqual(version, { sourceVersion: 3, deletionEpoch: 1, updatedAt: '2026-12-02T00:00:00.000Z' });
});

test('list：L0 合成需要的字段都映射到位（含 valid_until 透传）', async () => {
  const service = stubService();
  const adapter = createEngineAdapter({ service });
  const facts = await adapter.list({ scope: 'qq:user:a', limit: 50 });
  assert.equal(facts.length, 1);
  assert.equal(facts[0].nodeId, 'M_1');
  assert.equal(facts[0].type, 'preference');
  assert.equal(facts[0].validUntil, null);
  const [, filter, options] = service.calls[0];
  assert.equal(filter.limit, 50);
  assert.equal(options.scope, 'qq:user:a');
});

test('write：PCE 记录 → engine.writeStructured 的入参', async () => {
  const service = stubService();
  const adapter = createEngineAdapter({ service });
  const result = await adapter.write(
    { type: 'preference', text: '我讨厌香菜', sourceType: 'user_explicit', sourceRefs: ['qq:msg:1'] },
    { scope: 'qq:user:a' },
  );
  assert.equal(result.nodeId, 'M_9');
  const [, input, options] = service.calls[0];
  assert.equal(input.memoryType, 'preference');
  assert.equal(input.canonicalText, '我讨厌香菜');
  assert.deepEqual(input.sourceRefs, ['qq:msg:1']);
  assert.equal(options.scope, 'qq:user:a');
});

test('correct / forget / details：字段映射正确', async () => {
  const adapter = createEngineAdapter({ service: stubService() });
  const corrected = await adapter.correct({ scope: 'qq:user:a', nodeId: 'M_1', text: '新值' });
  assert.deepEqual(corrected, { previousNodeId: 'M_1', nodeId: 'M_10' });

  const forgotten = await adapter.forget({ scope: 'qq:user:a', nodeId: 'M_1' });
  assert.equal(forgotten.state, 'deleted');

  const detail = await adapter.details({ scope: 'qq:user:a', nodeId: 'M_1' });
  assert.equal(detail.nodeId, 'M_1');
  assert.deepEqual(detail.sourceRefs, ['qq:msg:1']);
  assert.equal(detail.lastInjectedAt, '2026-12-02T00:00:00.000Z');
});

test('构造校验：缺少 search/commitUsage 的 service 直接报错（早失败）', () => {
  assert.throws(() => createEngineAdapter({ service: {} }), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
});
