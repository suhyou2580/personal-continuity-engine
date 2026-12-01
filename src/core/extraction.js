/**
 * 批处理抽取调度器（DECISIONS.md §2.5 / §6：捕获链路的最后一段）。
 *
 * 链路：turn/end → Pending Queue（persisted）→ **本调度器** → Memory Adapter.write → 标 done
 *
 * 三条硬约束：
 *   1. **必须带 scope**：候选里没有 scope 就 fail 掉（`missing_scope`），绝不猜测——
 *      猜错会把 A 的记忆写进 B 的 scope。
 *   2. 抽取失败保留在队列的 failed 集合里（不静默丢弃），由人工/重试处理。
 *   3. 默认抽取器是**确定性规则**（零模型）；LLM 抽取用注入 `extractor` 替换。
 */

const DEFAULT_MAX_RECORDS = 8;

const CUE_TYPES = [
  { pattern: /(喜欢|讨厌|偏爱|受不了|最怕)/, type: 'preference' },
  { pattern: /(答应|承诺|发誓|一定)/, type: 'commitment' },
  { pattern: /(打算|计划|准备|下周|下个月|明天)/, type: 'plan' },
  { pattern: /(我叫|名字|住在|生日|我是|我的)/, type: 'fact' },
];

/**
 * 默认抽取器：把本轮用户输入按句子切开，保留"有记忆线索"的句子。
 * 刻意保守：宁可少抽，也不要把闲聊塞进长期记忆。
 * @param {{ query?: string, captureId?: string }} candidate
 * @returns {Array<{ type: string, text: string }>}
 */
export function defaultExtractor(candidate = {}) {
  const text = String(candidate.query ?? '').trim();
  if (text.length < 4) return [];
  const sentences = text
    .split(/[。！？!?；;\n]+/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 4);
  const records = [];
  for (const sentence of sentences) {
    const hit = CUE_TYPES.find((cue) => cue.pattern.test(sentence));
    if (!hit) continue;
    records.push({ type: hit.type, text: sentence.slice(0, 200), sourceType: 'user_explicit' });
    if (records.length >= DEFAULT_MAX_RECORDS) break;
  }
  return records;
}

/**
 * @param {{
 *   adapter: object,
 *   queue: object,
 *   extractor?: (candidate: object) => Promise<Array<object>> | Array<object>,
 *   now?: () => Date,
 *   batchSize?: number,
 *   maxRecords?: number,
 * }} options
 */
export function createExtractionScheduler(options = {}) {
  const { adapter, queue } = options;
  if (!adapter) throw new Error('createExtractionScheduler 需要 adapter');
  if (!queue) throw new Error('createExtractionScheduler 需要 queue');
  const extractor = options.extractor ?? (async (candidate) => defaultExtractor(candidate));
  const batchSize = Math.max(1, options.batchSize ?? 5);
  const maxRecords = Math.max(1, options.maxRecords ?? DEFAULT_MAX_RECORDS);
  const counters = { runs: 0, processed: 0, written: 0, skipped: 0, failed: 0 };

  async function processOne(candidate) {
    const scope = candidate?.scope;
    if (typeof scope !== 'string' || scope.length === 0) {
      await queue.failExtraction(candidate.captureId, 'missing_scope');
      counters.failed += 1;
      return { captureId: candidate.captureId, ok: false, error: 'missing_scope', written: 0 };
    }
    let records;
    try {
      records = await extractor(candidate);
    } catch (error) {
      await queue.failExtraction(candidate.captureId, 'extract_failed');
      counters.failed += 1;
      return { captureId: candidate.captureId, ok: false, error: String(error?.message ?? error), written: 0 };
    }
    const list = Array.isArray(records) ? records.slice(0, maxRecords) : [];
    let written = 0;
    let skipped = 0;
    for (const record of list) {
      const text = String(record?.text ?? '').trim();
      if (text.length === 0) {
        skipped += 1;
        continue;
      }
      try {
        await adapter.write(
          {
            type: record.type ?? 'fact',
            text,
            summary: record.summary,
            sourceType: record.sourceType ?? 'user_inferred',
            // 来源：优先用记录自带，其次用捕获候选里桥接快照给的 sourceRefs。
            sourceRefs: Array.isArray(record.sourceRefs) && record.sourceRefs.length > 0
              ? record.sourceRefs
              : (candidate.sourceRefs ?? []),
          },
          { scope },
        );
        written += 1;
      } catch {
        // 隐私闸门/后端拒收：算"跳过"，不当作抽取失败（不该无限重试）。
        skipped += 1;
      }
    }
    await queue.complete(candidate.captureId);
    counters.written += written;
    counters.skipped += skipped;
    return { captureId: candidate.captureId, ok: true, written, skipped };
  }

  return {
    /** 跑一轮：取一批候选 → 逐条抽取 → 写库 → 收尾。 */
    async drainOnce() {
      counters.runs += 1;
      const batch = await queue.drain(batchSize);
      const results = [];
      for (const candidate of batch) {
        results.push(await processOne(candidate));
      }
      counters.processed += results.length;
      return {
        processed: results.length,
        written: results.reduce((acc, item) => acc + (item.written ?? 0), 0),
        failed: results.filter((item) => !item.ok).length,
        results,
      };
    },

    stats() {
      return { ...counters, queueFailedRetained: queue.failedItems?.().length ?? 0 };
    },
  };
}
