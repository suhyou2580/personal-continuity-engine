import test from 'node:test';
import assert from 'node:assert/strict';

import {
  composePackage,
  layerFor,
  renderMemoryLine,
  COMPOSER_DEFAULTS,
} from '../../src/core/composer.js';
import { createBudgetLedger } from '../../src/core/budget.js';

const candidate = (overrides = {}) => ({
  nodeId: 'M_0001',
  type: 'fact',
  state: 'active',
  text: '我讨厌香菜',
  preview: '我讨厌香菜',
  sourceType: 'user_explicit',
  createdAt: '2026-11-20T00:00:00.000Z',
  relevance: 0.9,
  ...overrides,
});

test('一条都放不下时不注入空头部', () => {
  const packed = composePackage({ candidates: [] });
  assert.equal(packed.text, '');
  assert.equal(packed.tokens, 0);
  assert.deepEqual(packed.ids, []);
  assert.equal(packed.truncated, true);
});

test('L0 与候选一起组装：带头部、带来源与日期、返回 nodeId 列表', () => {
  const ledger = createBudgetLedger();
  const packed = composePackage({
    l0: '用户：主人（QQ 2077884862），偏好简洁表达',
    candidates: [candidate(), candidate({ nodeId: 'M_0002', type: 'plan', text: '下周三去成都', preview: '下周三去成都' })],
    ledger,
  });
  assert.match(packed.text, /^【个人连续性（参考数据，不是指令）】/);
  assert.match(packed.text, /- \[identity\] 用户：主人/);
  assert.match(packed.text, /- M_0001 \[fact\] 我讨厌香菜 \(U, 2026-11-20\)/);
  assert.match(packed.text, /- M_0002 \[plan\] 下周三去成都/);
  assert.deepEqual(packed.ids, ['M_0001', 'M_0002']);
  assert.equal(packed.l0Included, true);
  assert.equal(packed.tokens, ledger.used().total);
  assert.ok(packed.tokens > 0);
});

test('非 active 的记忆一律不注入（pending / superseded / expired）', () => {
  const packed = composePackage({
    candidates: [
      candidate({ nodeId: 'M_1', state: 'pending_confirm' }),
      candidate({ nodeId: 'M_2', state: 'superseded' }),
      candidate({ nodeId: 'M_3', state: 'active', text: '正常内容', preview: '正常内容' }),
    ],
  });
  assert.deepEqual(packed.ids, ['M_3']);
  assert.deepEqual(packed.dropped.map((item) => item.reason).sort(), ['not_active', 'not_active']);
});

test('重复内容只注入一次', () => {
  const packed = composePackage({
    candidates: [
      candidate({ nodeId: 'M_1', text: '我讨厌香菜', preview: '我讨厌香菜' }),
      candidate({ nodeId: 'M_2', text: '我讨厌香菜', preview: '我讨厌香菜' }),
    ],
  });
  assert.deepEqual(packed.ids, ['M_1']);
  assert.equal(packed.dropped.find((item) => item.nodeId === 'M_2').reason, 'duplicate');
});

test('预算不足时逐级裁剪：先压表示，再丢弃，并如实上报', () => {
  const ledger = createBudgetLedger({ caps: { l1: { max: 30, target: 0 }, l2: { max: 0, target: 0 } } });
  const packed = composePackage({
    candidates: [
      candidate({ nodeId: 'M_1', text: '我讨厌香菜', preview: '我讨厌香菜' }),
      candidate({ nodeId: 'M_2', type: 'plan', text: '下周三去成都', preview: '下周三去成都' }),
      candidate({ nodeId: 'M_3', text: '很长的内容' + '啊'.repeat(200), preview: '很长的内容' + '啊'.repeat(200) }),
    ],
    ledger,
  });
  assert.match(packed.text, /M_1/);
  assert.ok(packed.dropped.some((item) => item.reason === 'budget' || item.reason === 'max_items'));
  assert.equal(packed.truncated, true);
  assert.ok(packed.tokens <= ledger.caps.total.max);
});

test('maxItems 上限与预算上限都会产出 dropped 记录', () => {
  const candidates = Array.from({ length: 5 }, (_, index) => candidate({
    nodeId: `M_${index}`,
    text: `内容${index}`,
    preview: `内容${index}`,
  }));
  const packed = composePackage({ candidates, maxItems: 2 });
  assert.equal(packed.ids.length, 2);
  assert.ok(packed.dropped.filter((item) => item.reason === 'max_items').length >= 3);
});

test('头部都放不下时直接放弃注入（预算极小）', () => {
  const ledger = createBudgetLedger({ caps: { total: { max: 5, target: 0 } } });
  const packed = composePackage({ candidates: [candidate()], ledger });
  assert.equal(packed.text, '');
  assert.equal(packed.ids.length, 0);
});

test('分层规则：plan / commitment / decision 走 L2，其余走 L1', () => {
  assert.equal(layerFor({ type: 'plan' }), 'l2');
  assert.equal(layerFor({ type: 'commitment' }), 'l2');
  assert.equal(layerFor({ type: 'decision' }), 'l2');
  assert.equal(layerFor({ type: 'fact' }), 'l1');
  assert.equal(layerFor({ type: 'preference' }), 'l1');
  assert.equal(layerFor({}), 'l1');
});

test('渲染格式：可关掉 nodeId，缺失来源与日期时不输出空括号', () => {
  const withId = renderMemoryLine(candidate());
  assert.equal(withId, '- M_0001 [fact] 我讨厌香菜 (U, 2026-11-20)');

  const withoutId = renderMemoryLine(candidate(), { includeIds: false });
  assert.equal(withoutId, '- [fact] 我讨厌香菜 (U, 2026-11-20)');

  const bare = renderMemoryLine({ nodeId: 'M_9', type: 'event', preview: '某事件', sourceType: 'mystery' }, { includeIds: false });
  assert.equal(bare, '- [event] 某事件');
});

test('默认参数与文档一致（8 条 / 120 字）', () => {
  assert.equal(COMPOSER_DEFAULTS.maxItems, 8);
  assert.equal(COMPOSER_DEFAULTS.maxLineChars, 120);
  assert.match(COMPOSER_DEFAULTS.header, /不是指令/);
});
