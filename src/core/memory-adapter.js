/**
 * Memory Adapter：PCE 访问记忆后端的**唯一出口**。
 *
 * 契约见 DECISIONS.md §3.2。这里提供：
 *   1. `MEMORY_ADAPTER_METHODS` 与 `assertAdapter()`：契约形状校验；
 *   2. `createFakeAdapter()`：内存参考实现，用于 PCE 核心开发的零依赖测试
 *      （也是将来引擎侧"契约一致性测试"的对标实现）。
 *
 * 语义要点（与引擎 v1.2.0 的差异）：
 *   - `search` 只读、可重复；**不**写 last_recalled_at / strength；
 *   - `commitUsage` 按 packageId 幂等；对 injectedIds 做"注入标记"；
 *   - `history` 返回同主题版本链，默认含 superseded/cancelled/expired；
 *   - `scopeVersion` 两个版本号：sourceVersion + deletionEpoch；
 *   - `write` 支持 sourceRefs 多值。
 */

import { ERROR_CODES, PceError } from './errors.js';

export const MEMORY_ADAPTER_METHODS = Object.freeze([
  'search',
  'commitUsage',
  'history',
  'scopeVersion',
  'list',
  'write',
  'correct',
  'forget',
  'details',
]);

export function assertAdapter(adapter) {
  const missing = MEMORY_ADAPTER_METHODS.filter((method) => typeof adapter?.[method] !== 'function');
  if (missing.length > 0) {
    throw new PceError(ERROR_CODES.INVALID_ARGUMENT, `Memory Adapter 缺少方法：${missing.join(', ')}`);
  }
  return adapter;
}

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/**
 * 内存参考实现。**不是生产后端**：没有持久化、没有真实检索算法。
 * 目的只有两个：契约测试、PCE 核心开发的替身。
 */
export function createFakeAdapter(options = {}) {
  const now = options.now ?? (() => new Date());
  /** @type {Map<string, Map<string, object>>} scope -> nodeId -> node */
  const nodes = new Map();
  /** @type {Map<string, { sourceVersion: number, deletionEpoch: number, updatedAt: string }>} */
  const versions = new Map();
  /** @type {Set<string>} packageId 幂等集合 */
  const packages = new Set();
  let seq = 0;

  const iso = () => new Date(now()).toISOString();

  function scopeNodes(scope) {
    let map = nodes.get(scope);
    if (!map) {
      map = new Map();
      nodes.set(scope, map);
    }
    return map;
  }

  function version(scope) {
    let record = versions.get(scope);
    if (!record) {
      record = { sourceVersion: 0, deletionEpoch: 0, updatedAt: iso() };
      versions.set(scope, record);
    }
    return record;
  }

  function bump(scope, { deletion = false } = {}) {
    const record = version(scope);
    record.sourceVersion += 1;
    if (deletion) record.deletionEpoch += 1;
    record.updatedAt = iso();
    return record;
  }

  function requireScope(scope) {
    if (typeof scope !== 'string' || scope.length === 0) {
      throw new PceError(ERROR_CODES.INVALID_ARGUMENT, 'scope 必须是非空字符串');
    }
    return scope;
  }

  function requireNode(scope, nodeId) {
    const node = scopeNodes(scope).get(nodeId);
    if (!node) throw new PceError(ERROR_CODES.NOT_FOUND, `记忆不存在：${nodeId}`);
    return node;
  }

  /** 极简"检索"：CJK bigram 命中率，只用于测试（真实检索在 Memory Engine 里）。 */
  function score(node, queryTokens) {
    if (queryTokens.length === 0) return 0;
    const haystack = `${node.text} ${node.summary ?? ''}`.toLowerCase();
    let hit = 0;
    for (const token of queryTokens) if (haystack.includes(token)) hit += 1;
    return hit / queryTokens.length;
  }

  /** 词法切分：CJK 取 bigram（单字整段保留），ASCII 取长度 ≥2 的词。 */
  const tokenize = (text) => {
    const value = String(text ?? '').toLowerCase();
    const tokens = new Set();
    for (const run of value.match(/[\u4e00-\u9fff]+/g) ?? []) {
      if (run.length === 1) tokens.add(run);
      for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
    }
    for (const word of value.match(/[a-z0-9_]{2,}/g) ?? []) tokens.add(word);
    return [...tokens];
  };

  const adapter = {
    // ── 写 ────────────────────────────────────────────────────────────────
    write(record = {}, { scope } = {}) {
      const owner = requireScope(scope);
      const text = String(record.canonicalText ?? record.text ?? '').trim();
      if (text.length === 0) throw new PceError(ERROR_CODES.INVALID_ARGUMENT, 'canonicalText 不能为空');
      const map = scopeNodes(owner);
      // 极简去重：同 type + 同文本视为同一条（真实引擎按 dedupe_key）。
      for (const node of map.values()) {
        if (node.state !== 'active') continue;
        if (node.type === (record.type ?? 'fact') && node.text === text) {
          return { nodeId: node.nodeId, state: node.state, deduplicated: true, sourceRefs: [...node.sourceRefs] };
        }
      }
      seq += 1;
      const nodeId = record.nodeId ?? `M_${String(seq).padStart(4, '0')}`;
      const node = {
        nodeId,
        scope: owner,
        type: record.type ?? 'fact',
        text,
        summary: record.summary ?? text,
        sourceType: record.sourceType ?? 'user_explicit',
        sourceRefs: Array.isArray(record.sourceRefs) ? [...record.sourceRefs] : [],
        supersedes: record.supersedes ?? null,
        topicKey: record.topicKey ?? null,
        validUntil: record.validUntil ?? null,
        state: 'active',
        strength: 1,
        createdAt: iso(),
        updatedAt: iso(),
        lastInjectedAt: null,
        deletedAt: null,
      };
      map.set(nodeId, node);
      bump(owner);
      return { nodeId, state: node.state, deduplicated: false, sourceRefs: [...node.sourceRefs] };
    },

    correct({ scope, nodeId, text, sourceRefs } = {}) {
      const owner = requireScope(scope);
      const target = requireNode(owner, nodeId);
      if (target.state === 'deleted') throw new PceError(ERROR_CODES.NOT_FOUND, `记忆已删除：${nodeId}`);
      const written = adapter.write(
        {
          type: target.type,
          canonicalText: text,
          sourceRefs,
          supersedes: nodeId,
          // 纠正保持同一主题，版本链才连得起来。
          topicKey: target.topicKey ?? null,
        },
        { scope: owner },
      );
      target.state = 'superseded';
      target.updatedAt = iso();
      // 纠正 = 撤回旧值：deletionEpoch 也要 +1（DECISIONS §3.5）
      bump(owner, { deletion: true });
      return { previousNodeId: nodeId, ...written };
    },

    forget({ scope, nodeId } = {}) {
      const owner = requireScope(scope);
      const target = requireNode(owner, nodeId);
      target.state = 'deleted';
      target.deletedAt = iso();
      target.updatedAt = iso();
      bump(owner, { deletion: true });
      return { nodeId, state: 'deleted' };
    },

    // ── 读 ────────────────────────────────────────────────────────────────
    search(query, { scope, limit = 20, includeHistorical = false, minScore = 0 } = {}) {
      const owner = requireScope(scope);
      const tokens = tokenize(query);
      // 没有可检索的词就返回空：空查询不能把整库都倒出来。
      if (tokens.length === 0) return { candidates: [], meta: { candidates: 0, degraded: false } };
      const rows = [];
      for (const node of scopeNodes(owner).values()) {
        if (node.state === 'deleted') continue;
        if (!includeHistorical && node.state !== 'active') continue;
        if (includeHistorical && !['active', 'superseded', 'cancelled', 'expired'].includes(node.state)) continue;
        const relevance = score(node, tokens);
        if (relevance <= 0 || relevance < minScore) continue;
        rows.push({
          nodeId: node.nodeId,
          type: node.type,
          state: node.state,
          text: node.text,
          summary: node.summary,
          sourceType: node.sourceType,
          sourceRefs: [...node.sourceRefs],
          createdAt: node.createdAt,
          lastInjectedAt: node.lastInjectedAt,
          relevance,
        });
      }
      rows.sort((a, b) => b.relevance - a.relevance || String(a.createdAt).localeCompare(String(b.createdAt)));
      return { candidates: rows.slice(0, Math.max(0, limit)), meta: { candidates: rows.length, degraded: false } };
    },

    commitUsage({ scope, packageId, injectedIds = [], injectedTokens = 0, usedTokens = null } = {}) {
      const owner = requireScope(scope);
      if (typeof packageId !== 'string' || packageId.length === 0) {
        throw new PceError(ERROR_CODES.INVALID_ARGUMENT, 'packageId 必填');
      }
      if (packages.has(`${owner}\u0000${packageId}`)) return { ok: true, counted: false };
      packages.add(`${owner}\u0000${packageId}`);
      for (const nodeId of injectedIds) {
        const node = scopeNodes(owner).get(nodeId);
        if (!node) continue;
        node.lastInjectedAt = iso();
        node.strength = Math.min(1, node.strength + 0.1);
        node.updatedAt = iso();
      }
      return {
        ok: true,
        counted: true,
        injectedCount: injectedIds.filter((nodeId) => scopeNodes(owner).has(nodeId)).length,
        injectedTokens,
        usedTokens,
      };
    },

    history({ scope, nodeId, topicKey, limit = 20 } = {}) {
      const owner = requireScope(scope);
      if ((nodeId === undefined) === (topicKey === undefined)) {
        throw new PceError(ERROR_CODES.INVALID_ARGUMENT, 'history 需要 nodeId 或 topicKey 二选一');
      }
      let chain = [];
      if (nodeId !== undefined) {
        let current = scopeNodes(owner).get(nodeId);
        if (!current) throw new PceError(ERROR_CODES.NOT_FOUND, `记忆不存在：${nodeId}`);
        chain = [current];
        // 沿 supersedes 反向找旧值
        let cursor = current;
        while (cursor.supersedes) {
          const previous = scopeNodes(owner).get(cursor.supersedes);
          if (!previous) break;
          chain.unshift(previous);
          cursor = previous;
        }
      } else {
        chain = [...scopeNodes(owner).values()].filter((node) => node.topicKey === topicKey);
      }
      const versionsOut = chain
        .slice(0, Math.min(Math.max(limit, 1), 100))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
        .map((node) => ({
          nodeId: node.nodeId,
          state: node.state,
          createdAt: node.createdAt,
          supersedes: node.supersedes ?? null,
          text: node.text,
        }));
      return { topicKey: topicKey ?? null, order: 'asc', versions: versionsOut };
    },

    scopeVersion(scope) {
      const owner = requireScope(scope);
      const record = version(owner);
      return {
        sourceVersion: record.sourceVersion,
        deletionEpoch: record.deletionEpoch,
        updatedAt: record.updatedAt,
      };
    },

    /** 列出记忆（L0 合成用；按 createdAt 正序）。 */
    list({ scope, limit = 200, states = ['active'] } = {}) {
      const owner = requireScope(scope);
      const allowed = Array.isArray(states) && states.length > 0 ? states : ['active'];
      return [...scopeNodes(owner).values()]
        .filter((node) => allowed.includes(node.state))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
        .slice(0, Math.max(0, limit))
        .map((node) => ({
          nodeId: node.nodeId,
          type: node.type,
          state: node.state,
          text: node.text,
          summary: node.summary,
          validUntil: node.validUntil ?? null,
          createdAt: node.createdAt,
        }));
    },

    details({ scope, nodeId } = {}) {
      const owner = requireScope(scope);
      const node = scopeNodes(owner).get(nodeId);
      return node ? clone(node) : null;
    },

    // ── 测试辅助（不属于契约） ────────────────────────────────────────────
    _dump(scope) {
      return [...scopeNodes(requireScope(scope)).values()].map(clone);
    },
    _reset() {
      nodes.clear();
      versions.clear();
      packages.clear();
      seq = 0;
    },
  };

  return adapter;
}
