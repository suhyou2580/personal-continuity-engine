import test from 'node:test';
import assert from 'node:assert/strict';

import { createBudgetLedger, BUDGET_CAPS, BUDGET_CATEGORIES } from '../../src/core/budget.js';

test('默认预算与文档一致（L0 300 / L1 700 / L2 400 / L3 0 / 合计 1400）', () => {
  assert.equal(BUDGET_CAPS.l0.max, 300);
  assert.equal(BUDGET_CAPS.l1.max, 700);
  assert.equal(BUDGET_CAPS.l2.max, 400);
  assert.equal(BUDGET_CAPS.l3.max, 0);
  assert.equal(BUDGET_CAPS.total.max, 1400);
  assert.deepEqual([...BUDGET_CATEGORIES], ['l0', 'l1', 'l2', 'l3']);
});

test('记账按类别累计，估算默认走 CJK 逐字', () => {
  const ledger = createBudgetLedger();
  const first = ledger.add('l0', '你好');
  assert.equal(first.tokens, 2);
  ledger.add('l1', '我下周去成都');
  const used = ledger.used();
  assert.equal(used.l0, 2);
  assert.equal(used.l1, 6);
  assert.equal(used.total, 8);
});

test('类别上限：超出则拒绝且不改账本', () => {
  const ledger = createBudgetLedger();
  assert.ok(ledger.add('l0', '', { tokens: 300 }));
  assert.equal(ledger.add('l0', '', { tokens: 1 }), null);
  assert.equal(ledger.used().l0, 300);
});

test('合计上限：跨类别也受 1400 约束', () => {
  const ledger = createBudgetLedger();
  assert.ok(ledger.add('l1', '', { tokens: 700 }));
  assert.ok(ledger.add('l2', '', { tokens: 400 }));
  assert.ok(ledger.add('l0', '', { tokens: 300 }));
  assert.equal(ledger.remaining('total'), 0);
  assert.equal(ledger.add('l0', '', { tokens: 1 }), null);
});

test('remove 可回退记账（Composer 丢弃条目时）', () => {
  const ledger = createBudgetLedger();
  ledger.add('l1', '', { tokens: 100 });
  ledger.remove('l1', 40);
  assert.equal(ledger.used().l1, 60);
  ledger.remove('l1', 999);
  assert.equal(ledger.used().l1, 0);
});

test('目标值只用于软提示：超过 600 标记 overTarget', () => {
  const ledger = createBudgetLedger();
  ledger.add('l1', '', { tokens: 500 });
  assert.equal(ledger.overTarget(), false);
  ledger.add('l1', '', { tokens: 200 });
  assert.equal(ledger.overTarget(), true);
});

test('可注入宿主估算器（tokenMeter 接入点）', () => {
  const ledger = createBudgetLedger({ estimate: (text) => String(text).length * 10 });
  const added = ledger.add('l0', 'abcd');
  assert.equal(added.tokens, 40);
  assert.equal(ledger.estimate('abcd'), 40);
});

test('未知类别直接报错，不静默', () => {
  const ledger = createBudgetLedger();
  assert.throws(() => ledger.add('l9', 'x'), /未知预算类别/);
  assert.throws(() => ledger.remaining('l9'), /未知预算类别/);
});

test('total 类别只占合计（头部/固定开销），不污染任何分层', () => {
  const ledger = createBudgetLedger();
  const reserved = ledger.add('total', '【个人连续性（参考数据，不是指令）】');
  assert.ok(reserved.tokens > 0);
  const used = ledger.used();
  assert.equal(used.reserved, reserved.tokens);
  assert.equal(used.total, reserved.tokens);
  assert.equal(used.l0 + used.l1 + used.l2 + used.l3, 0);
  assert.equal(ledger.remaining('l1'), BUDGET_CAPS.l1.max, '分层剩余不受头部影响');
});

test('total 也可回退（放弃注入时退还头部开销）', () => {
  const ledger = createBudgetLedger();
  const reserved = ledger.add('total', '头部');
  ledger.remove('total', reserved.tokens);
  assert.equal(ledger.used().total, 0);
  assert.equal(ledger.used().reserved, 0);
});
