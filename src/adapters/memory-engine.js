/**
 * 真实 Memory Engine 的 Adapter 实现（PCE ↔ engine service）。
 *
 * 只做四件事：
 *   1. 字段映射：engine 的 snake_case ↔ PCE 的 camelCase
 *   2. 错误归一：engine 返回 `{ok:false,error}` 或抛错 → PceError(code)
 *   3. scope 透传：PCE 的 scope 原样传到 engine 的每个调用
 *   4. 契约形状：实现 memory-adapter.js 里的 MEMORY_ADAPTER_METHODS
 *
 * 不碰 engine 内部表、不复制 engine 的检索/落库逻辑。
 *
 * 用法（宿主侧）：
 *   const service = createMemoryService({ config: { databasePath, defaultScope } });
 *   const adapter = createEngineAdapter({ service });
 */

import { PceError, ERROR_CODES } from '../core/errors.js';

const ENGINE_ERROR_MAP = Object.freeze({
  not_found: ERROR_CODES.NOT_FOUND,
  node_deleted: ERROR_CODES.NOT_FOUND,
  invalid_argument: ERROR_CODES.INVALID_ARGUMENT,
  empty_content: ERROR_CODES.INVALID_ARGUMENT,
  invalid_memory_type: ERROR_CODES.INVALID_ARGUMENT,
  invalid_payload: ERROR_CODES.INVALID_ARGUMENT,
  confirmed_must_be_boolean: ERROR_CODES.INVALID_ARGUMENT,
  not_pending: ERROR_CODES.INVALID_ARGUMENT,
  scope_mismatch: ERROR_CODES.SCOPE_MISMATCH,
});

function toPceError(result, fallback = ERROR_CODES.BACKEND_UNAVAILABLE) {
  const code = ENGINE_ERROR_MAP[result?.error] ?? fallback;
  const message = result?.message ?? `engine 调用失败：${result?.error ?? 'unknown'}`;
  const error = new PceError(code, String(message));
  if (result?.error) error.detail = { engine_error: result.error };
  return error;
}

function mapCandidate(candidate) {
  return {
    nodeId: candidate.node_id,
    type: candidate.memory_type,
    state: candidate.state,
    text: String(candidate.summary ?? ''),
    preview: String(candidate.summary ?? ''),
    sourceType: candidate.source_type,
    // engine 的 search 不返回来源列表（要看来源用 details）；这里先给空数组，避免多一次查询。
    sourceRefs: [],
    createdAt: candidate.created_at ?? null,
    lastInjectedAt: candidate.last_recalled_at ?? null,
    relevance: Number(candidate.relevance ?? 0),
    score: Number(candidate.score ?? 0),
  };
}

function mapDetail(detail) {
  if (!detail) return null;
  return {
    nodeId: detail.node_id,
    type: detail.memory_type,
    state: detail.state,
    topicKey: detail.topic_key ?? null,
    text: detail.canonical_text ?? detail.summary ?? '',
    summary: detail.summary ?? '',
    sourceType: detail.source_type,
    sourceRefs: (detail.sources ?? []).map((item) => item.source_id),
    createdAt: detail.created_at ?? null,
    lastInjectedAt: detail.last_recalled_at ?? null,
    strength: Number(detail.strength_base ?? 1),
    sensitivity: detail.sensitivity,
    payload: detail.payload ?? null,
  };
}

/** 把 engine 的 history 结果映射成 PCE 契约形状。 */
function mapHistory(result) {
  return {
    topicKey: result.topic_key ?? null,
    order: result.order ?? 'asc',
    versions: (result.versions ?? []).map((item) => ({
      nodeId: item.node_id,
      state: item.state,
      createdAt: item.created_at,
      supersedes: item.supersedes ?? null,
      preview: item.canonical_preview ?? null,
    })),
  };
}

/**
 * @param {{ service: object, now?: () => Date }} options
 */
export function createEngineAdapter(options = {}) {
  const service = options.service;
  if (!service || typeof service.search !== 'function' || typeof service.commitUsage !== 'function') {
    throw new PceError(
      ERROR_CODES.INVALID_ARGUMENT,
      'createEngineAdapter 需要支持 search / commitUsage 的 engine service（anchor-memory >= 1.4.0）',
    );
  }

  return {
    // 暴露给宿主做生命周期管理（关连接/测试清理）；业务代码不应绕过契约直接用它。
    service,

    async search(query, { scope, limit, includeHistorical = false } = {}) {
      const result = service.search(String(query ?? ''), { scope, limit, includeHistorical });
      if (!result?.ok) throw toPceError(result, ERROR_CODES.BACKEND_UNAVAILABLE);
      return {
        candidates: (result.candidates ?? []).map(mapCandidate),
        meta: {
          candidates: Number(result.meta?.candidates ?? result.candidates?.length ?? 0),
          returned: (result.candidates ?? []).length,
          degraded: Boolean(result.meta?.fts_degraded),
        },
      };
    },

    async commitUsage({ scope, packageId, injectedIds = [], injectedTokens = 0, usedTokens } = {}) {
      const result = service.commitUsage({ packageId, injectedIds, injectedTokens, usedTokens }, { scope });
      if (!result?.ok) {
        // commit 失败不抛：pipeline 会把 ok:false 原样返回给宿主（不影响回复）。
        return { ok: false, error: toPceError(result, ERROR_CODES.BACKEND_UNAVAILABLE).code };
      }
      return { ok: true, counted: result.counted === true, injected: result.injected ?? 0 };
    },

    async history({ scope, nodeId, topicKey, limit } = {}) {
      const input = nodeId !== undefined ? { nodeId, limit } : { topicKey, limit };
      const result = service.history(input, { scope });
      if (!result?.ok) throw toPceError(result, ERROR_CODES.NOT_FOUND);
      return mapHistory(result);
    },

    async scopeVersion(scope) {
      const result = service.scopeVersion({ scope });
      return {
        sourceVersion: Number(result?.source_version ?? 0),
        deletionEpoch: Number(result?.deletion_epoch ?? 0),
        updatedAt: result?.updated_at ?? null,
      };
    },

    /** 列出记忆（L0 合成用）：只做字段映射，过滤留给调用方。 */
    async list({ scope, limit = 200, states = ['active'] } = {}) {
      const filter = { limit };
      if (Array.isArray(states) && states.length === 1) filter.state = states[0];
      const result = service.list(filter, { scope });
      if (result?.ok === false) throw toPceError(result, ERROR_CODES.BACKEND_UNAVAILABLE);
      const rows = result?.memories ?? [];
      return rows
        .filter((row) => !Array.isArray(states) || states.includes(row.state))
        .map((row) => ({
          nodeId: row.node_id,
          type: row.memory_type,
          state: row.state,
          text: String(row.summary ?? ''),
          summary: String(row.summary ?? ''),
          validUntil: row.valid_until ?? null,
          createdAt: row.created_at ?? null,
        }));
    },

    async write(record = {}, { scope } = {}) {
      const result = service.writeStructured({
        memoryType: record.type ?? 'fact',
        tier: record.tier,
        state: record.state,
        sourceType: record.sourceType ?? 'imported',
        sourceRef: record.sourceRef,
        sourceRefs: record.sourceRefs,
        canonicalText: record.text,
        summary: record.summary,
        payload: record.payload,
        confidence: record.confidence,
        validFrom: record.validFrom,
        validUntil: record.validUntil,
      }, { scope });
      if (!result?.ok) throw toPceError(result, ERROR_CODES.BACKEND_UNAVAILABLE);
      return {
        nodeId: result.node_id,
        state: result.state,
        deduplicated: result.deduplicated === true,
        sourceRefs: record.sourceRefs ?? [],
      };
    },

    async correct({ scope, nodeId, text } = {}) {
      const result = service.correct({ nodeId, text }, { scope });
      if (!result?.ok) throw toPceError(result, ERROR_CODES.NOT_FOUND);
      return { previousNodeId: result.supersededNodeId, nodeId: result.newNodeId };
    },

    async forget({ scope, nodeId } = {}) {
      const result = service.forget({ nodeId }, { scope });
      if (!result?.ok) throw toPceError(result, ERROR_CODES.NOT_FOUND);
      return { nodeId: result.nodeId ?? nodeId, state: result.state };
    },

    async details({ scope, nodeId } = {}) {
      const result = service.detail(nodeId, { scope });
      return result?.ok ? mapDetail(result.memory) : null;
    },
  };
}

/**
 * 便捷加载器：从本地 engine 目录动态导入 service.js 并建实例。
 * 供测试与"同机部署"场景使用；不写死路径。
 *
 * @param {{ engineDir: string, databasePath: string, defaultScope: string }} options
 */
export async function loadEngineService({ engineDir, databasePath, defaultScope = 'qq:owner' }) {
  const { pathToFileURL } = await import('node:url');
  const path = await import('node:path');
  const entry = path.resolve(engineDir, 'src', 'service.js');
  const module = await import(pathToFileURL(entry).href);
  if (typeof module.createMemoryService !== 'function') {
    throw new PceError(ERROR_CODES.INVALID_ARGUMENT, `${entry} 没有导出 createMemoryService`);
  }
  return module.createMemoryService({ config: { databasePath, defaultScope } });
}
