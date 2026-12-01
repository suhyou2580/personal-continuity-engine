import test from 'node:test';
import assert from 'node:assert/strict';

import { createProjectTracker } from '../../src/core/project-tracker.js';
import { createFakeAdapter } from '../../src/core/memory-adapter.js';
import { ERROR_CODES } from '../../src/core/errors.js';

const NOW = () => new Date('2026-12-02T00:00:00.000Z');
const SCOPE = 'qq:user:proj';
const TOPIC = 'T_chengdu';

function seeded() {
  const adapter = createFakeAdapter({ now: NOW });
  const first = adapter.write(
    { type: 'plan', canonicalText: '我打算下周三去成都出差', topicKey: TOPIC },
    { scope: SCOPE },
  );
  const second = adapter.correct({ scope: SCOPE, nodeId: first.nodeId, text: '我不去成都了' });
  adapter.write({ type: 'fact', canonicalText: '我讨厌香菜' }, { scope: SCOPE });
  return { adapter, first: first.nodeId, current: second.nodeId };
}

test('timeline：当前值 + 历史版本 + 被替代的决定', async () => {
  const { adapter, first, current } = seeded();
  const tracker = createProjectTracker({ adapter });
  const view = await tracker.timeline({ scope: SCOPE, topicKey: TOPIC });

  assert.equal(view.empty, false);
  assert.equal(view.topicKey, TOPIC);
  assert.equal(view.totalVersions, 2);
  assert.equal(view.current.nodeId, current);
  assert.match(view.current.text, /不去成都/);
  assert.equal(view.current.state, 'active');

  assert.equal(view.versions.length, 2);
  assert.equal(view.versions[0].nodeId, first);
  assert.equal(view.versions[0].state, 'superseded');
  assert.equal(view.versions[0].isCurrent, false);
  assert.equal(view.versions[1].isCurrent, true);

  assert.equal(view.decisions.length, 1, '被替代的版本要作为"做过的决定"留下');
  assert.equal(view.decisions[0].nodeId, first);
  assert.equal(view.decisions[0].state, 'superseded');
});

test('timeline：主题没有记忆时返回 empty，不报错', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  const tracker = createProjectTracker({ adapter });
  const view = await tracker.timeline({ scope: SCOPE, topicKey: 'T_none' });
  assert.equal(view.empty, true);
  assert.equal(view.current, null);
  assert.deepEqual(view.versions, []);
});

test('timeline：缺 topicKey 直接报 invalid_argument', async () => {
  const tracker = createProjectTracker({ adapter: createFakeAdapter({ now: NOW }) });
  await assert.rejects(() => tracker.timeline({ scope: SCOPE }), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
});

test('timelineForNode：从一条记忆反查它所在主题的脉络', async () => {
  const { adapter, current } = seeded();
  const tracker = createProjectTracker({ adapter });
  const view = await tracker.timelineForNode({ scope: SCOPE, nodeId: current });
  assert.equal(view.topicKey, TOPIC);
  assert.equal(view.totalVersions, 2);
});

test('timelineForNode：没有 topicKey 的记忆退化为单版本视图', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  const only = adapter.write({ type: 'fact', canonicalText: '我讨厌香菜' }, { scope: SCOPE });
  const tracker = createProjectTracker({ adapter });
  const view = await tracker.timelineForNode({ scope: SCOPE, nodeId: only.nodeId });
  assert.equal(view.topicKey, null);
  assert.equal(view.totalVersions, 1);
  assert.equal(view.versions[0].nodeId, only.nodeId);
});

test('timelineForNode：不存在的节点报 NOT_FOUND', async () => {
  const tracker = createProjectTracker({ adapter: createFakeAdapter({ now: NOW }) });
  await assert.rejects(
    () => tracker.timelineForNode({ scope: SCOPE, nodeId: 'M_missing' }),
    (error) => error.code === ERROR_CODES.NOT_FOUND,
  );
});

test('afterQuery：按查询找到相关主题并给出去重后的脉络', async () => {
  const { adapter } = seeded();
  const tracker = createProjectTracker({ adapter });
  const found = await tracker.afterQuery({ scope: SCOPE, query: '成都怎么样了', limit: 10 });
  assert.equal(found.length, 1);
  assert.equal(found[0].topicKey, TOPIC);
  assert.equal(found[0].timeline.current.state, 'active');
});

test('afterQuery：maxTopics 限制返回数量', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  for (const index of [1, 2, 3]) {
    adapter.write({ type: 'plan', canonicalText: `成都计划${index}`, topicKey: `T_${index}` }, { scope: SCOPE });
  }
  const tracker = createProjectTracker({ adapter });
  const found = await tracker.afterQuery({ scope: SCOPE, query: '成都', limit: 10, maxTopics: 2 });
  assert.equal(found.length, 2);
});

test('跨 scope 隔离：别的 scope 看不到本 scope 的脉络', async () => {
  const { adapter } = seeded();
  const tracker = createProjectTracker({ adapter });
  const view = await tracker.timeline({ scope: 'qq:user:other', topicKey: TOPIC });
  assert.equal(view.empty, true);
});
