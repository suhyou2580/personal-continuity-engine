import test from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAdapter } from '../../src/core/memory-adapter.js';
import { extractUserQuery } from '../../src/core/envelope.js';
import { retrieveCandidates } from '../../src/core/retriever.js';
import { composePackage } from '../../src/core/composer.js';
import { createBudgetLedger } from '../../src/core/budget.js';

const SCOPE = 'qq:user:read-path';

/** 真实形态的 QQ 信封（角色卡 + 本次消息快照）。 */
function qqEnvelope(text) {
  return [
    '【当前时间】2026/12/2 09:00:00（Asia/Shanghai）',
    '【当前角色】小鲸鱼（完整角色卡请调用 qq_get_prompt 查看）',
    '【会话令牌】abcdef0123456789',
    '',
    '【本次消息快照】',
    JSON.stringify({ messages: [{ sender: '溯', text, isOwner: true }], recent: [], readThroughSeq: 42 }),
  ].join('\n');
}

const userMessage = (text) => ({ id: 'u1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });

function seededMemory() {
  const memory = createFakeAdapter({ now: () => new Date('2026-12-02T00:00:00.000Z') });
  memory.write(
    { type: 'preference', canonicalText: '我讨厌香菜', sourceType: 'user_explicit', sourceRefs: ['qq:msg:11'] },
    { scope: SCOPE },
  );
  memory.write(
    { type: 'fact', canonicalText: '我喜欢猫，养了一只叫豆豆的猫', sourceType: 'user_explicit' },
    { scope: SCOPE },
  );
  memory.write(
    { type: 'plan', canonicalText: '我打算下周三去成都出差', sourceType: 'user_inferred' },
    { scope: SCOPE },
  );
  return memory;
}

test('读路径闭环：信封 → 检索 → 组装 → commitUsage（零 LLM、纯本地）', async () => {
  const memory = seededMemory();

  // 1) 信封里只有"香菜"相关的那句，不能把整段角色卡当 query
  const query = extractUserQuery([userMessage(qqEnvelope('今晚想吃香菜牛肉面'))]);
  assert.equal(query, '溯：今晚想吃香菜牛肉面');

  // 2) 检索
  const retrieved = await retrieveCandidates(memory, { scope: SCOPE, query });
  assert.equal(retrieved.degraded, false);
  assert.ok(retrieved.candidates.length >= 1);
  assert.ok(retrieved.candidates.every((candidate) => candidate.state === 'active'));

  // 3) 组装（每轮一本新账）
  const ledger = createBudgetLedger();
  const packed = composePackage({ candidates: retrieved.candidates, ledger });
  assert.match(packed.text, /不是指令/);
  assert.match(packed.text, /香菜/);
  assert.ok(!packed.text.includes('【当前时间】'), '注入内容里不得出现信封样板文');
  assert.ok(packed.tokens <= ledger.caps.total.max);

  // 4) 提交使用（按 packageId 幂等）
  const first = memory.commitUsage({
    scope: SCOPE,
    packageId: 'pkg-read-path-1',
    injectedIds: packed.ids,
    injectedTokens: packed.tokens,
  });
  assert.equal(first.counted, true);
  const second = memory.commitUsage({
    scope: SCOPE,
    packageId: 'pkg-read-path-1',
    injectedIds: packed.ids,
    injectedTokens: packed.tokens,
  });
  assert.equal(second.counted, false);

  // 5) 生命周期标记只发生在 commit，不发生在 search
  const injected = memory.details({ scope: SCOPE, nodeId: packed.ids[0] });
  assert.notEqual(injected.lastInjectedAt, null);
});

test('读路径闭环：后端故障时整条链路降级为"本轮不注入"，不抛异常', async () => {
  const broken = {
    async search() {
      throw new Error('db locked');
    },
  };
  const retrieved = await retrieveCandidates(broken, { scope: SCOPE, query: '香菜' });
  const packed = composePackage({ candidates: retrieved.candidates });
  assert.equal(retrieved.degraded, true);
  assert.equal(packed.text, '');
});

test('读路径闭环：跨 scope 不串味（同 query 在另一个用户下什么都拿不到）', async () => {
  const memory = seededMemory();
  const other = await retrieveCandidates(memory, { scope: 'qq:user:other', query: '香菜' });
  assert.deepEqual(other.candidates, []);
  const packed = composePackage({ candidates: other.candidates });
  assert.equal(packed.text, '');
});
