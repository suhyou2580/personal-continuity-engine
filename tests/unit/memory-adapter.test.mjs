import test from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAdapter, assertAdapter, MEMORY_ADAPTER_METHODS } from '../../src/core/memory-adapter.js';
import { ERROR_CODES, PceError } from '../../src/core/errors.js';

const adapter = () => createFakeAdapter({ now: () => new Date('2026-12-02T00:00:00.000Z') });

test('契约形状：缺少方法时明确报错', () => {
  assert.doesNotThrow(() => assertAdapter(adapter()));
  for (const method of MEMORY_ADAPTER_METHODS) {
    const broken = adapter();
    delete broken[method];
    assert.throws(
      () => assertAdapter(broken),
      (error) => error instanceof PceError && error.code === ERROR_CODES.INVALID_ARGUMENT,
      `缺少 ${method} 时应报 invalid_argument`,
    );
  }
});

test('写入与检索：跨 scope 完全隔离', () => {
  const memory = adapter();
  memory.write({ canonicalText: '我讨厌香菜' }, { scope: 'qq:user:a' });
  memory.write({ canonicalText: '我喜欢猫' }, { scope: 'qq:user:b' });

  assert.equal(memory.search('香菜', { scope: 'qq:user:a' }).candidates.length, 1);
  assert.equal(memory.search('香菜', { scope: 'qq:user:b' }).candidates.length, 0);
  assert.equal(memory.search('喜欢猫', { scope: 'qq:user:b' }).candidates.length, 1);
  assert.equal(memory.search('', { scope: 'qq:user:b' }).candidates.length, 0, '空查询不得把整库倒出来');
});

test('search 是只读的：不得写 lastInjectedAt / strength', () => {
  const memory = adapter();
  const { nodeId } = memory.write({ canonicalText: '我讨厌香菜' }, { scope: 'qq:user:a' });
  const before = memory.details({ scope: 'qq:user:a', nodeId });
  assert.equal(before.lastInjectedAt, null);

  memory.search('香菜', { scope: 'qq:user:a' });
  const after = memory.details({ scope: 'qq:user:a', nodeId });
  assert.equal(after.lastInjectedAt, null, 'search 不能标记注入');
  assert.equal(after.strength, before.strength);
});

test('commitUsage：按 packageId 幂等，只做一次注入标记', () => {
  const memory = adapter();
  const { nodeId } = memory.write({ canonicalText: '我讨厌香菜' }, { scope: 'qq:user:a' });

  const first = memory.commitUsage({ scope: 'qq:user:a', packageId: 'pkg-1', injectedIds: [nodeId], injectedTokens: 42 });
  assert.equal(first.ok, true);
  assert.equal(first.counted, true);
  assert.equal(memory.details({ scope: 'qq:user:a', nodeId }).lastInjectedAt !== null, true);

  const second = memory.commitUsage({ scope: 'qq:user:a', packageId: 'pkg-1', injectedIds: [nodeId], injectedTokens: 42 });
  assert.equal(second.counted, false, '同一 package 重复提交不得重复计数');

  const strength = memory.details({ scope: 'qq:user:a', nodeId }).strength;
  assert.equal(strength, 1, 'strength 封顶 1，不会因重复提交叠加');
});

test('scopeVersion：写/纠正/删除分别让两个版本号前进', () => {
  const memory = adapter();
  const initial = memory.scopeVersion('qq:user:a');
  assert.deepEqual({ source: initial.sourceVersion, deletion: initial.deletionEpoch }, { source: 0, deletion: 0 });

  const { nodeId } = memory.write({ canonicalText: '我讨厌香菜' }, { scope: 'qq:user:a' });
  const afterWrite = memory.scopeVersion('qq:user:a');
  assert.equal(afterWrite.sourceVersion, 1);
  assert.equal(afterWrite.deletionEpoch, 0, '普通写入不动 deletionEpoch');

  memory.correct({ scope: 'qq:user:a', nodeId, text: '我现在不讨厌香菜了' });
  const afterCorrect = memory.scopeVersion('qq:user:a');
  assert.ok(afterCorrect.deletionEpoch > afterWrite.deletionEpoch, '纠正 = 撤回旧值，必须动 deletionEpoch');

  memory.forget({ scope: 'qq:user:a', nodeId });
  assert.ok(memory.scopeVersion('qq:user:a').deletionEpoch > afterCorrect.deletionEpoch);
});

test('history：返回同主题版本链（时间正序，含 superseded）', () => {
  const memory = adapter();
  const { nodeId } = memory.write({ canonicalText: '我打算下周三去成都' }, { scope: 'qq:user:a' });
  const corrected = memory.correct({ scope: 'qq:user:a', nodeId, text: '我不去成都了' });

  const chain = memory.history({ scope: 'qq:user:a', nodeId: corrected.nodeId });
  assert.equal(chain.order, 'asc');
  assert.equal(chain.versions.length, 2);
  assert.equal(chain.versions[0].nodeId, nodeId);
  assert.equal(chain.versions[0].state, 'superseded');
  assert.equal(chain.versions[1].nodeId, corrected.nodeId);
  assert.equal(chain.versions[1].state, 'active');
});

test('history 参数：nodeId 与 topicKey 必须二选一', () => {
  const memory = adapter();
  const { nodeId } = memory.write({ canonicalText: '普通内容' }, { scope: 'qq:user:a' });
  assert.throws(() => memory.history({ scope: 'qq:user:a' }), /二选一/);
  assert.throws(() => memory.history({ scope: 'qq:user:a', nodeId, topicKey: 't' }), /二选一/);
});

test('删除后不再出现在普通检索中；deleted 只留墓碑', () => {
  const memory = adapter();
  const { nodeId } = memory.write({ canonicalText: '我讨厌香菜' }, { scope: 'qq:user:a' });
  memory.forget({ scope: 'qq:user:a', nodeId });
  assert.equal(memory.search('香菜', { scope: 'qq:user:a' }).candidates.length, 0);
  assert.equal(memory.details({ scope: 'qq:user:a', nodeId }).state, 'deleted');
});

test('sourceRefs 支持多值（一条记忆关联多个来源）', () => {
  const memory = adapter();
  const result = memory.write(
    { canonicalText: '我下周三要去成都出差', sourceRefs: ['qq:msg:1', 'qq:session:2'] },
    { scope: 'qq:user:a' },
  );
  assert.deepEqual(result.sourceRefs, ['qq:msg:1', 'qq:session:2']);
  assert.deepEqual(memory.details({ scope: 'qq:user:a', nodeId: result.nodeId }).sourceRefs, [
    'qq:msg:1',
    'qq:session:2',
  ]);
});

test('相同内容重复写入按去重返回同一节点', () => {
  const memory = adapter();
  const first = memory.write({ type: 'preference', canonicalText: '我讨厌香菜' }, { scope: 'qq:user:a' });
  const second = memory.write({ type: 'preference', canonicalText: '我讨厌香菜' }, { scope: 'qq:user:a' });
  assert.equal(first.deduplicated, false);
  assert.equal(second.deduplicated, true);
  assert.equal(first.nodeId, second.nodeId);
});
