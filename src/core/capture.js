/**
 * 捕获链路（DECISIONS.md §2.5 / §2.5.2 / §6）。
 *
 * 分三段，职责互不重叠：
 *   1. `planCapture()`：拿本轮消息 + Cheap Gate 结论，决定 skip / direct / queue
 *   2. `captureTurnEnd()`：turn/end 的收尾动作（组装候选 → 入队），宿主不 await
 *   3. `createCaptureQueue()`：Pending Queue 的状态机与持久化重试
 *
 * 队列状态机：`pending → persisted → extracting → done | failed`
 *   - 写入 resolve 之前**不算**入队成功（候选仍是 pending）
 *   - 写入失败按指数退避重试（默认 3 次），仍失败则记 failed 并计入统计，绝不静默丢弃
 *   - 进程重启后从存储读回 persisted 候选继续处理
 */

import { cheapGate } from './cheap-gate.js';
import { inspectUserTurn } from './envelope.js';

export const CAPTURE_STATUS = Object.freeze({
  PENDING: 'pending',
  PERSISTED: 'persisted',
  EXTRACTING: 'extracting',
  DONE: 'done',
  FAILED: 'failed',
});

export const CAPTURE_ROUTE = Object.freeze({
  SKIP: 'skip',
  DIRECT: 'direct',
  QUEUE: 'queue',
});

const DEFAULT_MAX_ATTEMPTS = 3;

/** 幂等键：同一 (session, turn) 只会产生一个候选。 */
export const captureIdOf = (sessionId, turnId) => `c:${String(sessionId)}:${String(turnId)}`;

/**
 * 决定本轮该如何捕获。
 * @param {{ sessionId: string|number, turnId: string|number, messages: object[], query?: string, gate?: object, now?: () => Date }} input
 * @returns {{ route: 'skip'|'direct'|'queue', gate: object, candidate: object|null }}
 */
export function planCapture(input = {}) {
  const gate = input.gate ?? cheapGate(input.query ?? '');
  const candidate = buildCandidate(input, gate);
  if (!candidate || !gate.mayCapture) {
    return { route: CAPTURE_ROUTE.SKIP, gate, candidate: null };
  }
  if (gate.direct) return { route: CAPTURE_ROUTE.DIRECT, gate, candidate };
  return { route: CAPTURE_ROUTE.QUEUE, gate, candidate };
}

function buildCandidate(input, gate) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  if (messages.length === 0) return null;
  if (input.sessionId === undefined || input.turnId === undefined) return null;
  const now = input.now ?? (() => new Date());
  const inspected = inspectUserTurn(messages);
  return {
    captureId: captureIdOf(input.sessionId, input.turnId),
    sessionId: String(input.sessionId),
    turnId: String(input.turnId),
    occurredAt: new Date(now()).toISOString(),
    // 只保留 JSON 可序列化字段；正文由批处理阶段抽取，不在这里加工。
    messages: messages.map((message) => ({
      id: message?.id ?? null,
      role: message?.role ?? 'user',
      content: Array.isArray(message?.content) ? message.content : [],
      source: message?.source ?? null,
    })),
    query: String(input.query ?? '').slice(0, 500),
    // 1B：候选必须记住它属于哪个 scope，批处理抽取写库时按它落库（不猜）。
    scope: typeof input.scope === 'string' && input.scope.length > 0 ? input.scope : null,
    // 1A：桥接快照的可信消息 id → 将来写记忆时的 source_refs（最多 5 条）。
    sourceRefs: (inspected.envelope?.messageIds ?? []).slice(-5).map((id) => `qq:msg:${id}`),
    signals: [...(gate?.signals ?? [])],
    direct: Boolean(gate?.direct),
    status: CAPTURE_STATUS.PENDING,
  };
}

/**
 * 内存队列存储（参考实现）。
 * 语义与真实 storageDomain 对齐：**put resolve 即视为已持久**。
 */
export function createMemoryQueueStore() {
  /** @type {Map<string, object>} */
  const items = new Map();
  return {
    async put(candidate) {
      // 状态由调用方决定（enqueue 传 persisted、drain 传 extracting）；存储不擅自改写。
      items.set(candidate.captureId, { ...candidate });
      return { ok: true };
    },
    async get(captureId) {
      const found = items.get(captureId);
      return found ? { ...found } : null;
    },
    async list() {
      return [...items.values()].map((item) => ({ ...item }));
    },
    async delete(captureId) {
      return items.delete(captureId);
    },
    async count() {
      return items.size;
    },
    _items: items,
  };
}

/** 一个总在失败的存储，用于验证"失败可见、不静默"。 */
export function createFailingQueueStore({ failures = Infinity } = {}) {
  let attempts = 0;
  return {
    async put() {
      attempts += 1;
      if (attempts <= failures) throw new Error('storage unavailable');
      return { ok: true };
    },
    async get() {
      return null;
    },
    async list() {
      return [];
    },
    async delete() {
      return false;
    },
    async count() {
      return 0;
    },
    get attempts() {
      return attempts;
    },
  };
}

/**
 * Pending Queue：状态机 + 写入重试 + 可观测性。
 * @param {{ store: object, maxAttempts?: number, now?: () => Date }} options
 */
export function createCaptureQueue(options = {}) {
  const store = options.store ?? createMemoryQueueStore();
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const now = options.now ?? (() => new Date());
  const counters = { enqueued: 0, deduplicated: 0, persisted: 0, writeFailed: 0, done: 0, failed: 0 };
  /** @type {Map<string, object>} 抽取失败/写失败的候选（保留以便排查，不静默） */
  const failed = new Map();

  const api = {
    /**
     * 入队：立即发起持久化（调用方在 turn/end 里 `void queue.enqueue(...)` 即可）。
     * @returns {Promise<{ ok: boolean, status: string, attempts: number, deduplicated?: boolean, error?: Error }>}
     */
    async enqueue(candidate) {
      if (!candidate?.captureId) throw new Error('enqueue 需要带 captureId 的候选');
      const existing = await store.get(candidate.captureId);
      if (existing && existing.status !== CAPTURE_STATUS.FAILED) {
        counters.deduplicated += 1;
        return { ok: true, status: existing.status, attempts: 0, deduplicated: true };
      }

      let lastError = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          await store.put({ ...candidate, status: CAPTURE_STATUS.PERSISTED });
          counters.enqueued += 1;
          counters.persisted += 1;
          return { ok: true, status: CAPTURE_STATUS.PERSISTED, attempts: attempt };
        } catch (error) {
          lastError = error;
          // 指数退避（0/10/40ms 量级），只为测试可预期，不阻塞宿主（调用方不 await）。
          if (attempt < maxAttempts) await new Promise((resolve) => setTimeout(resolve, 5 * attempt * attempt));
        }
      }
      counters.writeFailed += 1;
      failed.set(candidate.captureId, { ...candidate, status: CAPTURE_STATUS.FAILED, reason: 'queue_write_failed', error: String(lastError?.message ?? lastError) });
      return { ok: false, status: CAPTURE_STATUS.FAILED, attempts: maxAttempts, error: lastError };
    },

    /** 批处理：取走 persisted 候选并标记 extracting。 */
    async drain(limit = 10) {
      const all = await store.list();
      const ready = all
        .filter((item) => item.status === CAPTURE_STATUS.PERSISTED || item.status === CAPTURE_STATUS.PENDING)
        .sort((a, b) => String(a.occurredAt).localeCompare(String(b.occurredAt)))
        .slice(0, Math.max(0, limit));
      for (const item of ready) {
        item.status = CAPTURE_STATUS.EXTRACTING;
        await store.put(item).catch(() => {});
      }
      return ready;
    },

    /** 抽取成功：移出队列。 */
    async complete(captureId) {
      counters.done += 1;
      await store.delete(captureId);
      return { ok: true };
    },

    /** 抽取失败：保留在 failed 里，等人工/重试处理。 */
    async failExtraction(captureId, reason = 'extract_failed') {
      counters.failed += 1;
      const existing = (await store.get(captureId)) ?? { captureId };
      await store.delete(captureId).catch(() => {});
      failed.set(captureId, { ...existing, status: CAPTURE_STATUS.FAILED, reason, at: new Date(now()).toISOString() });
      return { ok: true };
    },

    /** 进程重启后：把仍持久化的候选读回来（未完成落盘的候选已丢失，属可接受边界）。 */
    async recover() {
      const all = await store.list();
      return all.filter((item) => item.status !== CAPTURE_STATUS.DONE);
    },

    failedItems() {
      return [...failed.values()];
    },

    stats() {
      return { ...counters, failedRetained: failed.size };
    },

    store,
  };

  return api;
}

/**
 * turn/end 的收尾：取 Buffer 快照 → 过 Gate → 入队。
 * **宿主调用时不要 await**（DECISIONS §2.5.1）：`void captureTurnEnd({...}).catch(() => {})`
 * @returns {Promise<{ route: string, enqueued: boolean, captureId?: string }>}
 */
export async function captureTurnEnd(input = {}) {
  const { buffer, queue, sessionId, turnId, query, now, gate, scope } = input;
  if (!queue) throw new Error('captureTurnEnd 需要 queue');
  const snapshot = buffer?.take?.(sessionId, turnId) ?? null;
  if (!snapshot || snapshot.messages.length === 0) {
    return { route: CAPTURE_ROUTE.SKIP, enqueued: false, reason: 'no_buffer' };
  }
  const plan = planCapture({ sessionId, turnId, messages: snapshot.messages, query: query ?? '', gate, now, scope });
  if (plan.route !== CAPTURE_ROUTE.QUEUE) {
    return { route: plan.route, enqueued: false, reason: plan.gate.reason };
  }
  const result = await queue.enqueue(plan.candidate);
  return { route: plan.route, enqueued: result.ok, captureId: plan.candidate.captureId };
}
