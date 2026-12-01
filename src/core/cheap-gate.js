/**
 * Cheap Gate：判断"这一轮是否可能有值得长期保留的信息"。
 *
 * 依据 DECISIONS.md §6：捕获不能每轮调用 LLM，所以先用零成本的规则筛一遍；
 * 通过后才进 Pending Queue，由批处理调度器统一做 LLM 抽取。
 *
 * 设计原则：
 *   - **宁松勿紧**：漏掉一条长期事实的代价高于多花一次批处理（批处理有上限）。
 *   - 只做粗筛，不判断"值不值得记"的语义（那是 LLM 抽取阶段的事）。
 *   - 不依赖引擎的抽取器（避免把引擎的内部规则复制到 PCE）。
 */

/** 显式指令：必须直接走记忆管理接口，不走批处理队列（DECISIONS §6-4）。 */
const EXPLICIT_DIRECTIVE = /^(?:请|帮我|麻烦你?)?(?:记住|记牢|记下|记一下|别忘了|不要忘记|留存一下|忘掉|忘记|删掉|删除|纠正|更正)/;

const SIGNALS = [
  { name: 'explicit_directive', pattern: EXPLICIT_DIRECTIVE },
  { name: 'preference', pattern: /(?:喜欢|讨厌|受不了|害怕|最爱|不爱吃|爱吃|不吃|过敏|忌口|偏好|上瘾)/ },
  { name: 'decision', pattern: /(?:决定|定了|确定|说好了?|取消|放弃了?|改主意|不做了|不去了|撤销|换方案)/ },
  { name: 'plan_or_commitment', pattern: /(?:打算|计划|准备|答应|保证|承诺|约好|下个月|下周|明年|截止|ddl|deadline)/i },
  { name: 'project', pattern: /(?:项目|仓库|版本|上线|发布|重构|架构|需求|里程碑|进度)/ },
  { name: 'identity', pattern: /(?:我叫|我是|我住|我养了|我的生日|我今年|我在.*上班|我读)/ },
  { name: 'important_event', pattern: /(?:第一次|最后一次|见面|吵架|和好|生病|住院|手术|考试|面试|搬家|生日|纪念日|事故|哭了)/ },
];

/**
 * @param {string} text - 本轮用户消息（已抽取的真实文本）
 * @param {{ maxChars?: number }} [options]
 * @returns {{ mayCapture: boolean, signals: string[], direct: boolean, reason: string }}
 */
export function cheapGate(text, options = {}) {
  const maxChars = options.maxChars ?? 2000;
  const value = String(text ?? '').trim();
  if (value.length === 0) {
    return { mayCapture: false, signals: [], direct: false, reason: 'empty' };
  }
  if (value.length > maxChars) {
    // 超长消息通常是系统/桥接模板，不是用户意图；交给上层决定是否截断后重试。
    return { mayCapture: false, signals: [], direct: false, reason: 'too_long' };
  }
  const signals = [];
  for (const { name, pattern } of SIGNALS) {
    if (pattern.test(value)) signals.push(name);
  }
  if (signals.length === 0) {
    return { mayCapture: false, signals, direct: false, reason: 'no_signal' };
  }
  const direct = signals.includes('explicit_directive');
  return {
    mayCapture: true,
    signals,
    direct,
    reason: direct ? 'explicit_directive' : 'signal',
  };
}

export const GATE_SIGNALS = Object.freeze(SIGNALS.map((signal) => signal.name));
