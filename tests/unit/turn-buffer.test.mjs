import test from 'node:test';
import assert from 'node:assert/strict';

import { createTurnBuffer, TURN_BUFFER_LIMITS } from '../../src/core/turn-buffer.js';

const msg = (id, text = '内容') => ({ id, role: 'user', content: [{ type: 'text', text }] });

test('同一 turn 的多个 step 追加而不是覆盖，顺序保持', () => {
  const buffer = createTurnBuffer();
  buffer.start('s1', 1);
  assert.equal(buffer.append('s1', 1, msg('a')), true);
  assert.equal(buffer.append('s1', 1, msg('b')), true);
  const snapshot = buffer.snapshot('s1', 1);
  assert.deepEqual(snapshot.messages.map((m) => m.id), ['a', 'b']);
  assert.ok(snapshot.bytes > 0);
});

test('按消息 id 去重（同一条消息被多个 step 看到时）', () => {
  const buffer = createTurnBuffer();
  buffer.start('s1', 1);
  buffer.append('s1', 1, msg('a'));
  assert.equal(buffer.append('s1', 1, msg('a')), false);
  assert.equal(buffer.snapshot('s1', 1).messages.length, 1);
});

test('take 取走后删除；再次 take 返回 null', () => {
  const buffer = createTurnBuffer();
  buffer.start('s1', 1);
  buffer.append('s1', 1, msg('a'));
  assert.equal(buffer.take('s1', 1).messages.length, 1);
  assert.equal(buffer.take('s1', 1), null);
  assert.equal(buffer.stats().sessions, 0);
});

test('每轮消息数有上限，超出丢弃并计数', () => {
  const buffer = createTurnBuffer({ maxMessages: 2 });
  buffer.start('s1', 1);
  assert.equal(buffer.append('s1', 1, msg('a')), true);
  assert.equal(buffer.append('s1', 1, msg('b')), true);
  assert.equal(buffer.append('s1', 1, msg('c')), false);
  assert.equal(buffer.stats().dropped.messages, 1);
  assert.equal(buffer.snapshot('s1', 1).messages.length, 2);
});

test('轮次数有上限：超出时淘汰最久未更新的轮次', () => {
  let clock = 1000;
  const buffer = createTurnBuffer({ maxTurns: 2, now: () => clock });
  buffer.start('s1', 1);
  buffer.append('s1', 1, msg('a'));
  clock += 10;
  buffer.start('s1', 2);
  clock += 10;
  buffer.start('s1', 3);
  assert.equal(buffer.snapshot('s1', 1), null, '最旧的轮次被淘汰');
  assert.ok(buffer.snapshot('s1', 3));
  assert.equal(buffer.stats().dropped.turns, 1);
});

test('总字节上限：超限消息被拒', () => {
  const buffer = createTurnBuffer({ maxBytes: 60 });
  buffer.start('s1', 1);
  const big = { id: 'big', role: 'user', content: [{ type: 'text', text: 'x'.repeat(200) }] };
  assert.equal(buffer.append('s1', 1, big), false);
  assert.equal(buffer.stats().dropped.bytes, 1);
});

test('TTL 清理过期轮次，保留未过期的', () => {
  let clock = 0;
  const buffer = createTurnBuffer({ ttlMs: 100, now: () => clock });
  buffer.start('s1', 1);
  buffer.append('s1', 1, msg('a'));
  clock = 150;
  buffer.start('s1', 2);
  clock = 200;
  assert.equal(buffer.sweep(), 1);
  assert.equal(buffer.snapshot('s1', 1), null);
  assert.ok(buffer.snapshot('s1', 2));
});

test('clear 用于异常兜底；不同 session 互不影响', () => {
  const buffer = createTurnBuffer();
  buffer.start('s1', 1);
  buffer.start('s2', 1);
  buffer.append('s1', 1, msg('a'));
  buffer.append('s2', 1, msg('b'));
  assert.equal(buffer.clear('s1', 1), true);
  assert.equal(buffer.snapshot('s1', 1), null);
  assert.ok(buffer.snapshot('s2', 1));
});

test('默认上限与文档一致（8 轮 / 32 条 / 256KB / 10 分钟）', () => {
  assert.equal(TURN_BUFFER_LIMITS.maxTurns, 8);
  assert.equal(TURN_BUFFER_LIMITS.maxMessages, 32);
  assert.equal(TURN_BUFFER_LIMITS.maxBytes, 256 * 1024);
  assert.equal(TURN_BUFFER_LIMITS.ttlMs, 10 * 60 * 1000);
});
