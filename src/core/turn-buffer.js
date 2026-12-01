/**
 * Turn Buffer：按 `(sessionId, turnId)` 索引的本轮消息缓冲。
 *
 * 依据 DECISIONS.md §2.3 / §2.5：
 *   - **仅内存**，不持久化（崩溃丢失可接受）
 *   - 同一 turn 的多个 step 追加而不是覆盖
 *   - 按消息 ID 去重、保持顺序
 *   - 有界：轮次数 / 每轮消息数 / 总字节数 / TTL，LRU 淘汰
 *
 * 宿主侧约束（附录 A-10）：`turn/end` 监听器在 `session.append` 内部同步调用，
 * 因此本模块的所有方法都必须是**同步、O(1) 或 O(n=本轮消息数)** 的轻量操作。
 */

const DEFAULT_LIMITS = Object.freeze({
  maxTurns: 8,
  maxMessages: 32,
  maxBytes: 256 * 1024,
  ttlMs: 10 * 60 * 1000,
});

function messageBytes(message) {
  try {
    return Buffer.byteLength(JSON.stringify(message ?? null), 'utf8');
  } catch {
    return 0;
  }
}

function messageKey(message, index) {
  if (message && typeof message.id === 'string' && message.id.length > 0) return `id:${message.id}`;
  // 没有 id 的消息（宿主测试替身常见）：用内容哈希退化标识，避免同步 IO。
  return `idx:${index}:${messageBytes(message)}:${String(message?.role ?? '')}`;
}

/**
 * @param {{ maxTurns?: number, maxMessages?: number, maxBytes?: number, ttlMs?: number, now?: () => number }} [options]
 */
export function createTurnBuffer(options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options };
  const now = options.now ?? (() => Date.now());
  /** @type {Map<string, Map<number, { messages: Array, keys: Set<string>, bytes: number, updatedAt: number }>>} */
  const sessions = new Map();
  let dropped = { turns: 0, messages: 0, bytes: 0 };

  function sessionMap(sessionId) {
    let turns = sessions.get(sessionId);
    if (!turns) {
      turns = new Map();
      sessions.set(sessionId, turns);
    }
    return turns;
  }

  function evictOldestTurn(sessionId) {
    const turns = sessions.get(sessionId);
    if (!turns || turns.size === 0) return false;
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [turnId, entry] of turns) {
      if (entry.updatedAt < oldestAt) {
        oldestAt = entry.updatedAt;
        oldestKey = turnId;
      }
    }
    if (oldestKey === null) return false;
    turns.delete(oldestKey);
    dropped.turns += 1;
    return true;
  }

  const api = {
    /** turn/start：初始化本轮缓冲（重复 start 不清空，避免按 step 重建时丢消息）。 */
    start(sessionId, turnId) {
      const turns = sessionMap(sessionId);
      if (!turns.has(turnId)) {
        turns.set(turnId, { messages: [], keys: new Set(), bytes: 0, updatedAt: now() });
      }
      while (turns.size > limits.maxTurns) evictOldestTurn(sessionId);
      return api;
    },

    /**
     * pre-step：追加一条消息（同轮多 step 追加；按 id 去重）。
     * @returns {boolean} 是否真的写入
     */
    append(sessionId, turnId, message) {
      const turns = sessionMap(sessionId);
      const entry = turns.get(turnId) ?? { messages: [], keys: new Set(), bytes: 0, updatedAt: now() };
      turns.set(turnId, entry);
      while (turns.size > limits.maxTurns) evictOldestTurn(sessionId);

      const key = messageKey(message, entry.messages.length);
      if (entry.keys.has(key)) return false;
      if (entry.messages.length >= limits.maxMessages) {
        dropped.messages += 1;
        return false;
      }
      const bytes = messageBytes(message);
      if (entry.bytes + bytes > limits.maxBytes) {
        dropped.bytes += 1;
        return false;
      }
      entry.messages.push(message);
      entry.keys.add(key);
      entry.bytes += bytes;
      entry.updatedAt = now();
      return true;
    },

    /** 只读快照（不消耗）。 */
    snapshot(sessionId, turnId) {
      const entry = sessions.get(sessionId)?.get(turnId);
      if (!entry) return null;
      return { messages: [...entry.messages], bytes: entry.bytes };
    },

    /** turn/end：取走快照并删除该轮。 */
    take(sessionId, turnId) {
      const turns = sessions.get(sessionId);
      const entry = turns?.get(turnId);
      if (!entry) return null;
      turns.delete(turnId);
      if (turns.size === 0) sessions.delete(sessionId);
      return { messages: [...entry.messages], bytes: entry.bytes };
    },

    /** 异常/中断兜底：直接丢弃。 */
    clear(sessionId, turnId) {
      const turns = sessions.get(sessionId);
      if (!turns) return false;
      const removed = turns.delete(turnId);
      if (turns.size === 0) sessions.delete(sessionId);
      return removed;
    },

    /** 清理超过 TTL 的轮次（建议在 turn/start 或定时器中调用）。 */
    sweep() {
      const at = now();
      let removed = 0;
      for (const [sessionId, turns] of sessions) {
        for (const [turnId, entry] of turns) {
          if (at - entry.updatedAt >= limits.ttlMs) {
            turns.delete(turnId);
            removed += 1;
          }
        }
        if (turns.size === 0) sessions.delete(sessionId);
      }
      return removed;
    },

    /** 可观测性（日志/指标用，不含消息正文）。 */
    stats() {
      let turns = 0;
      let messages = 0;
      let bytes = 0;
      for (const map of sessions.values()) {
        turns += map.size;
        for (const entry of map.values()) {
          messages += entry.messages.length;
          bytes += entry.bytes;
        }
      }
      return { sessions: sessions.size, turns, messages, bytes, dropped: { ...dropped } };
    },

    limits: { ...limits },
  };

  return api;
}

export const TURN_BUFFER_LIMITS = DEFAULT_LIMITS;
