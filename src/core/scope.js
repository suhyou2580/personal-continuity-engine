/**
 * scope 约定与解析（DECISIONS.md §8 阶段 1B）。
 *
 * 目标：**同一个引擎、按用户隔离**，且隔离是"结构上成立"，不是靠调用方自觉。
 *
 * 约定（与引擎的 owner_scope 字符集一致：字母数字与 `_ : . -`，1~128 字符）：
 *   - 私聊/单用户：`qq:user:<id>`
 *   - 群聊：        `qq:group:<id>`
 *   - 其它：        `qq:owner`（默认；兼容旧配置）
 *
 * 两种策略：
 *   - `fixed`：所有轮次用配置的 scope（默认，最保守）
 *   - `sender`：从桥接快照的 senderIds 推导 `qq:user:<id>`；
 *     **只有恰好一个发送者时才推导**，否则退回 fixed（混群/多人群聊不猜）
 */

export const SCOPE_PATTERN = /^[A-Za-z0-9_:.-]{1,128}$/;

export const SCOPE_DEFAULTS = Object.freeze({
  scope: 'qq:owner',
  scopeStrategy: 'fixed',
});

/** 去掉非法字符，避免拼出引擎拒收的 scope。 */
export function sanitizeScopeId(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_:.-]/g, '').slice(0, 100);
}

export function userScope(id) {
  const clean = sanitizeScopeId(id);
  if (clean.length === 0) throw new Error('userScope 需要非空的用户标识');
  return `qq:user:${clean}`;
}

export function groupScope(id) {
  const clean = sanitizeScopeId(id);
  if (clean.length === 0) throw new Error('groupScope 需要非空的群标识');
  return `qq:group:${clean}`;
}

export function isValidScope(scope) {
  return typeof scope === 'string' && SCOPE_PATTERN.test(scope);
}

/** 解析 scope，解析不出返回 null（不抛错：它常用于诊断/日志）。 */
export function parseScope(scope) {
  const value = String(scope ?? '');
  if (!isValidScope(value)) return null;
  const match = /^qq:(user|group):(.+)$/.exec(value);
  if (!match) return { kind: 'other', id: null, raw: value };
  return { kind: match[1], id: match[2], raw: value };
}

/**
 * 本轮实际使用的 scope。
 * @param {{ fixedScope?: string, strategy?: 'fixed'|'sender', senderIds?: string[] }} input
 */
export function resolveTurnScope({ fixedScope = SCOPE_DEFAULTS.scope, strategy = 'fixed', senderIds = [] } = {}) {
  const fixed = isValidScope(fixedScope) ? fixedScope : SCOPE_DEFAULTS.scope;
  if (strategy !== 'sender') return { scope: fixed, derived: false, reason: 'fixed' };

  const unique = [...new Set((senderIds ?? []).map((id) => sanitizeScopeId(id)).filter((id) => id.length > 0))];
  if (unique.length !== 1) {
    return { scope: fixed, derived: false, reason: unique.length === 0 ? 'no_sender' : 'multiple_senders' };
  }
  return { scope: userScope(unique[0]), derived: true, reason: 'sender' };
}
