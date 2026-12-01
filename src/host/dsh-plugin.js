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

import { createPceCore } from '../core/pipeline.js';
import { createCaptureQueue, createMemoryQueueStore } from '../core/capture.js';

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
      if (!core) return decision;
      const agent = payload?.agent;
      const sessionId = resolveSessionId(agent, payload?.session);
      const turnId = payload?.turn;
      if (!sessionId || turnId === undefined) return decision;

      const result = await core.onPreStep({
        sessionId,
        turnId,
        agent,
        preset: resolvePreset(ctx, agent),
        messages: decision.messages,
      });
      if (result.action !== 'inject' || !result.text) return decision;

      const injected = buildInjectionMessage(result.text, `记忆 ${result.ids.length} 条`);
      const merged = [...decision.messages];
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
        core.onTurnEnd({ sessionId, turnId }).catch?.(() => {});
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

/** 动态加载真实适配器（阶段 2 之前通常是注入的 fake / 测试用）。 */
async function loadAdapter(config) {
  if (config.adapter) return config.adapter;
  if (!config.adapterModule) return null;
  const module = await import(config.adapterModule);
  const factory = module.createAdapter ?? module.default;
  if (typeof factory !== 'function') throw new Error('adapterModule 必须导出 createAdapter() 或默认函数');
  return factory(config.adapterOptions ?? {});
}

/**
 * Cordis 插件入口。
 * @param {object} ctx
 * @param {object} [rowConfig]
 */
export function apply(ctx, rowConfig = {}) {
  const logger = rowConfig.logger ?? defaultLogger;
  const config = { ...rowConfig };
  let corePromise = null;

  const getCore = () => {
    if (!corePromise) {
      corePromise = bootstrap(ctx, config, logger).catch((error) => {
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

async function bootstrap(ctx, config, logger) {
  const adapter = await loadAdapter(config);
  if (!adapter) {
    logger.info('PCE 未配置 Memory Adapter，插件处于无操作状态');
    return null;
  }
  const queue = config.queue ?? createCaptureQueue({
    store: config.queueStore ?? createMemoryQueueStore(),
  });
  const core = createPceCore({
    adapter,
    queue,
    config: {
      presets: config.presets,
      scope: config.scope,
      maxCandidates: config.maxCandidates,
      budgetCaps: config.budgetCaps,
      maxItems: config.maxItems,
      maxLineChars: config.maxLineChars,
      includeHistorical: config.includeHistorical,
    },
    l0Provider: config.l0Provider,
    buffer: config.buffer,
  });
  logger.info('PCE 已启用', { presets: config.presets ?? null, scope: String(config.scope ?? 'qq:owner') });
  return core;
}

export default { name, apply };
