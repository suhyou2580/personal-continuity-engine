/**
 * 测试用 identity store 工厂（模拟宿主通过 identityStoreModule 提供的持久化 store）。
 * 记录每次 put 到 `options.sink`，方便断言"L0 确实写进了宿主提供的存储"。
 */
export function createStore(options = {}) {
  const map = new Map();
  const sink = Array.isArray(options.sink) ? options.sink : null;
  return {
    get(scope) {
      return map.get(scope) ?? null;
    },
    put(scope, record) {
      map.set(scope, record);
      if (sink) sink.push({ scope, record });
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

export default createStore;
