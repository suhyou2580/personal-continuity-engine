/**
 * L0 缓存的持久化存储（DECISIONS.md §4.1：缓存放宿主 storageDomain，不建 PCE 自己的数据库）。
 *
 * 宿主 storageDomain 的 `domain.table(name)` 返回一个 KvTable：
 *   get(key) / entries() / put(key, value) / delete(key) / update(...)
 * 这里把它适配成 identity 需要的同步 KV（get/put/delete）。
 *
 * 语义：
 *   - `get` 同步：先看内存镜像，再查 table（KvTable.get 本身是同步的）
 *   - `put` 同步返回、异步落盘：L0 是派生数据，进程崩溃丢最后一次写是可接受边界
 *   - 落盘失败**不抛**（缓存写失败不能影响注入决策）
 */

function defaultClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * @param {{
 *   table: { get: Function, put: Function, delete?: Function },  // storageDomain 的 KvTable
 *   clone?: (value: object) => object,
 * }} options
 */
export function createTableStore(options = {}) {
  const table = options.table;
  if (!table || typeof table.get !== 'function' || typeof table.put !== 'function') {
    throw new Error('createTableStore 需要 storageDomain 的 KvTable（至少 get / put）');
  }
  const clone = options.clone ?? defaultClone;
  const mirror = new Map();

  function persist(scope, value) {
    // 先写内存镜像，再异步落盘；失败静默（派生缓存不影响主链路）。
    try {
      Promise.resolve(table.put(scope, value)).catch(() => {});
    } catch {
      /* 同步 throw 也不影响调用方 */
    }
  }

  return {
    get(scope) {
      if (mirror.has(scope)) return clone(mirror.get(scope));
      try {
        const stored = table.get(scope);
        if (stored !== undefined && stored !== null) {
          mirror.set(scope, stored);
          return clone(stored);
        }
      } catch {
        /* 读失败当作缓存未命中：会触发重算，而不是报错 */
      }
      return null;
    },
    put(scope, record) {
      const value = clone(record);
      mirror.set(scope, value);
      persist(scope, value);
      return record;
    },
    delete(scope) {
      mirror.delete(scope);
      try {
        Promise.resolve(table.delete?.(scope)).catch(() => {});
      } catch {
        /* ignore */
      }
      return true;
    },
    size() {
      return mirror.size;
    },
  };
}
