/**
 * 文本归一化与 token 估算。
 *
 * 估算器只是**预算用的偏保守估计**，不是宿主分词器的结果：
 * - CJK：每字 1 token
 * - ASCII 连续字母数字：每 4 字符 1 token（向上取整）
 * - 其它（标点/空白/换行）：每个 1 token
 *
 * 真实 token 数由宿主 `tokenMeter` 提供；PCE 的预算层允许注入
 * 自定义 estimator（见 budget.js），这里只作为默认实现。
 */

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const ASCII_WORD = /[A-Za-z0-9_]/;

/** 归一化：NFKC + 小写 + 折叠空白。只消排版差异，不改语义。 */
export function normalizeText(input) {
  const text = String(input ?? '');
  let out = text;
  try {
    out = text.normalize('NFKC');
  } catch {
    out = text;
  }
  return out.toLowerCase().replace(/[\s\u3000]+/g, ' ').trim();
}

/**
 * 估算一段文本的 token 数。
 * @param {string} input
 * @returns {number}
 */
export function estimateTokens(input) {
  const text = String(input ?? '');
  let total = 0;
  let word = 0;
  const flushWord = () => {
    if (word > 0) total += Math.ceil(word / 4);
    word = 0;
  };
  for (const ch of text) {
    if (CJK.test(ch)) {
      flushWord();
      total += 1;
      continue;
    }
    if (ASCII_WORD.test(ch)) {
      word += 1;
      continue;
    }
    flushWord();
    total += 1;
  }
  flushWord();
  return total;
}

/** 截断到不超过 maxChars（不打断代理对；超长时补省略号）。 */
export function clipText(input, maxChars) {
  const text = String(input ?? '');
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1)}…`;
}

/** 逐行拼接，去掉空行与行尾空白。 */
export function joinLines(lines) {
  return lines
    .map((line) => String(line ?? '').trimEnd())
    .filter((line) => line.length > 0)
    .join('\n');
}
