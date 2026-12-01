# tests/ — 测试与评测

对应 [DECISIONS.md](../DECISIONS.md) §7：**两层评测，不要混在一起。**

## 第一层：Adapter 级（零 LLM，纯本地，CI 必跑）

`node --test`，223 个用例，无外部依赖：

| 目录 | 内容 |
|---|---|
| `unit/` | text / envelope / turn-buffer / cheap-gate / budget / memory-adapter / retriever / composer / capture / identity / project-tracker / scope-isolation / table-store / llm-synthesizer / openai-synthesizer / eval-metrics |
| `integration/` | 读路径、pipeline、42 条连续性用例（`fixtures/continuity-cases.mjs` + `helpers/continuity-runner.mjs`）、DSH 宿主接线、真引擎端到端（找不到 anchor-memory 时 skip）、包契约与编码体检 |
| `fixtures/` | 42 条用例（8/10/8/8/8 配额）、store 模块桩、空模块桩 |

## 第二层：PCE 级（真引擎，可选 LLM）

`node scripts/eval-pce.mjs`（`npm run eval`）：

- `PCE_EVAL_LLM=deterministic`（默认）：确定性合成器，零模型调用
- `PCE_EVAL_LLM=fake`：假 LLM，验证 LLM 管线
- `PCE_EVAL_LLM=live`：真模型（需 `PCE_LLM_BASE_URL` / `PCE_LLM_API_KEY` / `PCE_LLM_MODEL`）

产物：`docs/eval.md`（确定性）、`docs/eval-llm.md`（LLM 档）。

## 用例规范

- 每条用例自带 `setup / operations / 断言`，并断言**中间态**（DECISIONS §7.2）。
- 正例消息包含目标关键词（词面命中），衡量的是链路正确性，不是语义召回。
- 负例判据 = 不召回任何记忆；L0 每轮都在，不计入误注入。
