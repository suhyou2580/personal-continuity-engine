import test from 'node:test';
import assert from 'node:assert/strict';

import { CONTINUITY_CASES, REQUIRED_CATEGORY_COUNTS } from '../fixtures/continuity-cases.mjs';
import { assertCase, runCase } from '../helpers/continuity-runner.mjs';

test('用例集满足 DECISIONS §7 的配额（8/10/8/8/8 = 42）', () => {
  assert.equal(CONTINUITY_CASES.length, 42);
  const byCategory = {};
  for (const item of CONTINUITY_CASES) {
    byCategory[item.category] = (byCategory[item.category] ?? 0) + 1;
  }
  for (const [category, expected] of Object.entries(REQUIRED_CATEGORY_COUNTS)) {
    assert.equal(byCategory[category], expected, `${category} 类应为 ${expected} 条`);
  }
  const ids = CONTINUITY_CASES.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, 'case_id 不得重复');
});

for (const testCase of CONTINUITY_CASES) {
  test(`[${testCase.category}] ${testCase.id}：${testCase.message}`, async () => {
    const run = await runCase(testCase);
    assertCase(testCase, run);
  });
}
