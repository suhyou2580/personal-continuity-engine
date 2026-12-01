/**
 * L0 身份摘要（DECISIONS.md §4）。
 *
 * 职责边界：
 *   - L0 只是**派生认知**，事实在 Memory Engine；L0 可丢弃、可重建
 *   - 只收 `state=active` 且 `valid_until IS NULL` 的稳定事实（时效性条目一律不进）
 *   - 两个版本号：`deletionEpoch` 变化 → 立即停用；`sourceVersion` 变化 → 允许旧值（stale）惰性重算
 *   - 合成按 scope 串行化（single-flight）；写前复检两个版本号，旧快照不得覆盖新结果
 *   - 合成超时/失败 → **保持不注入**，绝不回退旧摘要（C10）
 *
 * 本模块不调 LLM：合成器是注入点（默认实现是确定性的拼接），LLM 版本由宿主侧提供。
 */

import { estimateTokens } from './text.js';

export const L0_STATUS = Object.freeze({
  VALID: 'valid',
  STALE: 'stale',
  REBUILDING: 'rebuilding',
  DISABLED: 'disabled',
});

/** 内存 KV 存储（默认；生产可换成宿主 storageDomain）。 */
export function createMemoryStore() {
  const map = new Map();
  return {
    get(scope) {
      const value = map.get(scope);
      return value ? { ...value } : null;
    },
    put(scope, record) {
      map.set(scope, { ...record });
      return record;
    },
    delete(scope) {
      return map.delete(scope);
    },
    size() {
      return map.size;
    },
  };
}

/**
 * L0 只从这些类型里取内容：身份摘要该回答"我是谁/我长期在意什么"，
 * 而不是"我某天看过什么"（event）或"我要交什么表"（task）。
 * 类型过滤放在合成器里，**不改变事实准入**（准入规则仍只看 state / valid_until）。
 */
export const IDENTITY_TYPES = Object.freeze(['preference', 'fact', 'commitment']);

/**
 * 默认合成器：把稳定事实压成一段自然文本。确定性、零成本、可测试。
 * 输出不带列表符号与类型标签——外层注入行会统一加 "- [identity] "，
 * 避免出现 "- [identity] - [preference] …" 这种嵌套噪音。
 */
export function defaultSynthesizer({
  facts = [],
  identityTypes = IDENTITY_TYPES,
  maxFacts = 12,
  maxCharsPerFact = 60,
  maxChars = 600,
} = {}) {
  const allowed = new Set(identityTypes);
  const selected = [];
  const seen = new Set();
  for (const fact of facts) {
    if (selected.length >= maxFacts) break;
    const type = String(fact?.type ?? 'fact');
    if (!allowed.has(type)) continue;
    const text = String(fact?.text ?? '').replace(/\s+/g, ' ').trim();
    if (text.length === 0) continue;
    // 去掉句末标点，拼成一段时用「；」分隔，避免出现「。；」这种叠标点。
    const clipped = text.slice(0, maxCharsPerFact).replace(/[。！？；;.!?\s]+$/u, '');
    if (clipped.length === 0 || seen.has(clipped)) continue;
    seen.add(clipped);
    selected.push({ nodeId: fact.nodeId ?? null, text: clipped });
  }
  if (selected.length === 0) return { summary: '', referencedIds: [] };
  let summary = '';
  for (const item of selected) {
    const next = summary.length === 0 ? item.text : `${summary}；${item.text}`;
    if (next.length > maxChars) break;
    summary = next;
  }
  return {
    summary,
    referencedIds: selected.map((item) => item.nodeId).filter(Boolean),
  };
}

function toL0(record) {
  return {
    text: record.summary ?? '',
    sourceVersion: record.sourceVersion,
    deletionEpoch: record.deletionEpoch,
    referencedIds: [...(record.referencedIds ?? [])],
    status: record.cacheStatus ?? L0_STATUS.VALID,
    updatedAt: record.updatedAt ?? null,
  };
}

function withTimeout(promise, timeoutMs, label) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时（${timeoutMs}ms）`)), timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * @param {{
 *   adapter: object,
 *   store?: object,
 *   synthesizer?: (input: {scope: string, facts: object[]}) => ({summary: string, referencedIds?: string[]}) | Promise<{summary: string, referencedIds?: string[]}>,
 *   now?: () => Date,
 *   timeoutMs?: number,
 *   maxFacts?: number,
 * }} options
 */
export function createIdentity(options = {}) {
  if (!options.adapter) throw new Error('createIdentity 需要 adapter');
  const adapter = options.adapter;
  const store = options.store ?? createMemoryStore();
  const synthesizer = options.synthesizer
    ?? ((input) => defaultSynthesizer({ ...input, identityTypes: options.identityTypes ?? IDENTITY_TYPES }));
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? 10000;
  const maxFacts = options.maxFacts ?? 200;
  /** @type {Map<string, Promise<object|null>>} 每 scope 的 single-flight */
  const pending = new Map();
  const counters = { synthesized: 0, discarded: 0, timeout: 0, failed: 0, hits: 0, staleServed: 0 };

  function putStatus(scope, status) {
    const existing = store.get(scope);
    if (!existing) return;
    store.put(scope, { ...existing, cacheStatus: status });
  }

  async function readFacts(scope) {
    const list = await adapter.list({ scope, limit: maxFacts });
    return (list ?? []).filter((fact) => fact
      && fact.state === 'active'
      && (fact.validUntil === null || fact.validUntil === undefined));
  }

  /** 真正合成一次（不做 single-flight，由 ensureFresh 包裹）。 */
  async function synthesizeOnce(scope, snapshot) {
    putStatus(scope, L0_STATUS.REBUILDING);
    try {
      const facts = await readFacts(scope);
      const result = await withTimeout(
        Promise.resolve(synthesizer({ scope, facts, now: now() })),
        timeoutMs,
        'L0 合成',
      );
      // 写前复检：合成期间 deletionEpoch 变了就丢弃（旧快照不得覆盖新结果）。
      const after = await adapter.scopeVersion(scope);
      if (Number(after.deletionEpoch) !== Number(snapshot.deletionEpoch)) {
        counters.discarded += 1;
        putStatus(scope, L0_STATUS.DISABLED);
        return null;
      }
      const record = {
        scope,
        sourceVersion: Number(after.sourceVersion),
        deletionEpoch: Number(after.deletionEpoch),
        summary: String(result?.summary ?? '').trim(),
        referencedIds: Array.isArray(result?.referencedIds)
          ? result.referencedIds.filter(Boolean)
          : facts.map((fact) => fact.nodeId).filter(Boolean),
        updatedAt: new Date(now()).toISOString(),
        cacheStatus: L0_STATUS.VALID,
      };
      store.put(scope, record);
      counters.synthesized += 1;
      return toL0(record);
    } catch (error) {
      if (/超时/.test(String(error?.message ?? ''))) counters.timeout += 1;
      else counters.failed += 1;
      // 失败/超时：保持不注入，绝不回退旧摘要。
      putStatus(scope, L0_STATUS.DISABLED);
      return null;
    }
  }

  /** 返回（或在需要时重建）该 scope 的 L0；single-flight。 */
  function ensureFresh(scope, snapshot) {
    const inflight = pending.get(scope);
    if (inflight) return inflight;
    const task = (async () => {
      const base = snapshot ?? await adapter.scopeVersion(scope);
      return synthesizeOnce(scope, base);
    })().finally(() => pending.delete(scope));
    pending.set(scope, task);
    return task;
  }

  const identity = {
    store,
    counters,

    /**
     * 注入决策：valid → 用；stale → 用旧值并后台重算；其余 → 尝试重建，失败则本轮不注入。
     * @param {string} scope
     * @returns {Promise<{action:'inject'|'none', l0: object|null, reason: string, stale?: boolean}>}
     */
    async decide(scope) {
      const version = await adapter.scopeVersion(scope);
      const cached = store.get(scope);
      if (cached && Number(cached.deletionEpoch) === Number(version.deletionEpoch)) {
        if (Number(cached.sourceVersion) === Number(version.sourceVersion)
          && cached.cacheStatus === L0_STATUS.VALID) {
          counters.hits += 1;
          const l0 = toL0(cached);
          return { action: l0.text ? 'inject' : 'none', l0, reason: l0.text ? 'valid' : 'empty' };
        }
        if (cached.cacheStatus === L0_STATUS.VALID || cached.cacheStatus === L0_STATUS.STALE) {
          // sourceVersion 变了但删除没变：允许旧值，后台重算。
          void ensureFresh(scope, version);
          counters.staleServed += 1;
          const l0 = toL0({ ...cached, cacheStatus: L0_STATUS.STALE });
          return { action: l0.text ? 'inject' : 'none', l0, reason: 'stale', stale: true };
        }
      }
      // 缓存缺失 / deletionEpoch 变了 / 状态是 rebuilding|disabled → 重建
      const rebuilt = await ensureFresh(scope, version);
      if (!rebuilt) {
        return { action: 'none', l0: null, reason: store.get(scope)?.cacheStatus ?? L0_STATUS.DISABLED };
      }
      return { action: rebuilt.text ? 'inject' : 'none', l0: rebuilt, reason: rebuilt.text ? 'rebuilt' : 'empty' };
    },

    /** 强制重建（测试/运维用）。 */
    async rebuild(scope) {
      return ensureFresh(scope, await adapter.scopeVersion(scope));
    },

    /** 读缓存（不触发重算）。 */
    peek(scope) {
      const record = store.get(scope);
      return record ? toL0(record) : null;
    },

    /** 估算一段 L0 的 token（供预算层用）。 */
    estimate(summary) {
      return estimateTokens(summary);
    },
  };

  return identity;
}
