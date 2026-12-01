import test from 'node:test';
import assert from 'node:assert/strict';

import { extractEnvelopeSnapshot, inspectUserTurn } from '../../src/core/envelope.js';
import { planCapture } from '../../src/core/capture.js';

function envelope(snapshot, extra = '') {
  return [
    '【当前时间】2026-12-02 00:00',
    '【会话令牌】abc123（调用二代状态工具时请在参数中带上此令牌）',
    extra,
    '【本次消息快照】',
    JSON.stringify(snapshot),
    '以上消息已提供，无需重复查询。',
  ].filter(Boolean).join('\n');
}

const userMessage = (text, id = 'dsm-1') => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
});

test('extractEnvelopeSnapshot：取到可信 messageId / userId / seq', () => {
  const text = envelope({
    messages: [
      { sender: '小明', userId: 10001, text: '我讨厌香菜', messageId: 777, seq: 3 },
      { sender: '小明', userId: 10001, text: '周末去看电影', messageId: '778', seq: 4 },
    ],
    recent: [],
    readThroughSeq: 4,
  });
  const snapshot = extractEnvelopeSnapshot(text);
  assert.equal(snapshot.messages.length, 2);
  assert.deepEqual(snapshot.messageIds, ['777', '778']);
  assert.deepEqual(snapshot.senderIds, ['10001', '10001']);
  assert.equal(snapshot.messages[1].text, '周末去看电影');
  assert.equal(snapshot.messages[0].seq, 3);
});

test('inspectUserTurn：信封查询取真实消息，messageId 优先信桥接快照', () => {
  const text = envelope({ messages: [{ sender: '小明', userId: 10001, text: '我讨厌香菜', messageId: 777 }] });
  const inspected = inspectUserTurn([userMessage(text, 'dsh-msg-1')]);
  assert.equal(inspected.query, '小明：我讨厌香菜');
  assert.equal(inspected.messageId, '777', '桥接 messageId 优先于 DSH 消息 id');
  assert.equal(inspected.envelope.messageIds.length, 1);
  assert.deepEqual(inspected.envelope.senderIds, ['10001']);
  assert.equal(inspected.isEnvelope, true);
});

test('inspectUserTurn：普通消息没有 envelope，messageId 退回 DSH 消息 id', () => {
  const inspected = inspectUserTurn([userMessage('我讨厌香菜', 'dsh-msg-9')]);
  assert.equal(inspected.query, '我讨厌香菜');
  assert.equal(inspected.messageId, 'dsh-msg-9');
  assert.equal(inspected.envelope, null);
});

test('extractEnvelopeSnapshot：坏 JSON / 无快照都安全返回空', () => {
  assert.deepEqual(extractEnvelopeSnapshot('【本次消息快照】{oops'), { messages: [], messageIds: [], senderIds: [] });
  assert.deepEqual(extractEnvelopeSnapshot('普通文本'), { messages: [], messageIds: [], senderIds: [] });
});

test('planCapture：桥接 messageId 变成 sourceRefs（最多 5 条，最新在前之后截断）', () => {
  const messages = [{
    sender: '小明', userId: 1, text: '我讨厌香菜', messageId: 777,
  }, {
    sender: '小明', userId: 1, text: '周末去看电影', messageId: 778,
  }, {
    sender: '小明', userId: 1, text: '我答应你写日记', messageId: 779,
  }, {
    sender: '小明', userId: 1, text: '下周三去成都', messageId: 780,
  }, {
    sender: '小明', userId: 1, text: '记得带伞', messageId: 781,
  }, {
    sender: '小明', userId: 1, text: '我在学吉他', messageId: 782,
  }];
  const plan = planCapture({
    sessionId: 's1',
    turnId: 1,
    messages: [userMessage(envelope({ messages }))],
    query: '我讨厌香菜',
  });
  assert.equal(plan.route, 'queue');
  assert.deepEqual(plan.candidate.sourceRefs, ['qq:msg:778', 'qq:msg:779', 'qq:msg:780', 'qq:msg:781', 'qq:msg:782']);
});

test('planCapture：普通消息没有 sourceRefs（不编造来源）', () => {
  const plan = planCapture({ sessionId: 's1', turnId: 1, messages: [userMessage('我讨厌香菜')], query: '我讨厌香菜' });
  assert.equal(plan.route, 'queue');
  assert.deepEqual(plan.candidate.sourceRefs, []);
});
