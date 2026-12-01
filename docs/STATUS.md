# PCE 项目状态（手动维护的快照）

> 本文件是"一眼看清现在到哪了"的入口。设计依据见 [DECISIONS.md](../DECISIONS.md)，
> 模块细节见 [src/README.md](../src/README.md)，评测数字见 [docs/eval.md](eval.md)。

## 快照

| 项 | 值 |
|---|---|
| PCE 版本 | 0.18.0（`package.json`） |
| 引擎版本 | anchor-memory 1.5.0（迁移 001–004） |
| 测试 | `npm test` → **239 / 239 通过** |
| 评测（确定性） | 召回 100%（33/33）、注入正确 100%（42/42）、误注入 0、均 62.6 token |
| 评测（fake LLM） | 同上链路，管线验证（`docs/eval-llm.md`） |
| 评测（真模型） | 未跑，需 `PCE_LLM_API_KEY` |

## 阶段状态（DECISIONS §8）

| 阶段 | 状态 | 落地 |
|---|---|---|
| 0 契约冻结 | ✅ | DECISIONS v0.3 |
| 1A 桥接 messageId | ✅ | `core/envelope.js` → 捕获 `source_refs` |
| 1B per-user scope | ✅ | `core/scope.js` + `scopeStrategy: sender` |
| 2 引擎契约 | ✅ | search / commitUsage / history / scopeVersion / source_refs |
| 3 Host Adapter / 捕获链 | ✅ | `core/capture.js` + `core/extraction.js`（入队→抽取→写库闭环） |
| 4 Hook 接入 | ✅ | `host/dsh-plugin.js`（不注册 `session/flush`） |
| 5 L0 | ✅ | `core/identity.js`（确定性 + 可选 LLM） |
| 6 42 条 Adapter 级回归 | ✅ | `tests/fixtures/continuity-cases.mjs` |
| 7 项目/决策追踪 | ✅ | `core/project-tracker.js` |
| PCE 级评测 | 🟡 | 确定性 + fake 已跑；真模型待 key |

## 怎么跑

```bash
npm run verify                # 一条命令：测试 + 真引擎评测（推荐）
npm test                      # 239 个用例，零依赖
npm run eval                  # 真引擎评测 → docs/eval.md（需本地 anchor-memory）
PCE_EVAL_LLM=fake npm run eval    # LLM 管线验证 → docs/eval-llm.md
PCE_EVAL_LLM=live PCE_LLM_BASE_URL=... PCE_LLM_API_KEY=... PCE_LLM_MODEL=... npm run eval
```

## 剩余（按优先级）

1. **真模型档评测**：有 API key 即跑，产出与 deterministic 的对照。
2. 可选：群概况摘要、独立 Provider 并发通道（DECISIONS §10）。

> 队列持久化、重启恢复、宿主 tokenMeter 计价都已就绪；
> 唯一剩下的"必做项"是真模型评测，它需要外部凭据。

## 发布前检查

- [x] `npm test` 全绿
- [x] `npm run eval` 产出数字
- [x] 全仓 UTF-8 体检（`package-contract.test.mjs`）
- [x] bundle 可安装（`plugin_manager install_bundle` 接受；运行中进程需重启激活）
- [ ] 真模型评测（需 key）
