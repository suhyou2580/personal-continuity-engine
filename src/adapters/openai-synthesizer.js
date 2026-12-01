/**
 * OpenAI 兼容的 L0 合成器（DeepSeek / OpenAI / 本地 vLLM 等同协议端点）。
 *
 * 为什么单独一个适配器：评测脚本跑在 Node 里、拿不到宿主 llm 服务，
 * 但只要有 endpoint + key 就能跑"LLM 档"评测。
 *
 * 零依赖：用全局 fetch，不引 SDK。
 * 约束与 llm-synthesizer.js 一致：输入限 20 条事实、输出清围栏/截断、id 只取输入、
 * 空结果抛错（由 identity 层降级为不注入）。
 */

import { DEFAULT_SYSTEM, cleanSummary, normalizeFacts } from './llm-synthesizer.js';

/**
 * @param {{
 *   baseUrl: string,             // 如 https://api.deepseek.com/v1
 *   apiKey: string,
 *   model: string,
 *   maxTokens?: number,
 *   maxChars?: number,
 *   timeoutMs?: number,
 *   temperature?: number,
 *   system?: string,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export function createOpenAiCompatibleSynthesizer(options = {}) {
  const { baseUrl, apiKey, model } = options;
  if (!baseUrl) throw new Error('createOpenAiCompatibleSynthesizer 需要 baseUrl');
  if (!apiKey) throw new Error('createOpenAiCompatibleSynthesizer 需要 apiKey');
  if (!model) throw new Error('createOpenAiCompatibleSynthesizer 需要 model');

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前运行时没有 fetch，请注入 fetchImpl');

  const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
  const maxTokens = options.maxTokens ?? 300;
  const maxChars = options.maxChars ?? 600;
  const timeoutMs = options.timeoutMs ?? 15000;
  const temperature = options.temperature ?? 0.2;
  const system = (options.system ?? DEFAULT_SYSTEM).replace('{maxChars}', String(maxChars));

  return async function openAiSynthesizer({ facts }) {
    const lines = normalizeFacts(facts);
    if (lines.length === 0) return { summary: '', referencedIds: [] };
    const user = `事实列表：\n${lines.map((item) => item.line).join('\n')}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let data;
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          max_tokens: maxTokens,
          temperature,
          stream: false,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        // 不把 key 或响应体整段抛出去：只带状态码与截断后的文本。
        const body = typeof response.text === 'function' ? await response.text() : '';
        throw new Error(`L0 合成 HTTP ${response.status}：${String(body).slice(0, 120)}`);
      }
      data = await response.json();
    } finally {
      clearTimeout(timer);
    }

    const text = data?.choices?.[0]?.message?.content ?? '';
    return {
      summary: cleanSummary(text, maxChars),
      referencedIds: lines.map((item) => item.nodeId).filter(Boolean),
    };
  };
}
