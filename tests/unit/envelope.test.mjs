import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractUserQuery,
  inspectUserTurn,
  extractEnvelopeMessages,
  isEnvelopeText,
  isRuntimeContext,
  MAX_QUERY_CHARS,
} from '../../src/core/envelope.js';

const textMessage = (text, sourceKind = 'user') => ({
  id: `m-${text.length}`,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: sourceKind },
});

/** 与线上形态一致的 QQ 桥接信封（角色卡 + 策略 + 本次消息快照）。 */
function qqEnvelope({ messages = [], recent = [] } = {}) {
  return [
    '【当前时间】2026/11/9 22:35:46（Asia/Shanghai）',
    '',
    '【当前角色】小鲸鱼（完整角色卡请调用 qq_get_prompt 查看）',
    '【会话令牌】58191f0164ea63828fd664062c689780',
    '【表情包策略】合适时机就发一张，别刷屏。',
    '',
    '【本次消息快照】',
    JSON.stringify({ messages, recent, unreadCount: messages.length, readThroughSeq: 489, partial: false }),
    '以上消息已提供，无需重复查询。',
  ].join('\n');
}

test('extractUserQuery 取最后一条真正的用户消息，跳过注入内容与非文本块', () => {
  const messages = [
    textMessage('这是注入的记忆片段', 'anchor-memory'),
    textMessage('我下周去成都的事你还记得吗'),
  ];
  assert.equal(extractUserQuery(messages), '我下周去成都的事你还记得吗');
  assert.equal(extractUserQuery([]), '');
  assert.equal(extractUserQuery(null), '');
  assert.equal(extractUserQuery([{ id: 'x', role: 'user', content: [{ type: 'image' }] }]), '');
  assert.equal(extractUserQuery([{ id: 'x', role: 'assistant', content: [{ type: 'text', text: 'hi' }] }]), '');
});

test('extractUserQuery 跳过 DSH 运行时上下文块', () => {
  const runtime = 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n'
    + 'Current DSH file policy: workspace-write.';
  assert.equal(isRuntimeContext(runtime), true);
  assert.equal(extractUserQuery([textMessage('我讨厌香菜'), textMessage(runtime)]), '我讨厌香菜');

  const inspected = inspectUserTurn([textMessage('我讨厌香菜'), textMessage(runtime)]);
  assert.equal(inspected.query, '我讨厌香菜');
  assert.equal(inspected.skippedRuntimeContext, 1);
  assert.deepEqual(inspected.skipped, ['runtime_context']);

  assert.equal(extractUserQuery([textMessage(runtime)]), '', '只有运行时上下文时不得拿它当 query');
});

test('extractUserQuery 从 QQ 信封里抽真实消息，而不是拿样板文当 query', () => {
  const envelope = qqEnvelope({
    messages: [{ sender: '溯', text: '下周去成都的票买好了吗', isOwner: true }],
    recent: [{ sender: '溯', text: '更早的旧消息', isOwner: true }],
  });
  assert.equal(isEnvelopeText(envelope), true);

  const query = extractUserQuery([textMessage('更早的历史'), textMessage(envelope)]);
  assert.match(query, /下周去成都的票买好了吗/);
  assert.ok(!query.includes('【当前时间】'), '不能把信封样板文当 query');
  assert.ok(!query.includes('小鲸鱼'), '不能把角色卡当 query');
  assert.ok(query.length < 200);

  const inspected = inspectUserTurn([textMessage(envelope)]);
  assert.equal(inspected.isEnvelope, true);
  assert.equal(inspected.messageId, `m-${envelope.length}`);
});

test('信封快照为空时继续往更早的消息找；都没有则返回空', () => {
  const envelope = qqEnvelope({ messages: [], recent: [] });
  assert.equal(extractUserQuery([textMessage('我讨厌香菜'), textMessage(envelope)]), '我讨厌香菜');
  assert.equal(extractUserQuery([textMessage(envelope)]), '');
});

test('快照 JSON 损坏时按 "text":"…" 兜底抽取', () => {
  const broken = [
    '【当前时间】2026/11/9 22:35:46',
    '【本次消息快照】',
    '{"messages":[{"sender":"溯","text":"第一句"},{"sender":"溯","text":"第二句"}],}',
  ].join('\n');
  const extracted = extractEnvelopeMessages(broken);
  assert.match(extracted, /第二句/);
});

test('超长消息被截断到上限，避免撑爆检索候选', () => {
  const long = '成都'.repeat(1000);
  const query = extractUserQuery([textMessage(long)]);
  assert.equal(query.length, MAX_QUERY_CHARS);
});

test('inspectUserTurn 忽略短消息与空消息，并记录跳过原因', () => {
  const inspected = inspectUserTurn([
    textMessage('嗯'),
    { id: 'e', role: 'user', content: [{ type: 'text', text: '   ' }] },
  ]);
  assert.equal(inspected.query, '');
  assert.ok(inspected.skipped.includes('too_short'));
  assert.ok(inspected.skipped.includes('empty'));
});
