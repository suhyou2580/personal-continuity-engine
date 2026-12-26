/**
 * DSH Host 接线（DECISIONS.md §2.1 / 附录 A-1、A-10）。
 *
 * 这一层**只做事件到编排的翻译**，不含业务逻辑：
 *   `agent/pre-step`        → core.onPreStep()  → 把注入包插到本轮用户消息之前
 *   `session/event` turn/start → core.onTurnStart()
 *   `session/event` turn/end   → void core.onTurnEnd()（宿主不 await）
 *
 * 三条硬约束（违反任何一条都会伤宿主）：
 *   1. **不注册 `session/flush`**：它处在模型请求/工具执行的关键路径且 fail-closed（附录 A-6/A-7）。
 *   2. 注入失败 / 后端不可用一律降级为"本轮无记忆"，绝不影响回复。
 *   3. 监听器内不做同步 IO；turn/end 只发起异步工作，不阻塞。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createPceCore } from '../core/pipeline.js';
import { createCaptureQueue, createMemoryQueueStore } from '../core/capture.js';
import { createIdentity, createMemoryStore, defaultSynthesizer } from '../core/identity.js';
import { createEngineAdapter, loadEngineService } from '../adapters/memory-engine.js';
import { createLlmSynthesizer } from '../adapters/llm-synthesizer.js';
import { createTableStore } from '../adapters/table-store.js';
import { createExtractionScheduler } from '../core/extraction.js';
import { createTokenMeterMeasurer } from '../adapters/token-meter.js';

export const name = 'personal-continuity-engine';

/** 注入消息的来源标签：不能是 'user'，否则会被当成真人发言。 */
export const INJECTION_SOURCE_KIND = 'personal-continuity';

const defaultLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

/** 构造一条带来源标签的注入消息。 */
export function buildInjectionMessage(text, summary) {
  return {
    id: `pce-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: INJECTION_SOURCE_KIND,
      form: 'notice',
      summary: String(summary ?? '').slice(0, 120),
    },
  };
}

/** 从消息列表里取本轮真正的用户消息（用于注入位置与调试）。 */
export function lastUserMessageIndex(messages) {
  for (let index = (messages?.length ?? 0) - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    if (message.source?.kind && message.source.kind !== 'user') continue;
    return index;
  }
  return -1;
}

/** session 的稳定标识（不同 DSH 版本字段不同，逐级降级）。 */
export function resolveSessionId(agent, session) {
  return String(session?.id ?? agent?.session?.id ?? agent?.id ?? '');
}

/** agent 的 preset 名（meta 优先，registry 兜底）。 */
export function resolvePreset(ctx, agent) {
  const fromMeta = agent?.session?.meta?.agentPreset;
  if (typeof fromMeta === 'string' && fromMeta.length > 0) return fromMeta;
  try {
    const registry = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : null;
    if (registry && typeof registry.composedPreset === 'function') {
      const fromRegistry = registry.composedPreset(agent?.ctx);
      if (typeof fromRegistry === 'string' && fromRegistry.length > 0) return fromRegistry;
    }
  } catch {
    /* 兼容不同宿主版本 */
  }
  return undefined;
}

/**
 * 把宿主事件接到 core 上（纯接线，可在测试里用假 ctx 验证）。
 * @param {{ ctx: object, getCore: () => Promise<object|null>, logger?: object }} deps
 */
export function createHostWiring({ ctx, getCore, logger = defaultLogger }) {
  const disposePreStep = ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    try {
      if (!decision || decision.kind !== 'enter') return decision;
      const core = await getCore();
      if (!core) {
        logger.warn('PCE 跳过：core 未装配（上一轮初始化失败或无适配器）');
        return decision;
      }
      const agent = payload?.agent;
      const sessionId = resolveSessionId(agent, payload?.session);
      const turnId = payload?.turn;
      if (!sessionId || turnId === undefined) return decision;

      const preset = resolvePreset(ctx, agent);
      // 2026-12-14：DSH 的 pre-step 把本轮输入放在 payload.messages，decision.messages 常常是空数组。
      // 只用 decision.messages 会让 inspectUserTurn 永远看不到 user 消息 → reason=no_query（实测 6 连）。
      const incomingMessages = Array.isArray(payload?.messages) ? payload.messages : [];
      const effectiveMessages = (Array.isArray(decision.messages) && decision.messages.length > 0)
        ? decision.messages
        : incomingMessages;
      const result = await core.onPreStep({
        sessionId,
        turnId,
        agent,
        preset,
        messages: effectiveMessages,
      });
      if (result.action !== 'inject' || !result.text) {
        // 诊断（2026-12-08）：注入为 0 时必须能看出卡在哪一步，别再靠猜。
        // 2026-12-26：只在 step === 1 记 —— 一个回合平均 5-7 步，只有第 1 步带本轮用户输入；
        // 后面每一步都会走 pre-step 且必然 no_query，把这份日志冲成 63% 噪声（4472/7103）。
        const step = payload?.step;
        const firstStep = step === undefined || step === 1;
        if (firstStep) {
          logger.info('PCE 本轮未注入', {
            reason: result?.reason ?? 'unknown',
            preset: preset ?? null,
            step: step ?? null,
            skipped: result?.skipped ?? null,
            candidates: Array.isArray(result?.candidates) ? result.candidates.length : null,
          });
        }
        return decision;
      }

      logger.info('PCE 注入', { ids: result.ids?.length ?? 0, chars: String(result.text).length, preset: preset ?? null, step: payload?.step ?? null });
      const injected = buildInjectionMessage(result.text, `记忆 ${result.ids.length} 条`);
      const merged = [...effectiveMessages];
      // 放在最后一条消息之前：紧贴本轮用户输入，且不打掉前缀缓存（引擎同款理由）。
      const insertAt = Math.max(0, merged.length - 1);
      merged.splice(insertAt, 0, injected);
      // 真正注入后才提交使用标记；失败不影响回复。
      void core.commit(result).catch?.(() => {});
      return { ...decision, messages: merged };
    } catch (error) {
      logger.warn('PCE 注入失败，本轮降级为无记忆', { message: String(error?.message ?? error).slice(0, 160) });
      return decision;
    }
  });

  const disposeSessionEvent = ctx.on('session/event', (session, event) => {
    try {
      const type = event?.type;
      if (type !== 'turn/start' && type !== 'turn/end') return;
      const turnId = event?.data?.turn;
      if (turnId === undefined) return;
      const sessionId = resolveSessionId(undefined, session);
      if (!sessionId) return;
      // 捕获链路是 fire-and-forget：宿主不 await 我们这个监听器，也不等它完成。
      void getCore().then((core) => {
        if (!core) return;
        if (type === 'turn/start') {
          core.onTurnStart({ sessionId, turnId });
          return;
        }
        Promise.resolve(core.onTurnEnd({ sessionId, turnId }))
          .then((result) => {
            // 入队成功才触发抽取（fire-and-forget；失败不影响宿主）。
            if (result?.enqueued) void core.scheduler?.drainOnce?.()?.catch?.(() => {});
          })
          .catch(() => {});
      }).catch?.(() => {});
    } catch (error) {
      logger.warn('PCE 捕获事件处理失败', { message: String(error?.message ?? error).slice(0, 160) });
    }
  });

  return {
    dispose() {
      disposePreStep?.();
      disposeSessionEvent?.();
    },
    listeners: ['agent/pre-step', 'session/event'],
  };
}

// ── 配置加载与装配 ──────────────────────────────────────────────────────────

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 读插件目录下的 config.json（不存在返回空对象；格式错误记一笔但不抛）。 */
export function loadPluginConfig(dir = PLUGIN_ROOT) {
  const file = path.join(dir, 'config.json');
  try {
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return { __configError: String(error?.message ?? error).slice(0, 200) };
  }
}

/** 相对路径 → 文件 URL；包名原样 import。 */
async function importSpecifier(spec) {
  if (typeof spec !== 'string' || spec.length === 0) throw new Error('模块路径为空');
  if (spec.startsWith('.') || path.isAbsolute(spec)) {
    return import(pathToFileURL(path.resolve(PLUGIN_ROOT, spec)).href);
  }
  return import(spec);
}

/**
 * 适配器解析顺序：
 *   1. 直接注入的 adapter 对象（测试/宿主定制）
 *   2. adapterModule 导出的工厂
 *   3. 内置 engine 模式：给了 engineDir + databasePath 就自动接 anchor-memory
 */
async function resolveAdapter(config) {
  if (config.adapter) return config.adapter;
  if (config.adapterModule) {
    const module = await importSpecifier(config.adapterModule);
    const factory = module.createAdapter ?? module.default;
    if (typeof factory !== 'function') throw new Error('adapterModule 必须导出 createAdapter() 或默认函数');
    return factory(config.adapterOptions ?? {});
  }
  if (config.engineDir && config.databasePath) {
    const service = await loadEngineService({
      engineDir: config.engineDir,
      databasePath: config.databasePath,
      defaultScope: config.scope ?? 'qq:owner',
    });
    return createEngineAdapter({ service });
  }
  return null;
}

/**
 * 合成器解析：函数注入 > "llm"（用宿主 llm 服务）> synthesizerModule > 默认确定性拼接。
 * 返回 { synthesizer, reason }：reason 非空表示发生了降级，需要告警。
 */
async function resolveSynthesizer(config, ctx) {
  if (typeof config.synthesizer === 'function') return { synthesizer: config.synthesizer, reason: null };
  if (config.synthesizer === 'llm') {
    const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : null;
    if (!llm || typeof llm.stream !== 'function') {
      return { synthesizer: defaultSynthesizer, reason: 'llm_unavailable' };
    }
    if (!config.synthesizerProvider || !config.synthesizerModel) {
      return { synthesizer: defaultSynthesizer, reason: 'llm_model_not_configured' };
    }
    return {
      synthesizer: createLlmSynthesizer({
        llm,
        provider: config.synthesizerProvider,
        model: config.synthesizerModel,
        maxTokens: config.synthesizerMaxTokens,
        maxChars: config.identityMaxChars,
        timeoutMs: config.identityTimeoutMs ?? 8000,
      }),
      reason: null,
    };
  }
  if (typeof config.synthesizerModule === 'string' && config.synthesizerModule.length > 0) {
    const module = await importSpecifier(config.synthesizerModule);
    const factory = module.createSynthesizer ?? module.default;
    if (typeof factory !== 'function') throw new Error('synthesizerModule 必须导出 createSynthesizer() 或默认函数');
    return { synthesizer: factory(config.synthesizerOptions ?? {}), reason: null };
  }
  return { synthesizer: defaultSynthesizer, reason: null };
}

/**
 * L0 存储解析：显式 store > identityStoreModule > identityTable > 内存。
 * identityStoreModule 让宿主把"打开 storageDomain 域"的逻辑放在自己的模块里，
 * PCE 因此不需要依赖 zod 或任何存储后端。
 */
async function resolveIdentityStore(config) {
  if (config.identityStore) return config.identityStore;
  if (typeof config.identityStoreModule === 'string' && config.identityStoreModule.length > 0) {
    const module = await importSpecifier(config.identityStoreModule);
    const factory = module.createStore ?? module.default;
    if (typeof factory !== 'function') {
      throw new Error('identityStoreModule 必须导出 createStore() 或默认函数');
    }
    return factory(config.identityStoreOptions ?? {});
  }
  if (config.identityTable) return createTableStore({ table: config.identityTable });
  return createMemoryStore();
}

/**
 * Pending Queue 存储解析：显式 queueStore > queueStoreModule > 内存。
 * 与 identityStoreModule 对称：宿主把"打开 storageDomain 域"放在自己的模块里。
 */
async function resolveQueueStore(config) {
  if (config.queueStore) return config.queueStore;
  if (typeof config.queueStoreModule === 'string' && config.queueStoreModule.length > 0) {
    const module = await importSpecifier(config.queueStoreModule);
    const factory = module.createStore ?? module.default;
    if (typeof factory !== 'function') {
      throw new Error('queueStoreModule 必须导出 createStore() 或默认函数');
    }
    return factory(config.queueStoreOptions ?? {});
  }
  return createMemoryQueueStore();
}

/** 预算计价器：显式函数 > 宿主 tokenMeter > 自估算（返回 undefined 表示走默认）。 */
function resolveMeasureTokens(config, ctx) {
  if (typeof config.measureTokens === 'function') return config.measureTokens;
  const meter = typeof ctx?.get === 'function' ? ctx.get('tokenMeter') : null;
  if (meter && typeof meter.estimateMessage === 'function') {
    try {
      return createTokenMeterMeasurer({ tokenMeter: meter });
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * 装配 core（导出以便测试与复用）。
 * 配置优先级：rowConfig（宿主 patch）> config.json。
 */
export async function bootstrapCore(ctx, rowConfig = {}, logger = defaultLogger) {
  const configDir = rowConfig.configDir ?? PLUGIN_ROOT;
  const configPath = path.join(configDir, 'config.json');
  // 诊断（2026-12-08）：配置读不到时必须说出"哪条路径、缺哪个文件"，
  // 否则"未配置 Memory Adapter"和"真的没配"在日志里长得一模一样。
  if (!fs.existsSync(configPath)) {
    logger.warn('PCE 找不到 config.json，将以空配置运行（无适配器 → 空转）', { path: configPath });
  }
  const fileConfig = loadPluginConfig(configDir);
  if (fileConfig.__configError) {
    logger.warn('config.json 解析失败，忽略文件配置', { path: configPath, message: fileConfig.__configError });
  }
  const config = { ...fileConfig, ...rowConfig };

  const adapter = await resolveAdapter(config);
  if (!adapter) {
    logger.warn('PCE 未配置 Memory Adapter，插件处于无操作状态', {
      configPath,
      fileExists: fs.existsSync(configPath),
      hasEngineDir: Boolean(config.engineDir),
      hasDatabasePath: Boolean(config.databasePath),
      hasAdapterModule: Boolean(config.adapterModule),
      rowConfigKeys: Object.keys(rowConfig || {}),
    });
    return null;
  }
  const queue = config.queue ?? createCaptureQueue({
    store: await resolveQueueStore(config),
  });

  // L0 默认自动装配（config.identity=false 关闭）；显式 l0Provider 优先。
  let identity = null;
  if (config.identity !== false && !config.l0Provider) {
    const resolved = await resolveSynthesizer(config, ctx);
    if (resolved.reason) {
      logger.warn('L0 合成器降级为默认实现', { reason: resolved.reason });
    }
    // 存储优先级：显式 identityStore > identityStoreModule > storageDomain 表 > 内存
    const store = await resolveIdentityStore(config);
    identity = createIdentity({
      adapter,
      store,
      synthesizer: resolved.synthesizer,
      timeoutMs: config.identityTimeoutMs ?? 10000,
      now: config.now,
    });
  }
  const l0Provider = config.l0Provider
    ?? (identity
      ? async ({ scope }) => {
        const decision = await identity.decide(scope);
        return decision.action === 'inject' ? { text: decision.l0.text } : null;
      }
      : null);

  const core = createPceCore({
    adapter,
    queue,
    config: {
      presets: config.presets,
      scope: config.scope,
      // 1B：fixed（默认）| sender（按桥接 senderIds 推导 qq:user:<id>）
      scopeStrategy: config.scopeStrategy,
      maxCandidates: config.maxCandidates,
      budgetCaps: config.budgetCaps,
      maxItems: config.maxItems,
      maxLineChars: config.maxLineChars,
      includeHistorical: config.includeHistorical,
      // 宿主 tokenMeter 可用时，预算按宿主计价器算（不可用则自估算）。
      measureTokens: resolveMeasureTokens(config, ctx),
    },
    l0Provider,
    buffer: config.buffer,
  });
  core.identity = identity;
  // 捕获链路的最后一段：turn/end 入队后由调度器抽取并写库（默认规则抽取，零模型）。
  core.scheduler = createExtractionScheduler({
    adapter,
    queue,
    ...(typeof config.extractor === 'function' ? { extractor: config.extractor } : {}),
    ...(Number.isFinite(config.extractBatchSize) ? { batchSize: config.extractBatchSize } : {}),
  });
  // 重启恢复：宿主显式要求时才在启动后排空队列（默认不写任何东西）。
  if (config.drainOnStart === true) {
    Promise.resolve()
      .then(() => core.scheduler.drainOnce())
      .catch(() => {});
  }
  logger.info('PCE 已启用', {
    presets: config.presets ?? null,
    scopeStrategy: config.scopeStrategy ?? 'fixed',
    scope: String(config.scope ?? 'qq:owner'),
    identity: Boolean(identity),
  });
  return core;
}

/**
 * Cordis 插件入口。
 * @param {object} ctx
 * @param {object} [rowConfig]
 */
/**
 * 把 Cordis 的 ctx.logger 适配成 PCE 需要的 {debug,info,warn,error} 接口。
 * 2026-12-08：原来默认 no-op，导致"已启用 / 降级 / 注入失败"全都静默，无法判断它是否真在跑。
 */
function adaptHostLogger(ctx) {
  // 文件兜底：DSH 的 ctx.logger 不一定落到可见日志里（实测本轮 0 行），
  // 所以 PCE 的诊断**同时**写 D:\QQ(BOT)\_pce.log，保证可观测。
  // 路径必须可移植：写死 D:\QQ(BOT) 就等于把"作者机器"焊进代码（2026-12-08 修）。
  // 优先级：PCE_LOG 环境变量 > $DSH_HOME/pce.log > 系统临时目录/pce.log
  const logPath = (() => {
    if (process.env.PCE_LOG) return process.env.PCE_LOG;
    if (process.env.DSH_HOME) return path.join(process.env.DSH_HOME, 'pce.log');
    return path.join(os.tmpdir(), 'pce.log');
  })();
  const fileLog = (level, msg, meta) => {
    try {
      const line = '[' + new Date().toISOString() + '] ' + level + ' ' + msg +
        (meta ? ' ' + JSON.stringify(meta).slice(0, 300) : '') + '\n';
      fs.appendFileSync(logPath, line, 'utf8');
    } catch {}
  };
  const host = ctx && ctx.logger;
  if (!host) { 
    return {
      debug: (m, x) => fileLog('debug', m, x),
      info: (m, x) => fileLog('info', m, x),
      warn: (m, x) => fileLog('warn', m, x),
      error: (m, x) => fileLog('error', m, x),
    };
  }
  const pick = (level) => {
    const fn = typeof host[level] === 'function' ? host[level] : null;
    return fn ? fn.bind(host) : () => {};
  };
  const wrap = (level) => {
    const hostFn = pick(level);
    return (m, x) => { fileLog(level, m, x); try { hostFn(m, x); } catch {} };
  };
  return { debug: wrap('debug'), info: wrap('info'), warn: wrap('warn'), error: wrap('error') };
}

export function apply(ctx, rowConfig = {}) {
  const logger = rowConfig.logger ?? adaptHostLogger(ctx);
  const config = { ...rowConfig };
  let corePromise = null;

  const getCore = () => {
    if (!corePromise) {
      corePromise = bootstrapCore(ctx, config, logger).catch((error) => {
        logger.error('PCE 初始化失败，本插件降级为无操作', { message: String(error?.message ?? error).slice(0, 200) });
        return null;
      });
    }
    return corePromise;
  };

  const wiring = createHostWiring({ ctx, getCore, logger });
  // 只注销我们自己注册的监听；不碰 session/flush（本插件不注册它）。
  ctx.effect?.(() => () => wiring.dispose());
  return wiring.dispose;
}

export default { name, apply };
