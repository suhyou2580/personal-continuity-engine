/**
 * PCE 级评测的指标计算（DECISIONS.md §7.1 第二层）。
 *
 * 与 42 条 Adapter 级回归的区别：
 *   - 回归测"链路与状态"（fake adapter、零依赖、逐条断言）
 *   - 评测测"数字"：命中率、误注入率、token 成本（真引擎、可批量对比）
 *
 * 本文件只做纯计算，不含 IO / 引擎调用，方便单测。
 */

const isNegative = (testCase) => testCase.expect?.memories === false;

/**
 * @param {Array<{id: string, category: string, expect: object}>} cases
 * @param {Array<{id: string, category: string, action: string, ids: string[], text: string, tokens: number, expectedRefs: string[], forbiddenHit: boolean, l0: boolean}>} outcomes
 */
export function computeMetrics(cases, outcomes) {
  const byId = new Map(outcomes.map((item) => [item.id, item]));
  const positives = cases.filter((item) => !isNegative(item));
  const negatives = cases.filter(isNegative);

  const rows = [];
  const categories = {};
  for (const testCase of cases) {
    const outcome = byId.get(testCase.id);
    if (!outcome) throw new Error(`缺少用例结果：${testCase.id}`);
    const negative = isNegative(testCase);
    const refs = outcome.expectedRefs ?? [];
    const ids = outcome.ids ?? [];

    // 正例：注入发生且期望的记忆都命中；负例：一条记忆都不许召回。
    const injectionOk = negative
      ? ids.length === 0
      : (outcome.action === 'inject' && refs.every((ref) => ids.includes(ref)));
    const retrievalOk = !negative && refs.every((ref) => ids.includes(ref));
    const forbidden = Boolean(outcome.forbiddenHit);
    const l0Expected = testCase.expect?.l0 === true;
    const l0Ok = !l0Expected || outcome.l0;

    const bucket = categories[testCase.category] ?? {
      total: 0, positive: 0, negative: 0, retrieval_ok: 0, injection_ok: 0, forbidden: 0, tokens: 0,
    };
    bucket.total += 1;
    bucket.positive += negative ? 0 : 1;
    bucket.negative += negative ? 1 : 0;
    if (retrievalOk) bucket.retrieval_ok += 1;
    if (injectionOk) bucket.injection_ok += 1;
    if (forbidden) bucket.forbidden += 1;
    bucket.tokens += Number(outcome.tokens ?? 0);
    categories[testCase.category] = bucket;

    rows.push({
      id: testCase.id,
      category: testCase.category,
      negative,
      retrieval_ok: retrievalOk,
      injection_ok: injectionOk,
      forbidden,
      l0_expected: l0Expected,
      l0_ok: l0Ok,
      tokens: Number(outcome.tokens ?? 0),
    });
  }

  const sum = (list, key) => list.reduce((acc, item) => acc + (item[key] ? 1 : 0), 0);
  const pct = (value, total) => (total === 0 ? null : Number(((value / total) * 100).toFixed(1)));
  const avg = (list) => (list.length === 0 ? 0 : Number((list.reduce((acc, item) => acc + item.tokens, 0) / list.length).toFixed(1)));

  const retrievalHit = sum(rows.filter((row) => !row.negative), 'retrieval_ok');
  const injectionOk = sum(rows, 'injection_ok');
  return {
    total: rows.length,
    positive: positives.length,
    negative: negatives.length,
    retrieval_hit: retrievalHit,
    retrieval_hit_rate: pct(retrievalHit, positives.length),
    injection_ok: injectionOk,
    injection_ok_rate: pct(injectionOk, cases.length),
    false_positive: rows.filter((row) => row.negative && !row.injection_ok).length,
    forbidden_violations: rows.filter((row) => row.forbidden).length,
    l0_expected: cases.filter((item) => item.expect?.l0 === true).length,
    l0_ok: rows.filter((row) => row.l0_expected && row.l0_ok).length,
    avg_tokens: avg(rows),
    max_tokens: rows.reduce((acc, item) => Math.max(acc, item.tokens), 0),
    categories: Object.fromEntries(Object.entries(categories).map(([name, bucket]) => [name, {
      total: bucket.total,
      positive: bucket.positive,
      negative: bucket.negative,
      retrieval_hit_rate: pct(bucket.retrieval_ok, bucket.positive),
      injection_ok_rate: pct(bucket.injection_ok, bucket.total),
      forbidden: bucket.forbidden,
      avg_tokens: Number((bucket.tokens / bucket.total).toFixed(1)),
    }])),
    rows,
  };
}

const showPct = (value) => (value === null ? '—' : `${value}%`);

/** 渲染成 Markdown（写进 docs/eval.md）。 */
export function renderMarkdown(metrics, meta = {}) {
  const lines = [];
  lines.push('# PCE 级评测结果');
  lines.push('');
  lines.push(`- 生成时间：${meta.generatedAt ?? '—'}`);
  lines.push(`- 引擎：${meta.engine ?? '—'}`);
  lines.push(`- 用例：${metrics.total}（正例 ${metrics.positive} / 负例 ${metrics.negative}）`);
  lines.push(`- 合成器：${meta.synthesizer ?? 'deterministic'}`);
  lines.push('');
  lines.push('| 指标 | 数值 |');
  lines.push('|---|---|');
  lines.push(`| 召回命中率（正例） | ${showPct(metrics.retrieval_hit_rate)} (${metrics.retrieval_hit}/${metrics.positive}) |`);
  lines.push(`| 注入正确率（全部） | ${showPct(metrics.injection_ok_rate)} (${metrics.injection_ok}/${metrics.total}) |`);
  lines.push(`| 负例误注入 | ${metrics.false_positive} |`);
  lines.push(`| 禁用内容泄漏 | ${metrics.forbidden_violations} |`);
  lines.push(`| L0 出现 | ${metrics.l0_ok}/${metrics.l0_expected} |`);
  lines.push(`| 平均 token | ${metrics.avg_tokens} |`);
  lines.push(`| 最大 token | ${metrics.max_tokens} |`);
  lines.push('');
  lines.push('## 分类');
  lines.push('');
  lines.push('| 类别 | 用例 | 正/负 | 召回命中 | 注入正确 | 禁用泄漏 | 平均 token |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const [name, bucket] of Object.entries(metrics.categories)) {
    lines.push(`| ${name} | ${bucket.total} | ${bucket.positive}/${bucket.negative} | ${showPct(bucket.retrieval_hit_rate)} | ${showPct(bucket.injection_ok_rate)} | ${bucket.forbidden} | ${bucket.avg_tokens} |`);
  }
  lines.push('');
  lines.push('## 说明');
  lines.push('');
  lines.push('- 这是**确定性**评测：合成器用默认拼接、不调模型；换 `synthesizer:"llm"` 后数字会变，需要重跑。');
  lines.push('- 用例消息包含目标记忆的关键词（词面命中），因此召回率反映的是**链路正确性**，不是语义召回质量。');
  lines.push('- 负例判据 = 不召回任何记忆；L0（身份摘要）每轮都在，不计入误注入。');
  lines.push('- 评测用临时库跑完即删；健康类事实需显式 `privacy.storeSensitiveByDefault` 才入库（生产应保持默认）。');
  return lines.join('\n');
}
