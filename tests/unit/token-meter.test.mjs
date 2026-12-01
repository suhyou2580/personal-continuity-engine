import test from 'node:test';
import assert from 'node:assert/strict';

import { createTokenMeterMeasurer } from '../../src/adapters/token-meter.js';
import { estimateTokens } from '../../src/core/text.js';
import { bootstrapCore } from '../../src/host/dsh-plugin.js';
import { createFakeAdapter } from '../../src/core/memory-adapter.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NOW = () => new Date('2026-12-02T00:00:00.000Z');
const userMessage = (text) => ({ id: 'm1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });

test('tokenMeter 计价：用 estimateMessage 的结果，并把文本包成一条用户消息', () => {
  const seen = [];
  const tokenMeter = {
    estimateMessage(message) {
      seen.push(message);
      return 42;
    },
  };
  const measure = createTokenMeterMeasurer({ tokenMeter });
  assert.equal(measure('我讨厌香菜'), 42);
  assert.equal(seen[0].role, 'user');
  assert.equal(seen[0].content[0].text, '我讨厌香菜');
});

test('tokenMeter 异常/非法值 → 回退字符估算（预算器不能挂）', () => {
  const throwing = createTokenMeterMeasurer({
    tokenMeter: {
      estimateMessage() {
        throw new Error('meter down');
      },
    },
  });
  assert.equal(throwing('我讨厌香菜'), estimateTokens('我讨厌香菜'));

  const nan = createTokenMeterMeasurer({ tokenMeter: { estimateMessage: () => Number.NaN } });
  assert.equal(nan('我讨厌香菜'), estimateTokens('我讨厌香菜'));

  assert.throws(() => createTokenMeterMeasurer({ tokenMeter: {} }), /estimateMessage/);
});

test('bootstrapCore：ctx 有 tokenMeter 时预算按宿主计价器走', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'preference', canonicalText: '我讨厌香菜', sourceType: 'user_explicit' }, { scope: 'qq:owner' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pce-meter-'));
  try {
    const ctx = {
      get: (key) => (key === 'tokenMeter' ? { estimateMessage: () => 100 } : undefined),
    };
    const core = await bootstrapCore(ctx, {
      adapter, presets: ['qq-chat-v2'], scope: 'qq:owner', configDir: dir,
    });
    const result = await core.onPreStep({
      sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [userMessage('我讨厌香菜')],
    });
    // 头部 + 一条记忆 ≈ 2 次测量 ≈ 200 token（远高于字符估算的个位数）
    assert.equal(result.action, 'inject');
    assert.ok(result.tokens >= 200, `宿主计价器未生效：tokens=${result.tokens}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapCore：没有 tokenMeter 时退回字符估算（行为不变）', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'preference', canonicalText: '我讨厌香菜', sourceType: 'user_explicit' }, { scope: 'qq:owner' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pce-meter2-'));
  try {
    const core = await bootstrapCore({ get: () => undefined }, {
      adapter, presets: ['qq-chat-v2'], scope: 'qq:owner', configDir: dir,
    });
    const result = await core.onPreStep({
      sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [userMessage('我讨厌香菜')],
    });
    assert.equal(result.action, 'inject');
    assert.ok(result.tokens > 0 && result.tokens < 200, `应走字符估算：tokens=${result.tokens}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
