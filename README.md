# Personal Continuity Engine (PCE)

> An agent-independent personal continuity engine that manages identity, experiences, decisions, and long-term context across AI agents and platforms.

**Status: design frozen, foundation implemented.**
Architecture decisions live in [DECISIONS.md](DECISIONS.md) (v0.3, Chinese).
The first implementation slice — pure core logic plus a reference memory adapter — is in
[`src/`](src) with **241 passing tests** (`npm test`), including an end-to-end run against a
real **anchor-memory ≥ 1.4.0** instance (write → inject → commit → capture) and the
**42-case continuity regression suite** (§7 fixture: 8 identity / 10 project / 8 decision /
8 natural-recall / 8 negative, all Adapter-level, zero LLM).

---

## Positioning

Personal Continuity Engine (PCE) is an independent continuity layer for AI agents. It maintains persistent user identity, experiences, projects, and decisions, enabling consistent interactions across different agents, models, and platforms through lightweight retrieval, context composition, and memory lifecycle management.

PCE sits **above** a generic memory backend and **below** the agent runtime:

```
┌──────────────────────────────────────────────┐
│ Host Agent (DSH)                             │
│   message intake · envelope parsing · hooks  │
└───────────────────────┬──────────────────────┘
                        ▼
┌──────────────────────────────────────────────┐
│ Personal Continuity Engine (this repo)       │
│   Host Adapter · Identity · Continuity       │
│   Retriever · Context Composer · Budget      │
│   Capture pipeline · Memory Adapter          │
└───────────────────────┬──────────────────────┘
                        ▼
┌──────────────────────────────────────────────┐
│ Memory Engine (separate project)             │
│   storage · retrieval · CRUD · lifecycle     │
└──────────────────────────────────────────────┘
```

The memory backend stays generic and reusable; PCE owns **what should be recalled right now** and **how it is composed into a bounded context package**.

---

## What it is / is not

| It is | It is not |
|---|---|
| A continuity layer: identity, experiences, projects, decisions | Another database or vector store |
| A selector of *what to remember now*, under a hard token budget | A second copy of the user's facts |
| A thin middleware on the host's hooks | A new autonomous agent that "thinks about the user" every turn |
| Backend-agnostic through a Memory Adapter | Bound to a specific host or platform |
| Explicit about uncertainty (`SOURCE_UNAVAILABLE` instead of pretending) | A system that silently injects stale or inferred facts |

**Hard constraints** (from [DECISIONS.md](DECISIONS.md)):

- One request has **exactly one** context-injection owner — PCE.
- No second database, no second fact store, no raw chat transcripts.
- No per-turn LLM calls: capture goes through a cheap gate plus batch extraction; the identity summary is lazily synthesized.
- Deletions propagate: derived cognition must never outlive the fact it summarizes.
- Personal identity memory is **never** injected into group conversations.

---

## What is implemented (v0.8.0)

| Module | Responsibility |
|---|---|
| `src/core/text.js` | normalization + conservative token estimate |
| `src/core/envelope.js` | extracts the *real* user utterance from host messages (skips runtime-context blocks, unwraps the QQ bridge envelope) **and the bridge's trusted `messageId`/`userId`** (fed into capture `source_refs`) |
| `src/core/turn-buffer.js` | bounded in-memory per-turn message buffer (8 turns / 32 msgs / 256 KB / 10 min TTL) |
| `src/core/cheap-gate.js` | zero-cost capture gate (six signal families, explicit directives bypass the queue) |
| `src/core/budget.js` | unified budget ledger (L0 300 / L1 700 / L2 400 / L3 0, total 1400) |
| `src/core/memory-adapter.js` | adapter contract + in-memory reference implementation (search / commitUsage / history / scopeVersion / write / correct / forget) |
| `src/core/retriever.js` | calls `search`, normalizes candidates, degrades to empty on backend failure (never throws to the host) |
| `src/core/composer.js` | dedupe → layer split (L1/L2) → budget trimming (shrink, then drop) → one injectable package with source + date tags |
| `src/core/capture.js` | capture plan (skip / direct / queue) + Pending Queue state machine (`pending → persisted → extracting → done / failed`) with write retries and visible failures |
| `src/core/extraction.js` | batch extraction scheduler: drain persisted candidates → extract (default rule-based, zero LLM) → `adapter.write` with `source_refs` → mark done; **fails candidates without scope** instead of guessing |
| `src/core/pipeline.js` | orchestration: `onPreStep` (gate → buffer → L0 → retrieve → compose) / `onTurnEnd` (capture) / `commit` / `drainCaptures`; preset + scope gating, per-turn dedupe |
| `src/core/identity.js` | L0 identity summary: stable-fact admission (`valid_until IS NULL`), two-version cache invalidation, single-flight synthesis, write-before version recheck, timeout → never inject |
| `src/core/project-tracker.js` | read-only project/decision lineage: topic version chains (`history`), current value + superseded decisions, query → related topics |
| `src/host/dsh-plugin.js` | cordis wiring: `agent/pre-step` → `onPreStep` (inject one labeled message), `session/event` `turn/start|turn/end` → core; **never registers `session/flush`** |
| `src/adapters/memory-engine.js` | real Memory Engine binding: field mapping, error normalization, scope pass-through; targets `anchor-memory ≥ 1.4.0` (`search` / `commitUsage` / `history` / `scopeVersion` / `source_refs`) |
| `src/adapters/token-meter.js` | budget priced by the host `tokenMeter.estimateMessage` when available, falling back to the conservative char estimate |
| `tests/fixtures/continuity-cases.mjs` | 42-case regression fixture (categories and quota per §7.2); runner drives L0 → retrieve → compose → inject on a fake adapter, **zero LLM** |
| `src/adapters/llm-synthesizer.js` | optional L0 synthesis through the host `llm` service; falls back to deterministic joining when unavailable |
| `src/core/errors.js` | stable error vocabulary (`SOURCE_UNAVAILABLE`, `SCOPE_MISMATCH`, …) |

```bash
npm test        # node --test, 241 cases, no dependencies
npm run eval    # PCE-level eval against a real anchor-memory checkout
npm run verify  # both of the above, one command
```

Not implemented yet (explicitly tracked in `DECISIONS.md` appendix C.5):
LLM-backed PCE-level evaluation, `storageDomain`-backed L0 cache persistence,
bridge identity/messageId (phase 1A), engine per-user scope (phase 1B).

---

## Evaluation

The 42-case suite runs twice:

1. **Adapter-level regression** (`npm test`, fake adapter, zero LLM) — asserts wiring and state.
2. **PCE-level eval** (`npm run eval`, **real anchor-memory**, temp DB per case) — produces numbers:

```bash
npm run eval    # writes docs/eval.md and docs/eval.json

# LLM-tier eval (no network needed, validates the pipeline end-to-end):
PCE_EVAL_LLM=fake npm run eval        # → docs/eval-llm.md, synthesizer: fake-llm

# LLM-tier eval against a real OpenAI-compatible endpoint (DeepSeek / vLLM / …):
PCE_EVAL_LLM=live PCE_LLM_BASE_URL=https://api.deepseek.com/v1 \
  PCE_LLM_API_KEY=... PCE_LLM_MODEL=deepseek-chat npm run eval
```

Last deterministic run (`synthesizer: deterministic`):

| Metric | Value |
|---|---|
| Retrieval hit rate (33 positives) | **100%** |
| Injection correctness (42 cases) | **100%** |
| False injections on 9 negatives | **0** |
| Forbidden-content leaks | **0** |
| Avg / max injected tokens | 62.6 / 83 |

Caveat: positive messages contain the target keywords, so the hit rate measures **path
correctness**, not semantic recall quality. See [`docs/eval.md`](docs/eval.md) for the breakdown.
LLM-tier runs (`PCE_EVAL_LLM=fake|live`) write [`docs/eval-llm.md`](docs/eval-llm.md); the fake
mode is committed as proof that the LLM pipeline runs, a real-model run needs your API key.

---

## Relationship to the Memory Engine

PCE talks to the memory backend only through a small adapter contract:

```
search(query, { scope, filters, limit })        → candidates            (read-only, no lifecycle side effects)
commit_usage({ scope, packageId, ids, tokens }) → injection recorded    (drives the backend's usage marking)
history({ scope, nodeId | topicKey })           → version chain         (decisions keep their history)
scope_version(scope)                            → { source_version, deletion_epoch }
write(..., source_refs[])                       → memory id             (many sources per memory)
```

The backend keeps owning storage, retrieval mechanics, lifecycle decay and CRUD. PCE never reads its internal tables.

---

## Install (DSH bundle)

> Current state (versions, test count, eval numbers, remaining work):
> **[docs/STATUS.md](docs/STATUS.md)**.

```powershell
# 1) 安装（会写入 profile 依赖并挂上 bundle 补丁）
#    plugin_manager action=install_bundle target=<本目录绝对路径>
# 2) 重启 Harness 让新包生效（运行中的进程无法热加载新安装的包）
# 3) 要真正启用：复制 config.example.json → config.json，配 adapterModule，
#    并先把 Memory Engine 的 adapter.autoInject 关掉（一个请求只能有一个注入主体）
```

**默认是空转的**：没有配置 Memory Adapter 时，插件只注册监听、不注入、不捕获，
不会与 Memory Engine 的自动注入打架。

**两种启用方式**（配置写在 `config.json`，优先级 `rowConfig > config.json`）：

1. **内置 engine 模式**（同机部署 anchor-memory 时最省事）：只填 `engineDir` + `databasePath` +
   `scope`，插件会自己加载引擎 service、包成 Adapter，并**自动装配 L0**（`identity !== false`）。
2. **自定义 Adapter**：填 `adapterModule` 指向导出 `createAdapter()` 的模块。

`identity=false` 可关闭 L0；显式传 `l0Provider` 时优先于自动装配。

**按用户隔离**：`config.json` 里设 `scopeStrategy: "sender"`，插件会从桥接快照的可信
`senderIds` 推导 `qq:user:<id>`（只有恰好一个发送者时才推导，多人会话自动退回 `scope`）。
默认 `fixed`，不改变既有部署行为。

**L0 缓存持久化**：默认在内存里（重启即丢、可重建）。要让重启后直接命中，宿主把
`identityStoreModule` 指向一个导出 `createStore(options)` 的模块——典型实现是把
`storageDomain` 的域表交给 `createTableStore`（见 `examples/storage-domain-store.example.mjs`）。
PCE 只认 `get/put/delete` 三个方法，不依赖 zod、不自己建库；`put` 异步落盘，失败不影响注入。

**L0 合成器**默认是确定性拼接（零成本、可测试）。要改用模型：`config.json` 里写
`synthesizer: "llm"` + `synthesizerProvider` + `synthesizerModel`，插件会用宿主的 `llm` 服务
做一次旁路合成；宿主没有 `llm` 服务时自动降级为默认拼接（不会让插件失效）。
`referencedIds` 只取自输入事实，**不解析模型输出里的 id**（防编造）。

---

## Repository layout

```
.
├── README.md            this file
├── DECISIONS.md         architecture decisions (v0.3, the source of truth)
├── docs/                interface contracts, evaluation notes (to be written)
├── src/                 module skeleton (design phase, no implementation)
└── tests/               two-layer test plan (adapter-level, PCE-level)
```

See [src/README.md](src/README.md) for the intended module boundaries and
[tests/README.md](tests/README.md) for the evaluation plan.

---

## Roadmap

| Phase | Work | Status |
|---|---|---|
| 0 | Backend audit and interface confirmation | ✅ |
| 1A | Host connector passes trusted identity + message id | 🟡 messageId ✅ / userId→scope ⏳ |
| 1B | Memory Engine gains per-user scope isolation (with cross-user tests) | ✅ `qq:user:<id>` + `scopeStrategy: sender` |
| 2 | Backend adapter contract: `search` / `commit_usage` / `history` / `scope_version` / `source_refs` | ✅ engine v1.5.0 |
| 3 | Host adapter, turn buffer, `turn/end` capture chain | ✅ |
| 4 | Hook wiring, single injection owner, minimal end-to-end recall | ✅ |
| 5 | Identity summary (L0), version invalidation, concurrency serialization | ✅ |
| 6 | Adapter-level regression suite (zero LLM) | ✅ 42 cases |
| 7 | Project / decision trackers, PCE-level evaluation | tracker ✅ / evaluation ⏳ |

---

## License

TBD.
