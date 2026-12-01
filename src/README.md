# src/ — 模块说明

目录结构与 [DECISIONS.md](../DECISIONS.md) 的职责划分一一对应。
当前状态见 [docs/STATUS.md](../docs/STATUS.md)。

## 已实现

| 文件 | 职责 | 关键约束 |
|---|---|---|
| `core/text.js` | 归一化、token 估算、截断 | 估算只用于预算，偏保守；生产可注入宿主 tokenMeter |
| `core/envelope.js` | 从宿主消息中取"真实用户输入"与可信 `messageId` | 跳过 runtime context；解析 QQ 桥接信封；取不到就返回空（宁可不注入）；桥接 id 优先于 DSH id |
| `core/scope.js` | scope 约定与解析（1B） | `qq:user/group:<id>`；`sender` 策略只在唯一发送者时推导，多人退回 fixed |
| `core/turn-buffer.js` | 按 `(sessionId, turnId)` 的**内存**消息缓冲 | 有界（8 轮 / 32 条 / 256KB / 10 分钟）；同轮多 step 追加；按 id 去重 |
| `core/cheap-gate.js` | 捕获前的零成本闸门 | 六类信号；显式"记住/忘掉"标记为 direct（不走批处理） |
| `core/budget.js` | 统一预算账本 | L0/L1/L2/L3 + 合计硬上限；放不下返回 null 不改账本 |
| `core/memory-adapter.js` | Memory Adapter 契约 + 内存参考实现 | search 只读；commitUsage 按 packageId 幂等；history 版本链；两个版本号 |
| `core/retriever.js` | 调 `search`、归一化候选 | 后端故障降级为空，绝不抛给宿主；不做注入标记 |
| `core/composer.js` | 去重 → 分层（L1/L2）→ 预算裁剪（先压表示后丢弃）→ 注入包 | 非 active 不注入；无内容不注空头部；头部/条目共用一个总预算 |
| `core/capture.js` | skip/direct/queue 三分支 + Pending Queue 状态机 | 写入 resolve 前不算入队；失败重试 3 次后记 failed；候选带 `source_refs` 与 `scope` |
| `core/extraction.js` | 批处理抽取调度器：取 persisted 候选 → 抽取 → 写引擎 → 标 done | **没 scope 直接 fail**（绝不猜）；默认规则抽取（零模型）；拒收算 skipped 不重试 |
| `core/identity.js` | L0 身份摘要：准入规则、两版本失效、single-flight、写前复检、超时 | 时效性条目不进 L0；deletionEpoch 变立即停用；合成超时/失败绝不回退旧摘要 |
| `core/project-tracker.js` | 项目/决策脉络只读视图：主题版本链、当前值、被替代的决定、按查询找主题 | 只读；不合成、不改状态；topicKey 缺失时退化为单版本 |
| `core/pipeline.js` | 把读路径与捕获链编成 `onPreStep / onTurnEnd / commit / drainCaptures` | preset+scope 门禁；同轮多 step 只注入一次；turn/end 异常不外抛 |
| `host/dsh-plugin.js` | cordis 接线 + 配置装配（config.json / engine 模式 / identity / 存储 / 合成器） | **不注册 `session/flush`**；注入消息带来源标签；故障降级；配置透传 |
| `adapters/memory-engine.js` | 真实引擎绑定：字段映射 + 错误归一 + scope 透传 | 目标 anchor-memory ≥ 1.4.0；失败映射为 `backend_unavailable` |
| `adapters/llm-synthesizer.js` | L0 合成走宿主 `llm.stream` | 空结果/超时/失败抛错（identity 降级不注入）；id 只取输入 |
| `adapters/openai-synthesizer.js` | L0 合成走 OpenAI 兼容端点 | 零依赖 fetch；错误不泄漏 key；同上的输入/输出约束 |
| `adapters/table-store.js` | 把 storageDomain 的 KvTable 适配成 L0 同步 KV | 同步读、异步写、失败静默；返回值副本 |
| `core/errors.js` | 稳定错误码 | 上层只认 code，不认后端措辞 |

## 还没做的（都在 DECISIONS 附录 C.5 有记录）

| 项 | 说明 |
|---|---|
| Pending Queue → `storageDomain` 持久化接线 | 现在队列存储是内存参考实现；宿主需提供 store（与 `identityStoreModule` 同思路） |
| 预算接宿主 `tokenMeter` | `core/budget.js` 自估算；宿主可注入真实计数 |
| 群概况摘要（§10-5） | 当前决策：群 scope 无 L0 |
| 独立 Provider 并发通道（§10-6） | L0 合成与回复共用宿主 `llm.stream` |
| 真模型档 PCE 评测 | 管线已就绪（`PCE_EVAL_LLM=live`），需要 API key |

## 不在这里的东西

- 数据库、索引、向量检索 → 属于 Memory Engine。
- Agent 推理、回复生成 → 属于宿主 Agent。
- 平台连接（QQ / Telegram / …） → 属于各自 Connector，只提供身份与消息。
