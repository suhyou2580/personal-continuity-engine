import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createEngineAdapter, loadEngineService } from '../../src/adapters/memory-engine.js';
import { bootstrapCore } from '../../src/host/dsh-plugin.js';
import { createPceCore } from '../../src/core/pipeline.js';
import { createCaptureQueue, createMemoryQueueStore } from '../../src/core/capture.js';

const NOW = () => new Date('2026-12-02T00:00:00.000Z');
const SCOPE = 'qq:user:e2e';
const userMessage = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });

/** 找到本地 anchor-memory：环境变量优先，其次工作区常见位置。 */
function findEngineDir() {
  const candidates = [
    process.env.PCE_ENGINE_DIR,
    'D:/QQ(BOT)/plug-in/anchor-memory',
    path.resolve(import.meta.dirname, '../../../../plug-in/anchor-memory'),
    path.resolve(import.meta.dirname, '../../../../GitHub/qq-anchor-memory'),
  ].filter(Boolean);
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'src', 'service.js'))) ?? null;
}

const engineDir = findEngineDir();
const skip = engineDir ? false : '未找到本地 anchor-memory 仓库（设置 PCE_ENGINE_DIR 后可跑）';

test('真引擎端到端：写入 → PCE pre-step 注入 → commitUsage → turn/end 捕获', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pce-e2e-'));
  const databasePath = path.join(dir, 'memory.db');
  const service = await loadEngineService({ engineDir, databasePath, defaultScope: SCOPE });
  try {
    // 1) 引擎里先有一条记忆（模拟历史）
    const seeded = service.writeStructured({
      memoryType: 'preference',
      canonicalText: '我讨厌香菜',
      sourceType: 'user_explicit',
      sourceRefs: ['qq:msg:1'],
    }, { scope: SCOPE });
    assert.equal(seeded.ok, true);

    // 2) 用真引擎适配器组 PCE
    const adapter = createEngineAdapter({ service });
    const queue = createCaptureQueue({ store: createMemoryQueueStore(), now: NOW });
    const core = createPceCore({
      adapter,
      queue,
      now: NOW,
      config: { scope: SCOPE, presets: ['qq-chat-v2'], maxCandidates: 10 },
    });

    // 3) pre-step：命中并注入
    const injected = await core.onPreStep({
      sessionId: 's1',
      turnId: 1,
      preset: 'qq-chat-v2',
      messages: [userMessage('m1', '我讨厌香菜')],
    });
    assert.equal(injected.action, 'inject');
    assert.match(injected.text, /不是指令/);
    assert.match(injected.text, /香菜/);
    assert.ok(injected.ids.includes(seeded.node_id));

    // 4) commit：真引擎的 last_recalled_at 被写、版本号不动（注入不是内容变化）
    const versionBefore = await adapter.scopeVersion(SCOPE);
    const committed = await core.commit(injected);
    assert.equal(committed.ok, true);
    assert.equal(committed.counted, true);
    const detail = service.detail(seeded.node_id, { scope: SCOPE }).memory;
    assert.notEqual(detail.last_recalled_at, null);
    const versionAfter = await adapter.scopeVersion(SCOPE);
    assert.equal(versionAfter.deletionEpoch, versionBefore.deletionEpoch, '注入不是内容变化，不应动 deletionEpoch');

    // 5) 再 commit 同 package：幂等
    const again = await core.commit(injected);
    assert.equal(again.counted, false);

    // 6) turn/end：捕获入队并可 drain
    const end = await core.onTurnEnd({ sessionId: 's1', turnId: 1 });
    assert.equal(end.enqueued, true);
    const drained = await core.drainCaptures(5);
    assert.equal(drained.length, 1);
    assert.equal(drained[0].captureId, 'c:s1:1');
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('真引擎：跨 scope 不串味 + 纠正走 history 版本链', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pce-e2e2-'));
  const databasePath = path.join(dir, 'memory.db');
  const service = await loadEngineService({ engineDir, databasePath, defaultScope: 'qq:user:a' });
  try {
    const adapter = createEngineAdapter({ service });
    const written = await adapter.write({ type: 'preference', text: '我讨厌香菜' }, { scope: 'qq:user:a' });
    const other = await adapter.search('香菜', { scope: 'qq:user:b' });
    assert.equal(other.candidates.length, 0, '另一个 scope 不得看到');

    const corrected = await adapter.correct({ scope: 'qq:user:a', nodeId: written.nodeId, text: '我现在不讨厌香菜了' });
    const chain = await adapter.history({ scope: 'qq:user:a', nodeId: corrected.nodeId });
    assert.equal(chain.versions.length, 2);
    assert.equal(chain.versions[0].state, 'superseded');
    assert.equal(chain.versions[1].state, 'active');

    const version = await adapter.scopeVersion('qq:user:a');
    assert.ok(version.deletionEpoch >= 1, '纠正必须让 deletionEpoch 前进');
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('真引擎闭环：turn/end 候选 → 抽取 → 写入引擎 → 下轮可召回', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pce-loop-'));
  const databasePath = path.join(dir, 'memory.db');
  const service = await loadEngineService({ engineDir, databasePath, defaultScope: SCOPE });
  try {
    const adapter = createEngineAdapter({ service });
    const queue = createCaptureQueue({ store: createMemoryQueueStore(), now: NOW });
    const core = createPceCore({
      adapter,
      queue,
      now: NOW,
      config: { presets: ['qq-chat-v2'], scope: 'qq:owner', scopeStrategy: 'sender' },
    });
    const { createExtractionScheduler } = await import('../../src/core/extraction.js');
    const scheduler = createExtractionScheduler({ adapter, queue, now: NOW });

    const envelope = [
      '【本次消息快照】',
      JSON.stringify({ messages: [{ sender: '小明', userId: 20001, text: '我讨厌香菜', messageId: 'm1' }] }),
    ].join('\n');
    await core.onPreStep({
      sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [userMessage('m1', envelope)],
    });
    const end = await core.onTurnEnd({ sessionId: 's1', turnId: 1 });
    assert.equal(end.enqueued, true);

    const drained = await scheduler.drainOnce();
    assert.equal(drained.written, 1);

    // 下轮同一用户应能召回刚写进去的记忆
    const next = await core.onPreStep({
      sessionId: 's1', turnId: 2, preset: 'qq-chat-v2',
      messages: [userMessage('m2', [
        '【本次消息快照】',
        JSON.stringify({ messages: [{ sender: '小明', userId: 20001, text: '香菜真的很难吃', messageId: 'm2' }] }),
      ].join('\n'))],
    });
    assert.equal(next.action, 'inject');
    assert.equal(next.scope, 'qq:user:20001');
    assert.ok(next.text.includes('香菜'));
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('真引擎 + sender scope：两个用户互不可见', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pce-scope-'));
  const databasePath = path.join(dir, 'memory.db');
  const service = await loadEngineService({ engineDir, databasePath, defaultScope: 'qq:owner' });
  try {
    service.writeStructured({
      memoryType: 'preference',
      canonicalText: '我讨厌香菜',
      sourceType: 'user_explicit',
    }, { scope: 'qq:user:10001' });

    const adapter = createEngineAdapter({ service });
    const queue = createCaptureQueue({ store: createMemoryQueueStore(), now: NOW });
    const core = createPceCore({
      adapter,
      queue,
      now: NOW,
      config: { presets: ['qq-chat-v2'], scope: 'qq:owner', scopeStrategy: 'sender' },
    });
    const envelope = (userId) => [
      '【当前时间】2026-12-02 00:00',
      '【本次消息快照】',
      JSON.stringify({ messages: [{ sender: '某人', userId, text: '我讨厌香菜', messageId: 'm1' }] }),
    ].join('\n');

    const mine = await core.onPreStep({
      sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [userMessage('m1', envelope(10001))],
    });
    assert.equal(mine.action, 'inject');
    assert.equal(mine.scope, 'qq:user:10001');

    const other = await core.onPreStep({
      sessionId: 's2', turnId: 1, preset: 'qq-chat-v2', messages: [userMessage('m2', envelope(10002))],
    });
    assert.equal(other.action, 'skip');
    assert.equal(other.reason, 'no_content');
    assert.equal(other.scope, 'qq:user:10002');
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('内置 engine 模式：bootstrapCore 自动接引擎 + 自动装 identity', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pce-auto-'));
  const databasePath = path.join(dir, 'memory.db');
  const seed = await loadEngineService({ engineDir, databasePath, defaultScope: SCOPE });
  seed.writeStructured({
    memoryType: 'fact',
    canonicalText: '我叫小鲸鱼',
    sourceType: 'user_explicit',
  }, { scope: SCOPE });
  seed.close();

  let core = null;
  try {
    core = await bootstrapCore({}, {
      engineDir,
      databasePath,
      scope: SCOPE,
      presets: ['qq-chat-v2'],
      configDir: dir,
    });
    assert.ok(core?.identity, 'engine 模式下应自动装配 identity');
    const result = await core.onPreStep({
      sessionId: 's1',
      turnId: 1,
      preset: 'qq-chat-v2',
      messages: [userMessage('m1', '小鲸鱼是谁')],
    });
    assert.equal(result.action, 'inject');
    assert.match(result.text, /\[identity\]/);
    assert.match(result.text, /小鲸鱼/);
  } finally {
    core?.adapter?.service?.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
