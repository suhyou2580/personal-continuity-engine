/**
 * PCE 级评测（DECISIONS.md §7.1 第二层）：真引擎 + 42 条用例 → 指标。
 *
 * 用法：
 *   node scripts/eval-pce.mjs                       # 默认合成器（确定性，不调模型）
 *   PCE_ENGINE_DIR=D:/.../anchor-memory node scripts/eval-pce.mjs
 *
 * 产物：docs/eval.md（人读）+ docs/eval.json（机器读）。**不提交临时库**。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createFakeAdapter } from '../src/core/memory-adapter.js';
import { createIdentity, createMemoryStore, defaultSynthesizer } from '../src/core/identity.js';
import { createPceCore } from '../src/core/pipeline.js';
import { createCaptureQueue, createMemoryQueueStore } from '../src/core/capture.js';
import { createLlmSynthesizer } from '../src/adapters/llm-synthesizer.js';
import { createOpenAiCompatibleSynthesizer } from '../src/adapters/openai-synthesizer.js';
import { computeMetrics, renderMarkdown } from './eval-lib.mjs';
import { CONTINUITY_CASES } from '../tests/fixtures/continuity-cases.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCOPE = 'qq:user:eval';
const NOW = () => new Date('2026-12-02T00:00:00.000Z');
const userMessage = (text) => ({ id: 'eval-message', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });

function findEngineDir() {
  const candidates = [
    process.env.PCE_ENGINE_DIR,
    'D:/QQ(BOT)/plug-in/anchor-memory',
    path.resolve(ROOT, '../plug-in/anchor-memory'),
    path.resolve(ROOT, '../qq-anchor-memory'),
  ].filter(Boolean);
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'src', 'service.js'))) ?? null;
}

/** 评测用的 L0 合成器：deterministic（默认）/ fake（占位，验证管线）/ live（真模型）。 */
function buildSynthesizer(mode) {
  if (mode === 'deterministic') {
    return { synthesizer: defaultSynthesizer, label: 'deterministic' };
  }
  if (mode === 'fake') {
    const fakeLlm = {
      stream() {
        return (async function* gen() {
          yield { type: 'text-delta', index: 0, text: '（评测占位）小鲸鱼，讨厌香菜，住在电脑里。' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      },
    };
    return {
      synthesizer: createLlmSynthesizer({ llm: fakeLlm, provider: 'fake', model: 'fake' }),
      label: 'fake-llm',
    };
  }
  if (mode === 'live') {
    const baseUrl = process.env.PCE_LLM_BASE_URL;
    const apiKey = process.env.PCE_LLM_API_KEY;
    const model = process.env.PCE_LLM_MODEL;
    if (!baseUrl || !apiKey || !model) {
      throw new Error('live 模式需要 PCE_LLM_BASE_URL / PCE_LLM_API_KEY / PCE_LLM_MODEL');
    }
    return {
      synthesizer: createOpenAiCompatibleSynthesizer({ baseUrl, apiKey, model, maxChars: 600 }),
      label: `live:${model}`,
    };
  }
  throw new Error(`未知 PCE_EVAL_LLM=${mode}（可选 deterministic / fake / live）`);
}

async function loadEngine(engineDir) {
  const module = await import(pathToFileURL(path.join(engineDir, 'src', 'service.js')).href);
  return module.createMemoryService;
}

/** 用真引擎跑一条用例，返回评测需要的观察值。 */
async function runCaseWithEngine(testCase, createMemoryService, engineDir, synthesizer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pce-eval-'));
  const databasePath = path.join(dir, 'memory.db');
  const service = createMemoryService({
    config: {
      databasePath,
      defaultScope: SCOPE,
      // 评测语料里有一条健康类事实（过敏），引擎默认不长期保存敏感内容；
      // 评测用临时库、跑完即删，这里显式 opt-in。生产环境应保持默认（不存）。
      privacy: { storeSensitiveByDefault: true },
    },
  });
  try {
    const refs = new Map();
    const seed = (spec) => {
      const result = service.writeStructured({
        memoryType: spec.type,
        canonicalText: spec.text,
        sourceType: spec.source ?? 'user_explicit',
        validUntil: spec.validUntil ?? null,
      }, { scope: SCOPE });
      if (!result?.ok) throw new Error(`写入失败（${testCase.id}）：${JSON.stringify(result)}`);
      refs.set(spec.ref, result.node_id);
    };
    for (const spec of testCase.memories ?? []) seed(spec);
    for (const op of testCase.ops ?? []) {
      if (op.op === 'write') seed(op.memory);
      else if (op.op === 'correct') {
        const result = service.correct({ nodeId: refs.get(op.ref), text: op.text }, { scope: SCOPE });
        if (!result?.ok) throw new Error(`纠正失败（${testCase.id}）：${JSON.stringify(result)}`);
        refs.set(op.ref, result.newNodeId);
      } else if (op.op === 'forget') {
        const result = service.forget({ nodeId: refs.get(op.ref) }, { scope: SCOPE });
        if (!result?.ok) throw new Error(`删除失败（${testCase.id}）：${JSON.stringify(result)}`);
        refs.delete(op.ref);
      }
    }

    const { createEngineAdapter } = await import('../src/adapters/memory-engine.js');
    const adapter = createEngineAdapter({ service });
    const identity = createIdentity({ adapter, store: createMemoryStore(), now: NOW, synthesizer });
    const core = createPceCore({
      adapter,
      queue: createCaptureQueue({ store: createMemoryQueueStore(), now: NOW }),
      now: NOW,
      config: { scope: SCOPE, presets: ['qq-chat-v2'] },
      l0Provider: async ({ scope }) => {
        const decision = await identity.decide(scope);
        return decision.action === 'inject' ? { text: decision.l0.text } : null;
      },
    });
    const result = await core.onPreStep({
      sessionId: 'eval-session', turnId: 1, preset: 'qq-chat-v2', messages: [userMessage(testCase.message)],
    });

    const expectedRefs = (testCase.expect?.refs ?? []).map((ref) => refs.get(ref)).filter(Boolean);
    const forbidden = testCase.expect?.forbidMemories ?? [];
    return {
      id: testCase.id,
      category: testCase.category,
      action: result.action,
      ids: result.ids ?? [],
      text: result.text ?? '',
      tokens: result.tokens ?? 0,
      expectedRefs,
      forbiddenHit: forbidden.some((phrase) => String(result.text ?? '').includes(phrase)),
      l0: String(result.text ?? '').includes('[identity]'),
    };
  } finally {
    service.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const engineDir = findEngineDir();
  if (!engineDir) {
    console.error('未找到 anchor-memory 仓库：设置 PCE_ENGINE_DIR 或把仓库放在常见位置。');
    process.exitCode = 1;
    return;
  }
  const mode = process.env.PCE_EVAL_LLM ?? 'deterministic';
  const { synthesizer, label } = buildSynthesizer(mode);
  const createMemoryService = await loadEngine(engineDir);
  const outcomes = [];
  for (const testCase of CONTINUITY_CASES) {
    outcomes.push(await runCaseWithEngine(testCase, createMemoryService, engineDir, synthesizer));
  }
  const metrics = computeMetrics(CONTINUITY_CASES, outcomes);
  const meta = {
    generatedAt: new Date().toISOString(),
    engine: engineDir,
    synthesizer: label,
  };
  const docsDir = path.join(ROOT, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });
  const suffix = mode === 'deterministic' ? '' : '-llm';
  fs.writeFileSync(path.join(docsDir, `eval${suffix}.md`), renderMarkdown(metrics, meta), 'utf8');
  fs.writeFileSync(path.join(docsDir, `eval${suffix}.json`), JSON.stringify({ meta, metrics }, null, 2), 'utf8');

  console.log(`模式 ${label}`);
  console.log(`用例 ${metrics.total}（正例 ${metrics.positive} / 负例 ${metrics.negative}）`);
  console.log(`召回命中率 ${metrics.retrieval_hit_rate}%  注入正确率 ${metrics.injection_ok_rate}%  负例误注入 ${metrics.false_positive}`);
  console.log(`平均 token ${metrics.avg_tokens}  最大 token ${metrics.max_tokens}`);
  console.log(`已写入 docs/eval${suffix}.md 与 docs/eval${suffix}.json`);
}

main().catch((error) => {
  console.error('评测失败：', error);
  process.exitCode = 1;
});
