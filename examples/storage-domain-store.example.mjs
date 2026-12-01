/**
 * 宿主侧示例：把 storageDomain 的域表接给 PCE 的 L0 缓存。
 *
 * 用法（宿主在 cordis patch 里用 `!!js` 打开域后传入）：
 *
 *   const domain = await ctx.get('storageDomain').open(myDomainSpec);
 *   ctx.effect(() => () => domain.close());
 *
 *   // 然后把 domain 交给 PCE：
 *   config.identityStoreModule = './examples/storage-domain-store.example.mjs';
 *   config.identityStoreOptions = { domain };
 *
 * 注意：
 *   - PCE 不依赖 zod，也不自己建库；DomainSpec（含 zod schema）由宿主负责声明。
 *   - 本文件用 `domain.table('l0')` 的 duck-typed 接口（get/put/delete），
 *     与 storageDomain 的 KvTable 兼容；不需要 PCE 引入任何依赖。
 */

import { createTableStore } from '../src/adapters/table-store.js';

export function createStore(options = {}) {
  const domain = options.domain;
  if (!domain || typeof domain.table !== 'function') {
    throw new Error('createStore 需要已打开的 storageDomain 域（提供 table()）');
  }
  return createTableStore({ table: domain.table(options.table ?? 'l0') });
}

export default createStore;
