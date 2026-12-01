import test from 'node:test';
import assert from 'node:assert/strict';

import { createOpenAiCompatibleSynthesizer } from '../../src/adapters/openai-synthesizer.js';

const facts = [
  { nodeId: 'M_0001', type: 'fact', text: '我叫小鲸鱼' },
  { nodeId: 'M_0002', type: 'preference', text: '我讨厌香菜' },
];

function fakeFetch({ status = 200, body = {}, capture } = {}) {
  return async (url, init) => {
    if (capture) capture.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  };
}

test('OpenAI 兼容合成：请求体/鉴权正确，返回摘要与真实 id', async () => {
  const calls = [];
  const synthesizer = createOpenAiCompatibleSynthesizer({
    baseUrl: 'https://api.example.com/v1/',
    apiKey: 'sk-test',
    model: 'deepseek-chat',
    fetchImpl: fakeFetch({
      body: { choices: [{ message: { content: '小鲸鱼，讨厌香菜。' } }] },
      capture: calls,
    }),
  });
  const result = await synthesizer({ scope: 's', facts });
  assert.equal(result.summary, '小鲸鱼，讨厌香菜。');
  assert.deepEqual(result.referencedIds, ['M_0001', 'M_0002']);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.example.com/v1/chat/completions');
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, 'deepseek-chat');
  assert.equal(body.stream, false);
  assert.match(body.messages[1].content, /\[fact\]/);
});

test('OpenAI 兼容合成：HTTP 失败抛错且不泄漏 key', async () => {
  const synthesizer = createOpenAiCompatibleSynthesizer({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-secret',
    model: 'm',
    fetchImpl: fakeFetch({ status: 429, body: 'rate limited' }),
  });
  await assert.rejects(
    () => synthesizer({ scope: 's', facts }),
    (error) => {
      assert.match(error.message, /429/);
      assert.ok(!error.message.includes('sk-secret'), '错误信息里不得出现 api key');
      return true;
    },
  );
});

test('OpenAI 兼容合成：空响应体抛错（identity 会降级为不注入）', async () => {
  const synthesizer = createOpenAiCompatibleSynthesizer({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'k',
    model: 'm',
    fetchImpl: fakeFetch({ body: { choices: [{ message: { content: '   ' } }] } }),
  });
  await assert.rejects(() => synthesizer({ scope: 's', facts }), /为空/);
});

test('OpenAI 兼容合成：没有事实时不发请求', async () => {
  const calls = [];
  const synthesizer = createOpenAiCompatibleSynthesizer({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'k',
    model: 'm',
    fetchImpl: fakeFetch({ capture: calls }),
  });
  const result = await synthesizer({ scope: 's', facts: [] });
  assert.equal(result.summary, '');
  assert.equal(calls.length, 0);
});

test('OpenAI 兼容合成：清掉代码围栏与超长截断', async () => {
  const synthesizer = createOpenAiCompatibleSynthesizer({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'k',
    model: 'm',
    maxChars: 10,
    fetchImpl: fakeFetch({ body: { choices: [{ message: { content: '```\n' + '摘要'.repeat(30) + '\n```' } }] } }),
  });
  const result = await synthesizer({ scope: 's', facts });
  assert.equal(result.summary.length, 10);
  assert.ok(!result.summary.includes('```'));
});

test('构造校验：缺 baseUrl/apiKey/model 或没有 fetch 都早失败', () => {
  assert.throws(() => createOpenAiCompatibleSynthesizer({ apiKey: 'k', model: 'm' }));
  assert.throws(() => createOpenAiCompatibleSynthesizer({ baseUrl: 'u', model: 'm' }));
  assert.throws(() => createOpenAiCompatibleSynthesizer({ baseUrl: 'u', apiKey: 'k' }));
  const saved = globalThis.fetch;
  try {
    delete globalThis.fetch;
    assert.throws(() => createOpenAiCompatibleSynthesizer({ baseUrl: 'u', apiKey: 'k', model: 'm' }));
  } finally {
    globalThis.fetch = saved;
  }
});
