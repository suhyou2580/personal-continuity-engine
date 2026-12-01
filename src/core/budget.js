/**
 * 统一预算账本（DECISIONS.md §6）。
 *
 * L0 与 L1/L2 走不同的 Hook，但**共用一本账**：
 *   l0 150–300（目标 200） / l1 300–700（目标 300） / l2 0–400（目标 100） / l3 默认 0
 *   合计上限 1400，初始运行目标 600。
 *
 * 账本只做"加法与拒绝"，不做裁剪策略——裁剪由 Context Composer 决定。
 * token 估算器可注入（生产用宿主 tokenMeter 的估算，测试用默认实现）。
 */

import { estimateTokens } from './text.js';

export const BUDGET_CAPS = Object.freeze({
  l0: { max: 300, target: 200 },
  l1: { max: 700, target: 300 },
  l2: { max: 400, target: 100 },
  l3: { max: 0, target: 0 },
  total: { max: 1400, target: 600 },
});

const CATEGORIES = Object.freeze(['l0', 'l1', 'l2', 'l3']);

/**
 * @param {{ caps?: object, estimate?: (text: string) => number }} [options]
 */
export function createBudgetLedger(options = {}) {
  const caps = {
    ...BUDGET_CAPS,
    ...(options.caps ?? {}),
  };
  const estimate = options.estimate ?? estimateTokens;
  const used = Object.fromEntries(CATEGORIES.map((category) => [category, 0]));
  // 只占"合计"、不占任何类别的保留量（如注入头部/免责声明）。
  let reserved = 0;

  const totalUsed = () => CATEGORIES.reduce((sum, category) => sum + used[category], 0) + reserved;

  const api = {
    caps: { ...caps },

    /** 估算但不记账（给 Composer 试探用）。 */
    estimate(text) {
      return estimate(text);
    },

    used() {
      return { ...used, reserved, total: totalUsed() };
    },

    remaining(category) {
      if (category === 'total' || category === undefined) {
        return Math.max(0, caps.total.max - totalUsed());
      }
      if (!CATEGORIES.includes(category)) throw new Error(`未知预算类别：${category}`);
      const categoryLeft = caps[category].max - used[category];
      return Math.max(0, Math.min(categoryLeft, caps.total.max - totalUsed()));
    },

    /**
     * 尝试记入一段内容；放不下则**不改账本**并返回 null（调用方自行裁剪或降级）。
     * @param {'l0'|'l1'|'l2'|'l3'|'total'} category - `total` 只占合计（头部/固定开销）
     * @param {string} text
     * @param {{ tokens?: number }} [entry] - 已由宿主测得 token 时直接给 tokens
     * @returns {{ tokens: number, used: object } | null}
     */
    add(category, text, entry = {}) {
      if (category === 'total') {
        const tokens = Number.isFinite(entry.tokens) ? Number(entry.tokens) : estimate(text);
        if (tokens < 0) throw new Error('tokens 不能为负');
        if (tokens > caps.total.max - totalUsed()) return null;
        reserved += tokens;
        return { tokens, used: api.used() };
      }
      if (!CATEGORIES.includes(category)) throw new Error(`未知预算类别：${category}`);
      const tokens = Number.isFinite(entry.tokens) ? Number(entry.tokens) : estimate(text);
      if (tokens < 0) throw new Error('tokens 不能为负');
      const categoryLeft = caps[category].max - used[category];
      const totalLeft = caps.total.max - totalUsed();
      if (tokens > categoryLeft || tokens > totalLeft) return null;
      used[category] += tokens;
      return { tokens, used: api.used() };
    },

    /** 显式扣除（Composer 丢弃已记入条目时用）。 */
    remove(category, tokens) {
      const amount = Math.max(0, Number(tokens) || 0);
      if (category === 'total') {
        reserved = Math.max(0, reserved - amount);
        return api.used();
      }
      if (!CATEGORIES.includes(category)) throw new Error(`未知预算类别：${category}`);
      used[category] = Math.max(0, used[category] - amount);
      return api.used();
    },

    /** 目标值（不是上限）：用于"初始运行目标 600"这类软约束。 */
    overTarget() {
      return totalUsed() > caps.total.target;
    },

    summary() {
      return {
        caps: { ...caps },
        used: api.used(),
        remaining: {
          l0: api.remaining('l0'),
          l1: api.remaining('l1'),
          l2: api.remaining('l2'),
          l3: api.remaining('l3'),
          total: api.remaining('total'),
        },
        overTarget: api.overTarget(),
      };
    },
  };

  return api;
}

export const BUDGET_CATEGORIES = CATEGORIES;
