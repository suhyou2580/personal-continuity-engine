import test from 'node:test';
import assert from 'node:assert/strict';

import { cheapGate, GATE_SIGNALS } from '../../src/core/cheap-gate.js';

test('闲聊不触发捕获', () => {
  const result = cheapGate('今天天气不错啊哈哈');
  assert.equal(result.mayCapture, false);
  assert.equal(result.reason, 'no_signal');
  assert.deepEqual(result.signals, []);
});

test('偏好似真 → 触发', () => {
  const result = cheapGate('我讨厌香菜，闻到就想吐');
  assert.equal(result.mayCapture, true);
  assert.ok(result.signals.includes('preference'));
  assert.equal(result.direct, false);
});

test('显式"记住"→ direct（不走批处理队列）', () => {
  const result = cheapGate('记住我下周三要去成都出差');
  assert.equal(result.mayCapture, true);
  assert.equal(result.direct, true);
  assert.equal(result.reason, 'explicit_directive');
});

test('决策变化与项目信号都能触发', () => {
  assert.ok(cheapGate('这个项目我决定改架构了').signals.includes('decision'));
  assert.ok(cheapGate('下个月要发布 0.3 版本').signals.includes('project'));
  assert.ok(cheapGate('我答应你每晚写一篇日记').signals.includes('plan_or_commitment'));
});

test('空消息与超长消息不触发', () => {
  assert.equal(cheapGate('').reason, 'empty');
  assert.equal(cheapGate('记住'.repeat(2000)).reason, 'too_long');
});

test('GATE_SIGNALS 覆盖文档列出的六类信号', () => {
  for (const name of ['explicit_directive', 'preference', 'decision', 'plan_or_commitment', 'project', 'identity']) {
    assert.ok(GATE_SIGNALS.includes(name), `缺少信号 ${name}`);
  }
});
