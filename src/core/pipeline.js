/**
 * Pipeline：把读路径与捕获链编排成一个可被宿主薄适配的核心。
 *
 * 依据 DECISIONS.md §2.1 / 附录 A-1：
 *   宿主（DSH 插件）只负责把事件转成调用——
 *     `agent/pre-step`     → `onPreStep()`   （注入）
 *     `session/event` 的 `turn/start` → `onTurnStart()`（可选，重置状态）
 *     `session/event` 的 `turn/end`   → `onTurnEnd()`  （**不要 await**）
 *     `session/flush`      → 保持空操作（本模块不提供 flush 钩子）
 *
 * 本模块只做编排，不碰宿主 API、不写持久化、不调 LLM。
 */

import { extractUserQuery, inspectUserTurn } from './envelope.js';
import { retrieveCandidates } from './retriever.js';
import { composePackage } from './composer.js';
import { createBudgetLedger } from './budget.js';
import { captureTurnEnd } from './capture.js';
import { createTurnBuffer } from './turn-buffer.js';
import { asPceError } from './errors.js';
import { resolveTurnScope } from './scope.js';

export const PIPELINE_DEFAULTS = Object.freeze({
  presets: null, // null = 不按 preset 过滤
  scope: 'qq:owner',
  scopeStrategy: 'fixed', // 'fixed' | 'sender'（见 scope.js）
  maxCandidates: 20,
  includeHistorical: false,
  maxItems: 8,
  maxLineChars: 120,
  dedupeTurns: 64,
});

const turnKey = (sessionId, turnId) => `${String(sessionId)}\u0000${String(turnId)}`;

/**
 * @param {{
 *   adapter: object,
 *   queue: object,
 *   buffer?: object,
 *   config?: object,
 *   l0Provider?: null | ((context: {scope: string, agent?: object, sessionId: string}) => Promise<{text: string}|null>|{text: string}|null),
 *   now?: () => Date,
 * }} deps
 */
export function createPceCore(deps = {}) {
  if (!deps.adapter) throw new Error('createPceCore 需要 adapter');
  if (!deps.queue) throw new Error('createPceCore 需要 queue');
  const config = { ...PIPELINE_DEFAULTS, ...(deps.config ?? {}) };
  const adapter = deps.adapter;
  const queue = deps.queue;
  const buffer = deps.buffer ?? createTurnBuffer();
  const l0Provider = deps.l0Provider ?? null;
  const now = deps.now ?? (() => new Date());

  /** 本轮是否已经注入过（同一 turn 的多个 step 只注入一次）。 */
  const injectedTurns = new Map();
  /** 每轮最后一次 query（turn/end 的 Gate 要用）。 */
  const turnQueries = new Map();
  /** 每轮实际使用的 scope（turn/end 的捕获候选要带上，抽取时按它落库）。 */
  const turnScopes = new Map();

  function touch(map, key, value) {
    map.set(key, value);
    if (map.size > config.dedupeTurns) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }

  /**
   * 本轮 scope：
   *   - `scope` 是函数时由它决定（最高优先，宿主可完全自定义）
   *   - 否则按 `scopeStrategy` 解析：fixed 用配置值；sender 从可信 senderIds 推导
   */
  function scopeOf(context = {}, inspected = null) {
    if (typeof config.scope === 'function') {
      const custom = config.scope(context);
      const value = String(custom ?? '');
      return { scope: value, derived: false, reason: 'custom_fn' };
    }
    const resolved = resolveTurnScope({
      fixedScope: config.scope,
      strategy: config.scopeStrategy,
      senderIds: inspected?.envelope?.senderIds ?? [],
    });
    return resolved;
  }

  function presetAllowed(preset) {
    if (!Array.isArray(config.presets) || config.presets.length === 0) return true;
    return config.presets.includes(preset);
  }

  const core = {
    buffer,
    queue,
    adapter,
    config,

    /** turn/start：清掉该轮的查询缓存（buffer 由 pre-step 建立）。 */
    onTurnStart({ sessionId, turnId } = {}) {
      turnQueries.delete(turnKey(sessionId, turnId));
      return { ok: true };
    },

    /**
     * agent/pre-step 的编排。
     * @param {{ sessionId: string|number, turnId: string|number, agent?: object, preset?: string, messages?: object[] }} input
     */
    async onPreStep(input = {}) {
      const { sessionId, turnId, agent, preset } = input;
      if (sessionId === undefined || turnId === undefined) {
        return { action: 'skip', reason: 'invalid_input' };
      }
      if (!presetAllowed(preset)) {
        return { action: 'skip', reason: 'preset_not_target', preset: preset ?? null };
      }

      const messages = Array.isArray(input.messages) ? input.messages : [];
      const inspected = inspectUserTurn(messages);
      if (inspected.query.length === 0) {
        return { action: 'skip', reason: 'no_query', skipped: inspected.skipped };
      }

      // Turn Buffer：同轮多 step 追加（capture 阶段要用完整的一轮消息）。
      buffer.start(sessionId, turnId);
      for (const message of messages) buffer.append(sessionId, turnId, message);
      touch(turnQueries, turnKey(sessionId, turnId), inspected.query);
      if (injectedTurns.has(turnKey(sessionId, turnId))) {
        return { action: 'skip', reason: 'already_injected', query: inspected.query };
      }

      const scopeInfo = scopeOf({ agent, sessionId, turnId }, inspected);
      const scope = scopeInfo.scope;
      // 捕获候选需要 scope：抽取写库时不能再猜一次（1B）。
      touch(turnScopes, turnKey(sessionId, turnId), scope);

      // L0（身份摘要）：可缺省；provider 故障只降级，不影响本次召回。
      let l0Text = null;
      let l0Degraded = false;
      if (l0Provider) {
        try {
          const l0 = await l0Provider({ scope, agent, sessionId });
          l0Text = l0?.text ?? null;
        } catch (error) {
          l0Degraded = true;
          l0Text = null;
        }
      }

      const retrieved = await retrieveCandidates(adapter, {
        scope,
        query: inspected.query,
        limit: config.maxCandidates,
        includeHistorical: config.includeHistorical,
      });

      const ledger = createBudgetLedger({
        ...(config.budgetCaps ? { caps: config.budgetCaps } : {}),
        // 宿主 tokenMeter 可用时用它计价；否则退回字符估算。
        ...(typeof config.measureTokens === 'function' ? { estimate: config.measureTokens } : {}),
      });
      const packed = composePackage({
        l0: l0Text,
        candidates: retrieved.candidates,
        ledger,
        maxItems: config.maxItems,
        maxLineChars: config.maxLineChars,
      });

      if (!packed.text) {
        return {
          action: 'skip',
          reason: 'no_content',
          scope,
          query: inspected.query,
          degraded: retrieved.degraded || l0Degraded,
        };
      }

      injectedTurns.set(turnKey(sessionId, turnId), true);
      const packageId = `pkg:${String(sessionId)}:${String(turnId)}`;
      return {
        action: 'inject',
        text: packed.text,
        ids: packed.ids,
        tokens: packed.tokens,
        packageId,
        scope,
        query: inspected.query,
        // 1A：桥接快照里的可信消息 id（诊断/审计用；捕获链路另存为 source_refs）。
        messageIds: inspected.envelope?.messageIds ?? [],
        l0Included: packed.l0Included,
        dropped: packed.dropped,
        truncated: packed.truncated,
        degraded: retrieved.degraded || l0Degraded,
        error: retrieved.error ? asPceError(retrieved.error) : undefined,
      };
    },

    /** 宿主确认真的注入之后调用（幂等）。 */
    async commit(payload = {}) {
      if (!payload.packageId || !Array.isArray(payload.ids)) {
        return { ok: false, error: 'invalid_package' };
      }
      try {
        const result = await adapter.commitUsage({
          scope: payload.scope,
          packageId: payload.packageId,
          injectedIds: payload.ids,
          injectedTokens: payload.tokens ?? 0,
        });
        return { ...result };
      } catch (error) {
        return { ok: false, error: asPceError(error).code };
      }
    },

    /**
     * session/event → turn/end 的编排。
     * **宿主不要 await**：`void core.onTurnEnd({...})`。
     */
    async onTurnEnd({ sessionId, turnId, query } = {}) {
      const key = turnKey(sessionId, turnId);
      const effectiveQuery = query ?? turnQueries.get(key) ?? '';
      try {
        const result = await captureTurnEnd({
          buffer,
          queue,
          sessionId,
          turnId,
          query: effectiveQuery,
          scope: turnScopes.get(key),
          now,
        });
        return result;
      } catch (error) {
        // turn/end 监听器不允许把异常抛给宿主（DECISIONS §2.2-2）。
        return { route: 'skip', enqueued: false, reason: 'capture_error', error: String(error?.message ?? error) };
      } finally {
        turnQueries.delete(key);
        turnScopes.delete(key);
        injectedTurns.delete(key);
      }
    },

    /** 批处理取候选（真正的 LLM 抽取在调度器里，不在本模块）。 */
    async drainCaptures(limit = 10) {
      return queue.drain(limit);
    },

    stats() {
      return {
        buffer: buffer.stats?.() ?? null,
        queue: queue.stats?.() ?? null,
      };
    },
  };

  return core;
}
