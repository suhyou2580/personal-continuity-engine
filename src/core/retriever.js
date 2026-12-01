/**
 * Retriever：候选召回（读路径的第一步）。
 *
 * 依据 DECISIONS.md §3.2：
 *   - 只调用 Memory Adapter 的 `search`（纯读，不做注入标记）
 *   - **不决定注入什么**（那是 Composer 的事）
 *   - 后端不可用时**降级为空**，绝不把异常抛给宿主
 */

import { asPceError } from './errors.js';
import { clipText } from './text.js';

export const RETRIEVER_DEFAULTS = Object.freeze({
  limit: 20,
  minRelevance: 0,
  includeHistorical: false,
  previewChars: 200,
});

/** 把适配器返回的候选归一化成 PCE 内部形状（字段稳定、预览截断）。 */
export function normalizeCandidate(candidate, { previewChars = RETRIEVER_DEFAULTS.previewChars } = {}) {
  const text = String(candidate?.summary ?? candidate?.text ?? '').trim();
  return {
    nodeId: String(candidate.nodeId),
    type: String(candidate.type ?? 'fact'),
    state: String(candidate.state ?? 'active'),
    text,
    preview: clipText(text, previewChars),
    sourceType: String(candidate.sourceType ?? 'unknown'),
    sourceRefs: Array.isArray(candidate.sourceRefs) ? [...candidate.sourceRefs] : [],
    createdAt: candidate.createdAt ?? null,
    lastInjectedAt: candidate.lastInjectedAt ?? null,
    relevance: Number.isFinite(candidate.relevance) ? Number(candidate.relevance) : 0,
  };
}

/**
 * @param {object} adapter - Memory Adapter
 * @param {{ scope: string, query: string, limit?: number, minRelevance?: number, includeHistorical?: boolean }} input
 * @returns {Promise<{ candidates: object[], degraded: boolean, error?: object, meta: object }>}
 */
export async function retrieveCandidates(adapter, input = {}) {
  const {
    scope,
    query,
    limit = RETRIEVER_DEFAULTS.limit,
    minRelevance = RETRIEVER_DEFAULTS.minRelevance,
    includeHistorical = RETRIEVER_DEFAULTS.includeHistorical,
  } = input;

  try {
    const result = await adapter.search(query, { scope, limit, includeHistorical });
    const candidates = (result?.candidates ?? [])
      .filter((candidate) => typeof candidate?.nodeId === 'string' && candidate.nodeId.length > 0)
      .map((candidate) => normalizeCandidate(candidate))
      .filter((candidate) => candidate.relevance >= minRelevance)
      .sort((a, b) => b.relevance - a.relevance
        || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
    return {
      candidates,
      degraded: Boolean(result?.meta?.degraded),
      meta: {
        candidates: Number(result?.meta?.candidates ?? candidates.length),
        returned: candidates.length,
      },
    };
  } catch (error) {
    // 记忆后端不可用 = 本轮"没有记忆"；不能拖垮回复。
    return {
      candidates: [],
      degraded: true,
      error: asPceError(error),
      meta: { candidates: 0, returned: 0 },
    };
  }
}
