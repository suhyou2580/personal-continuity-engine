/**
 * 项目 / 决策脉络视图（DECISIONS.md §5.3 知识分型）。
 *
 * 只读：不写记忆、不做 LLM 合成、不改变任何状态。
 * 数据来源是引擎的 topic_key 版本链（adapter.history）+ 单条详情（adapter.details）。
 *
 * 为什么需要它：L0 是"身份摘要"，回答"我是谁"；项目/决策要回答
 * "这件事现在怎么样了、之前怎么定的、为什么改的"——这是版本链，不是摘要。
 */

import { PceError, ERROR_CODES } from './errors.js';

function toVersion(version) {
  return {
    nodeId: version.nodeId,
    state: version.state,
    createdAt: version.createdAt ?? null,
    supersedes: version.supersedes ?? null,
    preview: version.preview ?? null,
  };
}

/**
 * @param {{ adapter: object }} options
 */
export function createProjectTracker({ adapter } = {}) {
  if (!adapter) throw new PceError(ERROR_CODES.INVALID_ARGUMENT, 'createProjectTracker 需要 adapter');

  const tracker = {
    /**
     * 某主题的完整脉络。
     * @returns {Promise<{topicKey: string|null, empty: boolean, current: object|null, versions: object[], decisions: object[], totalVersions: number}>}
     */
    async timeline({ scope, topicKey, limit = 20 } = {}) {
      if (!topicKey) throw new PceError(ERROR_CODES.INVALID_ARGUMENT, 'timeline 需要 topicKey');
      const chain = await adapter.history({ scope, topicKey, limit });
      const versions = (chain?.versions ?? []).map(toVersion);
      const active = [...versions].reverse().find((item) => item.state === 'active') ?? null;
      const head = active ?? versions[versions.length - 1] ?? null;
      const detail = head ? await adapter.details({ scope, nodeId: head.nodeId }) : null;
      return {
        topicKey,
        empty: versions.length === 0,
        current: detail
          ? {
            nodeId: detail.nodeId,
            text: detail.text ?? detail.summary ?? '',
            state: detail.state,
            updatedAt: detail.createdAt ?? null,
          }
          : null,
        versions: versions.map((item) => ({ ...item, isCurrent: item.nodeId === head?.nodeId })),
        // 非 active 的版本 = 做过的决定/放弃的方案，按时间正序保留。
        decisions: versions
          .filter((item) => item.state !== 'active')
          .map((item) => ({ nodeId: item.nodeId, state: item.state, createdAt: item.createdAt, preview: item.preview })),
        totalVersions: versions.length,
      };
    },

    /** 从某条记忆反查它所在主题的脉络。 */
    async timelineForNode({ scope, nodeId, limit = 20 } = {}) {
      if (!nodeId) throw new PceError(ERROR_CODES.INVALID_ARGUMENT, 'timelineForNode 需要 nodeId');
      const detail = await adapter.details({ scope, nodeId });
      if (!detail) throw new PceError(ERROR_CODES.NOT_FOUND, `记忆不存在：${nodeId}`);
      if (!detail.topicKey) {
        return {
          topicKey: null,
          empty: false,
          current: { nodeId: detail.nodeId, text: detail.text ?? '', state: detail.state, updatedAt: detail.createdAt ?? null },
          versions: [{ nodeId: detail.nodeId, state: detail.state, createdAt: detail.createdAt ?? null, supersedes: null, preview: detail.text ?? '', isCurrent: true }],
          decisions: [],
          totalVersions: 1,
        };
      }
      return tracker.timeline({ scope, topicKey: detail.topicKey, limit });
    },

    /**
     * 按一次查询找相关主题，并给出每个主题的脉络。
     * 用途：用户问"成都那事怎么样了"时，除了记忆条目，还能拿到"改过几次、最后怎么定"。
     */
    async afterQuery({ scope, query, limit = 10, maxTopics = 5 } = {}) {
      const found = await adapter.search(String(query ?? ''), { scope, limit });
      const topics = new Map();
      for (const candidate of found?.candidates ?? []) {
        if (topics.size >= maxTopics) break;
        const detail = await adapter.details({ scope, nodeId: candidate.nodeId });
        const topicKey = detail?.topicKey ?? null;
        if (!topicKey || topics.has(topicKey)) continue;
        topics.set(topicKey, await tracker.timeline({ scope, topicKey, limit }));
      }
      return [...topics.entries()].map(([topicKey, timeline]) => ({ topicKey, timeline }));
    },
  };

  return tracker;
}
