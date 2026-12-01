/**
 * 用宿主 `tokenMeter` 替代 PCE 的字符估算（DECISIONS §6 / 宿主服务目录 A-8）。
 *
 * 为什么要接：PCE 的 `estimateTokens` 是保守的字符估算，只用于"预算别超"；
 * 宿主的 tokenMeter 才是模型实际计价的估算器。接上后预算判断与宿主一致，
 * 但不改变任何注入决策的语义（放不下的仍然先压表示、再丢弃）。
 *
 * 做法：tokenMeter.estimateMessage(message) 需要一个 Message；这里构造一条
 * 只含文本的合成消息去测量。任何异常/非法返回值都回退到字符估算——
 * **预算器绝不能因为宿主服务异常而把注入整段搞挂**。
 */

import { estimateTokens } from '../core/text.js';

function syntheticMessage(text) {
  return {
    id: 'pce-measure',
    role: 'user',
    time: Date.now(),
    content: [{ type: 'text', text: String(text ?? '') }],
    source: { kind: 'user' },
  };
}

/**
 * @param {{ tokenMeter: object, fallback?: (text: string) => number }} options
 * @returns {(text: string) => number}
 */
export function createTokenMeterMeasurer(options = {}) {
  const meter = options.tokenMeter;
  const fallback = options.fallback ?? estimateTokens;
  if (!meter || typeof meter.estimateMessage !== 'function') {
    throw new Error('createTokenMeterMeasurer 需要 tokenMeter（提供 estimateMessage）');
  }
  return function measure(text) {
    try {
      const value = meter.estimateMessage(syntheticMessage(text));
      if (Number.isFinite(value) && value >= 0) return Math.round(value);
    } catch {
      /* 宿主估算器异常：回退 */
    }
    return fallback(String(text ?? ''));
  };
}
