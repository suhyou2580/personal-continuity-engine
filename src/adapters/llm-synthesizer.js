/**
 * L0 的 LLM 合成器（可选实现，DECISIONS.md §4.2 / §8 阶段 5）。
 *
 * 设计取舍：
 *   - **默认不启用**：默认合成器是确定性的拼接（identity.js），零成本、可测试；
 *     只有配置 `synthesizer: "llm"` 且宿主提供 llm 服务时才走这里。
 *   - **id 由我们给模型，不从模型输出里解析**：模型可能编造不存在的 id；
 *     referencedIds 一律取自本次喂进去的真实事实列表。
 *   - 输出做长度上限与空结果检查：空/超时/失败都由 identity 层降级为"不注入"。
 *   - 只做一次调用、不带工具、不带历史：L0 合成是旁路整理，不是对话。
 */

export const DEFAULT_SYSTEM = [
  '你是个人连续性引擎的 L0 身份摘要合成器。',
  '输入是一组已经确认的长期事实（每行格式：- <节点id> [类型] 内容）。',
  '任务：把它们压缩成一段中文第二人称/第一人称混合的简短摘要（不超过 {maxChars} 字），',
  '优先保留：身份、稳定偏好、重要关系、长期承诺。',
  '禁止：编造输入里没有的信息；禁止输出节点 id；禁止解释你在做什么；禁止使用 Markdown。',
].join('\n');

/** 事实 → 给模型的行（也用于 referencedIds：id 只取真实输入）。 */
export function normalizeFacts(facts = [], maxFacts = 20, maxCharsPerFact = 80) {
  return facts
    .filter((fact) => fact && typeof fact.text === 'string' && fact.text.trim().length > 0)
    .slice(0, maxFacts)
    .map((fact) => ({
      nodeId: fact.nodeId ?? null,
      line: `- ${fact.nodeId ?? '?'} [${fact.type ?? 'fact'}] ${fact.text.trim().slice(0, maxCharsPerFact)}`,
    }));
}

/** 模型输出 → 可注入摘要：去围栏标记、压空白、截断；空结果抛错。 */
export function cleanSummary(text, maxChars = 600) {
  const summary = String(text ?? '')
    // 只去掉代码围栏标记本身，保留围栏里的内容（模型常把摘要包在 ``` 里）。
    .replace(/```[a-zA-Z]*/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[-、,，\s]+/, '')
    .trim()
    .slice(0, maxChars);
  if (summary.length === 0) throw new Error('L0 LLM 合成结果为空');
  return summary;
}

/**
 * @param {{
 *   llm: object,                 // 宿主 llm 服务（需要 stream 或 prepareCall）
 *   provider: string,
 *   model: string,
 *   maxTokens?: number,
 *   maxChars?: number,
 *   timeoutMs?: number,
 *   system?: string,
 * }} options
 */
export function createLlmSynthesizer(options = {}) {
  const { llm, provider, model } = options;
  if (!llm || typeof llm.stream !== 'function') {
    throw new Error('createLlmSynthesizer 需要 llm 服务（提供 stream）');
  }
  if (!provider || !model) throw new Error('createLlmSynthesizer 需要 provider 与 model');

  const maxTokens = options.maxTokens ?? 300;
  const maxChars = options.maxChars ?? 600;
  const timeoutMs = options.timeoutMs ?? 8000;
  const system = (options.system ?? DEFAULT_SYSTEM).replace('{maxChars}', String(maxChars));

  async function generate(facts) {
    const lines = normalizeFacts(facts);
    if (lines.length === 0) {
      return { summary: '', referencedIds: [] };
    }
    const user = `事实列表：\n${lines.map((item) => item.line).join('\n')}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let text = '';
    let finished = null;
    try {
      const stream = llm.stream({
        provider,
        model,
        system,
        maxTokens,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
        signal: controller.signal,
      });
      for await (const chunk of stream) {
        if (chunk?.type === 'text-delta') text += chunk.text ?? '';
        else if (chunk?.type === 'finish') finished = chunk.reason ?? null;
      }
    } finally {
      clearTimeout(timer);
    }
    if (finished && finished.kind !== 'stop' && finished.kind !== 'max-tokens') {
      const message = finished.kind === 'error' || finished.kind === 'aborted'
        ? finished.failure?.message ?? finished.kind
        : finished.kind;
      throw new Error(`L0 LLM 合成失败：${message}`);
    }
    const summary = cleanSummary(text, maxChars);
    return {
      summary,
      // 只保留真实存在于本次输入里的 id，绝不采用模型可能编造的 id。
      referencedIds: lines.map((item) => item.nodeId).filter(Boolean),
    };
  }

  return async function llmSynthesizer({ facts }) {
    return generate(facts);
  };
}
