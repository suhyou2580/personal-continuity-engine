/**
 * PCE 核心的稳定错误码。
 *
 * 适配器（Memory Adapter）与 Host Adapter 对外只暴露这些码；
 * 底层实现（引擎 / 宿主）的具体错误在内部转换，不泄漏给上层。
 */
export const ERROR_CODES = Object.freeze({
  /** 参数不合法（如 history 同时传 nodeId 与 topicKey）。 */
  INVALID_ARGUMENT: 'invalid_argument',
  /** 跨 scope 访问被拒绝（按 id 操作别人的记忆）。 */
  SCOPE_MISMATCH: 'scope_mismatch',
  /** 记忆或来源不存在。 */
  NOT_FOUND: 'not_found',
  /** 来源指针存在，但宿主无法提供原始证据。 */
  SOURCE_UNAVAILABLE: 'source_unavailable',
  /** 来源已被删除。 */
  SOURCE_DELETED: 'source_deleted',
  /** 适配器后端不可用（降级为"无记忆"，不得抛给宿主）。 */
  BACKEND_UNAVAILABLE: 'backend_unavailable',
});

export class PceError extends Error {
  /**
   * @param {string} code - ERROR_CODES 之一
   * @param {string} message
   * @param {object} [detail]
   */
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = 'PceError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

/** 把一个普通错误包装成 PceError（保留 cause）。 */
export function asPceError(error, code = ERROR_CODES.BACKEND_UNAVAILABLE) {
  if (error instanceof PceError) return error;
  const wrapped = new PceError(code, String(error?.message ?? error));
  wrapped.cause = error;
  return wrapped;
}
