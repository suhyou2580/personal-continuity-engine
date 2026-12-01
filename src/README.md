# src/ — 模块骨架（设计阶段，无实现）

目录结构与 [DECISIONS.md](../DECISIONS.md) 的职责划分一一对应。
**当前只有边界，没有代码**；实现从阶段 3 开始。

| 目录 | 职责 | 关键约束 |
|---|---|---|
| `host-adapter/` | 解析宿主消息（含桥接信封）、映射身份、标准化成 PCE 输入 | 信封解析在这里，不在 Hook 层；身份来自宿主，不从文本提取 |
| `capture/` | Turn Buffer、Cheap Gate、Pending Queue、批处理调度 | 只在 `turn/end` 收尾；不阻塞回合；队列必须持久化且失败可见 |
| `identity/` | L0 合成、缓存、版本复检、失效传播 | L0 只收稳定事实；过期条目不得进入；写前复检两个版本号 |
| `retriever/` | 调用 Memory Adapter 做候选召回，决定检索范围/深度 | 只读；不写生命周期标记 |
| `composer/` | 去重、排序、压缩、生成带来源的 Context Package | 注入的东西必须能追溯到记忆 ID |
| `budget/` | 统一预算账本（L0 + L1 + L2 + L3），超限裁剪 | 硬上限；L0/L1 走不同 Hook 但共用一本账 |
| `memory-adapter/` | 对 Memory Engine 的唯一出口 | 禁止读引擎内部表；错误码归一；legacy 接口不暴露 |

## 不在这里的东西

- 数据库、索引、向量检索 → 属于 Memory Engine。
- Agent 推理、回复生成 → 属于宿主 Agent。
- 平台连接（QQ / Telegram / …） → 属于各自 Connector，只提供身份与消息。
