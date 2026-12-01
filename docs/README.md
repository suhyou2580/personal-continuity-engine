# docs/ — 预留目录

规划中的文档（等对应阶段开工时再写，避免过早产出会过期的规格）：

| 文件 | 内容 | 时机 |
|---|---|---|
| `adapter-contract.md` | Memory Adapter 的完整方法签名、错误码、`package_id` 幂等语义 | 阶段 2 |
| `host-contract.md` | 事件职责、Turn Buffer 上限、`turn/end` 监听器约束（含 reentrancy） | 阶段 3 |
| `capture-pipeline.md` | Cheap Gate 规则、批处理参数、失败重试与可见性 | 阶段 5 |
| `evaluation.md` | 两层评测的执行方式、42 条用例清单与判定规则 | 阶段 6 |
| `operations.md` | 部署、配置、观测指标、排障 | 阶段 7 |

> 架构层面的决策**只认** [../DECISIONS.md](../DECISIONS.md)；本目录只放实现期细节。
