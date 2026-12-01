/**
 * 测试用 queue store 工厂（模拟宿主通过 queueStoreModule 提供的持久化队列）。
 * 记录每次 put 到 `options.sink`，便于断言"候选确实写进了宿主存储"。
 */
export function createStore(options = {}) {
  const map = new Map();
  const sink = Array.isArray(options.sink) ? options.sink : null;
  return {
    async get(captureId) {
      return map.get(captureId) ?? null;
    },
    async put(candidate) {
      map.set(candidate.captureId, candidate);
      if (sink) sink.push(candidate);
      return candidate;
    },
    async delete(captureId) {
      return map.delete(captureId);
    },
    async list() {
      return [...map.values()];
    },
  };
}

export default createStore;
