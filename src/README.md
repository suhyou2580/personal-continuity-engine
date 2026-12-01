# src/ — 模块骨架

目录结构与 [DECISIONS.md](../DECISIONS.md) 的职责划分一一对应。
**已实现的是 `core/` 里的纯逻辑与参考适配器**；宿主接入与真实引擎绑定在后续阶段。

## 已实现

| 文件 | 职责 | 关键约束 |
|---|---|---|
| `core/text.js` | 归一化、token 估算、截断 | 估算只用于预算，偏保守；生产可注入宿主 tokenMeter |
| `core/envelope.js` | 从宿主消息中取"真实用户输入" | 跳过 runtime context；解析 QQ 桥接信封；取不到就返回空（宁可不注入） |
| `core/turn-buffer.js` | 按 `(sessionId, turnId)` 的**内存**消息缓冲 | 有界（8 轮 / 32 条 / 256KB / 10 分钟）；同轮多 step 追加；按 id 去重 |
| `core/cheap-gate.js` | 捕获前的零成本闸门 | 六类信号；显式"记住/忘掉"标记为 direct（不走批处理） |
| `core/budget.js` | 统一预算账本 | L0/L1/L2/L3 + 合计硬上限；放不下返回 null 不改账本 |
| `core/memory-adapter.js` | Memory Adapter 契约 + 内存参考实现 | search 只读；commitUsage 按 packageId 幂等；history 版本链；两个版本号 |
| `core/retriever.js` | 调 `search`、归一化候选 | 后端故障降级为空，绝不抛给宿主；不做注入标记 |
| `core/composer.js` | 去重 → 分层（L1/L2）→ 预算裁剪（先压表示后丢弃）→ 注入包 | 非 active 不注入；无内容不注空头部；头部/条目共用一个总预算 |
| `core/capture.js` | skip/direct/queue 三分支 + Pending Queue 状态机 | 写入 resolve 前不算入队；失败重试 3 次后记 failed 且不静默；重启可恢复 persisted |
| `core/identity.js` | L0 身份摘要：准入规则、两版本失效、single-flight、写前复检、超时 | 时效性条目不进 L0；deletionEpoch 变立即停用；合成超时/失败绝不回退旧摘要 |
| `core/project-tracker.js` | 项目/决策脉络只读视图：主题版本链、当前值、被替代的决定、按查询找主题 | 只读；不合成、不改状态；topicKey 缺失时退化为单版本 |
| `core/pipeline.js` | 把读路径与捕获链编成 `onPreStep / onTurnEnd / commit / drainCaptures` | preset+scope 门禁；同轮多 step 只注入一次；turn/end 异常不外抛 |
| `host/dsh-plugin.js` | cordis 接线：pre-step 注入、turn/start/end 转给 core | **不注册 `session/flush`**；注入消息带 `personal-continuity` 来源标签；故障降级 |
| `adapters/memory-engine.js` | 真实引擎绑定：字段映射 + 错误归一 + scope 透传 | 目标 anchor-memory ≥ 1.4.0；engine 失败映射为 `backend_unavailable` 让 retriever 降级 |
| `core/errors.js` | 稳定错误码 | 上层只认 code，不认后端措辞 |

## 尚未实现（按 DECISIONS §8 阶段推进）

| 目录 | 职责 | 阶段 |
|---|---|---|
| `cordis.patch.yml` | DSH bundle 安装入口（`plugin_manager install_bundle`） | 3 |
| `capture/` 的持久化接线 | Pending Queue 落 `storageDomain`、批处理调度器（LLM 抽取） | 3–5 |
| `identity/` | L0 合成、缓存、版本复检、失效传播 | 5 |
| `composer/` 的真实接线 | 把 `core/composer.js` 接到 pre-step 与 L0（pre-step 已接，L0 未接） | 4–5 |
| `budget/` | 预算接入宿主 tokenMeter（`core/budget.js` 已可用） | 4 |
| `memory-adapter/` | ~~真实引擎绑定~~ → 已实现于 `adapters/memory-engine.js` | 2 ✅ |
| `tests/fixtures/` | 42 条连续性用例（§7.2 配额）+ Adapter 级运行器（零 LLM） | 6 ✅ |

## 不在这里的东西

- 数据库、索引、向量检索 → 属于 Memory Engine。
- Agent 推理、回复生成 → 属于宿主 Agent。
- 平台连接（QQ / Telegram / …） → 属于各自 Connector，只提供身份与消息。
