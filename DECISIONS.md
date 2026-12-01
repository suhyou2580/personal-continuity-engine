# Personal Continuity Engine（PCE）架构决策记录

**版本：** v0.3（草案；三条关键源码事实已复核，见附录 A-10～A-12）
**日期：** 2026-12-02
**状态：** 决策已定稿于本文，**尚未开始实现**
**依据：** 三轮半架构审查 + 对 DSH 宿主源码（`@deepseek-ai/dsh-*`）与 Memory Engine（`anchor-memory` v1.2.0）的代码核验
**适用范围：** PCE 与 Memory Engine 的边界、接口契约、运行时约束、评测与阶段顺序。**不含实现代码。**

> 读本文前请先看 §0.2「事实基线」。本文中所有"宿主行为"的结论都标注了源码位置（附录 A），
> 没有标注的属于产品判断，不是代码事实。
>
> **审查口径**：v0.2 的修订来自对 v0.1 的**内部一致性审查**（不是逐行复核源码）。
> 附录 A 的源码事实以 §0.2 所述代码审计为依据；若要据此开工，建议先对附录 A 抽 2–3 条复核。

---

## 0. 读前须知

### 0.1 名词

| 名词 | 指代 |
|---|---|
| **Memory Engine** | 现有引擎：`D:\QQ(BOT)\plug-in\anchor-memory`（GitHub `suyou2580/agent-anchor-memory`，v1.2.0） |
| **PCE** | 本文件描述的 Personal Continuity Engine（新仓库，`D:\QQ(BOT)\GitHub\personal-continuity-engine`） |
| **Connector** | 平台侧适配（QQ Bridge / 未来的 Telegram 等）：只负责把**可信身份**与**消息**交给宿主 |
| **Host Adapter** | PCE 插件内部的适配层：解析宿主消息（含桥接信封）、映射身份、标准化成 PCE 输入 |
| **Turn Buffer** | **仅内存**：按 `(session_id, turn_id)` 索引的本轮消息缓冲（短生命周期，不落库） |
| **Pending Queue** | **持久化**：待抽取的捕获候选（落 `storageDomain`，重启后可恢复） |
| **L0/L1/L2/L3** | 核心身份认知 / 经历 / 关联与演变 / 原始证据引用（原实施说明 §4.2） |

### 0.2 事实基线（决定架构的现实约束）

1. **一个 Agent 请求只允许一个注入主体**——目前是引擎的 `agent/pre-step`；拆分后是 PCE。
2. **引擎不保存原始聊天正文**：`privacy.storeRawMessages` 配 true 直接报错；`canonical_text` ≤400 字；审计表禁止写正文。这是**架构性隐私边界**，不是未实现项。
3. **引擎缺少**：向量/混合检索、归档、备份恢复、per-user scope、`history()`、`source_refs` 多值、scope 版本号；`runDaily` 无调用者（维护任务事实上未运行）。
4. **DSH 宿主**：`agent/pre-step` 的 `payload.messages` = 本步 claim 到的收件箱消息；`session/flush` 处于模型请求/工具执行的关键路径且 **fail-closed**；`turn/end` 在 finally 中必发；`agent/error` **不覆盖 abort**；`system-prompt/assemble` 在 pre-step 之前、每个 step 各跑一次；`session/event` 是 post-commit、fire-and-forget 的日志事件流。
5. **宿主已提供**：`llm.prepareCall/stream`（可做一次性合成，不必造 Agent）、`storageDomain`（带版本的持久化域存储）、`tokenMeter`（真实 token 估算）。
6. **今天是两个进程写同一个 SQLite**（Host 进程 + QQ Bridge 的 MCP server，WAL + busy_timeout 5s）。PCE 不改变这个前提。

---

## 1. 架构决策（C1–C14）

| 编号 | 决策 | 优先级 |
|---|---|---|
| C1 | 注入由 PCE 独占；引擎 `adapter.autoInject=false`。`agent/pre-step` 只解决"取到本步消息"，**桥接信封仍由 Host Adapter 解析** | P0 |
| C2 | PCE 的 `session/flush` 监听器**任何情况下都不得 reject** | P0 |
| C3 | `session/flush` 内禁止：IO、LLM、网络、等待批处理、等待复杂异步写入 | P0 |
| C4 | `agent/pre-step` 建立**有界** Turn Buffer（按 `(session_id, turn_id)`，支持同轮多 step 追加） | P0 |
| C5 | 回合结束捕获使用**唯一触发点 `session/event` → `turn/end`**，以 `(session_id, turn_id)` 幂等；原三路兜底作废 | P0 |
| C6 | 群聊只使用群 scope 记忆 | P0 |
| C7 | 群聊不注入个人 L0、不注入 PCE Persona（角色表现由宿主角色卡负责） | P0 |
| C8 | `source_version` 与 `deletion_epoch` 分离（见 §3.5） | P0 |
| C9 | `deletion_epoch` 变化 → **下一次 `system-prompt/assemble` 起**禁止注入旧 L0 | P0 |
| C10 | L0 重建超时（目标 30s）后**保持不注入**，不回退旧摘要 | P0 |
| C11 | `search()` 与 `commit_usage()` 分离；统计口径改在引擎内实现（见 §3.3） | P1 |
| C12 | `scope_version(scope)` 必须是**单行查询**（主键/唯一索引） | P1 |
| C13 | L0 合成直接用宿主 `llm.prepareCall/stream`，不创建 Agent；**优先**独立 Provider/并发通道，宿主不支持独立通道时不承诺 30s（超时规则不变） | P1 |
| C14 | L0 缓存放 `storageDomain`（仅派生认知，不存事实） | P1 |

### 1.1 本轮修订（并入，不保留双方案）

- **K1（同意）**：捕获链从「turn-stopping + agent/error + status idle」三路兜底改为 `session/event` 的 `turn/end` 单点。理由见附录 A-2/A-4。
- **K4（选前者）**：检索与注入统计在 Memory Engine 内实现，不搬到 PCE。理由：引擎单独运行时仍可观测；`memory_health` 历史指标连续；其它 Agent 接入不必重复实现统计。

---

## 2. 事件与 Hook 契约（PCE ↔ Host）

### 2.1 事件职责表

| 事件 | PCE 职责 | 是否在宿主关键路径上 |
|---|---|---|
| `session/event` → `turn/start` | 初始化 Turn Buffer（内存，有界） | 否（同步初始化，微秒级） |
| `agent/pre-step` | Host Adapter 解析消息 → 追加 Buffer → Cheap Gate → 检索 L1/L2 → Context Composer → 注入 | 是（waterfall，本来就要等） |
| `system-prompt/assemble` | 注入 L0（读缓存 + 校验 `scope_version`） | 是（每 step） |
| `session/event` → `turn/end` | 收尾 Buffer、组装候选、**异步发起**入队持久化（不 await）、清理 Buffer | **否**（emit，宿主不 await） |
| `session/flush` | 近乎空操作 | 是（fail-closed），绝不 reject |

### 2.2 不变量

1. **幂等键** = `(session_id, turn_id)`；`turn/end` 重复触发只处理一次。
2. `turn/end` 监听器**全量 try/catch**，不向宿主传播异常、不阻塞回合结束、不产生 unhandled rejection。
3. `turn/end` 内**不做 LLM 抽取**；只做"结束 Buffer + 组装候选 + 发起持久化"。
4. 持久化在 `turn/end` **发起**，监听器内部**可以 `await`**（宿主不 await 监听器，见 §2.5.2）；**禁止同步 I/O**（JSON 序列化要小、写盘走异步）；写入 resolve 前候选**不得**标记 `persisted`。
5. `turn/end` 的 `reason.kind`（`completed / error / aborted / max-tokens` …）**只进日志与指标**；**不影响任何分支**——不影响 Buffer 清理、不影响队列收尾、不影响是否计入统计。未来新增 kind 不得改变行为。
6. 插件中途加载（有 `turn/end` 无 `turn/start`）→ 跳过并计 `capture_skipped_no_buffer`，不报错。
7. `session/event` 覆盖所有会话（含编码会话、子 Agent）→ **必须先过 preset/scope 门禁**，否则会把 QQ 记忆注入无关会话。
8. **Turn Buffer（内存）与 Pending Queue（持久化）是两个结构**，实现时不得合并；Buffer 丢失可接受（见 §2.5），Queue 丢失不可接受。

### 2.3 Turn Buffer（内存）

- 结构：`Map<sessionId, Map<turnId, { messages[], bytes, startedAt }>>`。
- 上限：轮次数 ≤ 8、每轮消息 ≤ 32、总字节 ≤ 256KB，LRU 淘汰。
- 追加规则：同轮多 step 追加而非覆盖；按消息 ID 去重；保持顺序；TTL 兜底清理（10 分钟）。
- 生命周期：`turn/start` 建 → 每步追加 → `turn/end` 消费后删除。
- 进程崩溃丢 Buffer 是**可接受边界**：最多丢"当前未结束的回合"。

### 2.4 L0 在 system prompt 中的位置

- 用 `systemPrompt.section/context` 注册，**顺序排在最末（数值最大）**：L0 变更只会失效它之后的 suffix，而不是整段系统提示；否则每次 L0 更新都会打掉前缀缓存。
- L0 内容为**单个稳定块**（不拆多段），换行/前缀固定，减少缓存抖动。
- `storageDomain` 中 L0 缓存**只允许 PCE 单写**；同一 scope 的合成必须**串行化**（§4.5）。

### 2.5 两段式捕获与持久化（v0.2 修订）

```
agent/pre-step
  ├─ Host Adapter 解析 → 追加 Turn Buffer（内存，不落盘）
  ├─ Cheap Gate（只打标记：may_capture = true/false）
  └─ 检索 + 注入（与捕获无关）

session/event → turn/end
  ├─ 取 Buffer 快照 → 组装 CaptureCandidate（含 turn_id / messages / gate 标记）
  ├─ 入 Pending Queue：创建候选（status=pending）→ 发起 storageDomain 写
  │    └─ 监听器内部 await 该写入（宿主不 await 监听器，故不阻塞回合，附录 A-10）
  ├─ 写入成功 → status=persisted（此刻才算"可靠入队"）
  └─ 清理 Buffer（无论写入是否完成都可清）

批处理调度器（30 分钟 / 10 条 / daily 上限）
  └─ 从 Pending Queue 取候选 → LLM 抽取 → 写引擎 → 标记完成
```

#### 2.5.1 为什么不把"入队持久化"提前到 pre-step

审查建议把持久化入队放在 `pre-step`、`turn/end` 只做轻量收尾。**本文件不采纳**，理由：

1. **pre-step 时回合尚未完成**：同一 turn 可能有多个 step（工具调用循环），每步的消息集合只是部分；在 pre-step 入队会把"半轮"当成候选，后续步骤要么重复入队、要么需要按 step 合并——复杂度高于收益。
2. **与已接受的崩溃边界冲突**：`turn/end` 是 emit（宿主不 await），因此在其中发起异步写**本身不阻塞回合**；真正会阻塞的是同步 I/O，这一条已写进不变量 4。崩溃窗口最多丢"当前未结束的回合"，这与审查方先前接受的"未完成缓冲丢失可接受"一致。
3. **Cheap Gate 的判断需要完整回合**：只有拿到整轮消息（含模型回答）才能可靠判断"这轮是否有值得记的变化"。

> 结论：保留"`turn/end` 组装 + 异步发起持久化"，并把 v0.1 里"同步写入"的措辞改成"异步发起、不 await 宿主路径"。两结构的区分（Buffer / Queue）单独写进不变量 8。

#### 2.5.2 持久化可靠性（v0.3 修订）

审查指出 v0.2 的矛盾：不变量 8 说"Queue 丢失不可接受"，而 §2.5 又说"turn/end 不等待持久化"。修正如下：

1. **不把"发起写入"当成"已入队"**。候选状态机：`pending → persisted → extracting → done | failed`；只有 `persisted` 才允许被批处理取走。
2. **监听器内部 `await` 写入**。`session/event` 的派发方不 await 监听器（附录 A-10），所以在监听器里 `await domain.put(...)` **不阻塞回合**；而 `storageDomain` 的写入语义是"**resolve 即已持久**"（附录 A-12），窗口因此缩小到"写入进行中"。
3. **失败必须可见**：写入失败 → 候选保持 `pending` 并重试（指数退避，上限 3 次）；仍失败 → 记 `queue_write_failed` + 计数指标，**不得静默丢弃**；进程重启后从 `storageDomain` 读回 `pending` 候选重新落盘。
4. **MVP 可接受边界（明确记录）**：进程在"候选已创建、写入尚未 resolve"之间崩溃 → 该回合丢失。不为此引入事务日志或第二套存储。
5. **监听器实现约束**（附录 A-10）：
   - 监听器是在 `session.append` 内部**同步调用**的 → 同步部分必须极小（只做 type 判断 + 取 Buffer 快照），**禁止同步 I/O**；
   - **禁止在监听器里调用 `session.append`**（会触发 "session append cannot reenter while another append is being published"）；
   - 只处理 `turn/start` / `turn/end` 两种 type，其余立即返回（每个 append 都会命中该监听器，这是热路径）；
   - 自己 try/catch（宿主虽会兜住并记 warn，但不要把噪音留在宿主日志里）。

---

## 3. Memory Engine 契约（PCE ↔ Engine）

### 3.1 引擎现状（v1.2.0，作为 Adapter v0 基线）

> **实现进度（v0.4 附录 C）**：本文 §3.2 的新增接口已在引擎 **v1.5.0** 全部落地
> （`search` / `commitUsage` / `history` / `scopeVersion` / `source_refs`），
> 迁移 002–004 已随版本发布。下文 v1.2.0 的描述保留为设计时的基线快照。

已有门面（`src/service.js`）：`write / writeStructured / recall / recallForInjection / remember / forget / correct / list / detail / confirm / daily / weekly / integrity / rebuildIndex / cleanupCandidates`。

**PCE 只允许通过 Adapter 调用以上门面与新接口，禁止直接读写引擎内部表结构。**

### 3.2 新增 / 调整接口

```text
search(query, { scope, filters?, limit, includeHistorical?, requestId? }) -> {
  candidates: Candidate[],      // node_id / type / score / relevance / summary-preview / state / valid_until
  meta: { candidates, latency_ms, degraded }
}

commit_usage({ scope, packageId, injectedIds, injectedTokens, usedTokens?, now? }) -> { ok, counted }

history({ scope, nodeId } | { scope, topicKey }, { limit? }) -> {
  topic_key, order: 'asc', versions: [
    { node_id, state, created_at, superseded_by, canonical_preview }
  ]
}

scope_version(scope) -> { source_version, deletion_epoch, updated_at }

write(...) 的 source_refs 字段（多值）
```

| 接口 | 语义 | 副作用 | 幂等 |
|---|---|---|---|
| `search` | 候选召回：不做注入预算裁剪，`limit` 为候选上限；支持 `includeHistorical` | **写检索统计**（§3.3）；**不写** `last_recalled_at` / `strength`；不做注入标记 | **查询语义**：只读、可重复（同条件同结果）；**统计语义**：每次实际调用计数（**非幂等副作用**）；重试去重用 `requestId` |
| `commit_usage` | 声明本次**成功注入**的内容 | 写注入统计；对 `injectedIds` 执行"注入标记"（§3.4） | 按 `package_id` 幂等 |
| `history` | 同主题版本链 | 无 | 幂等 |
| `scope_version` | 单行读版本号 | 无 | 幂等 |
| `write(source_refs)` | 一条记忆可关联多个来源（消息/会话/外部 ID） | 无 | 按既有去重规则 |

`history` 细则：
- `nodeId` 与 `topicKey` **二选一**，同时传入 → `invalid_argument`。
- 默认返回**全部版本**（`active / superseded / cancelled / expired`），`deleted` 仅返回墓碑标记（`state='deleted'`，不含正文）。
- 排序固定为 `created_at ASC`（决策历史需要时间正序）；`limit` 默认 20、上限 100。

`recall()` / `recallForInjection()` **保留但 PCE 不使用**（供引擎自身插件在 `autoInject=true` 时使用；契约上标注为 legacy）。

### 3.3 统计口径（K4）

| 字段 | 写入方 | 含义 |
|---|---|---|
| `retrieval_calls` | `search` | 检索次数（每次实际调用计 1） |
| `retrieval_latency_ms` | `search` | 检索耗时（P50/P95 由其汇总） |
| `retrieval_candidates` | `search` | 候选数量 |
| `injection_count` | `commit_usage` | 实际注入次数（= package 数） |
| `injected_tokens` | `commit_usage` | 实际放进上下文的 token 数 |
| `used_tokens` | `commit_usage`（可选） | **能确认被实际使用**的 token 数；无宿主反馈时留空 |

两条硬规则：
1. `injected_tokens ≠ used_tokens`：注入不等于使用，不得互相替代；无反馈时 `used_tokens` 计为未知，不得用注入值填充。
2. 统计 kind 复用现有 `recall_stats(kind, value)`，**不新增数据库**；`package_id` 幂等需要**一张小表或唯一索引**（允许新增表，不允许新增数据库）。

> 字段共 **6 个**；其中 `retrieval_latency_ms` 以样本序列存储，汇总时输出 P50/P95 两个数，
> 因此 `weeklyMetrics()` 展示层会看到 7 个数字，但统计字段仍是 6 个。

### 3.4 注入标记语义（原来叫"使用标记"）

引擎当前唯一写"用过"的地方是 `recall()`：更新 `last_recalled_at`、`strength_base`（+`recallBoost`，封顶 1）、`strength_base_at`，阶段非 `full` 时回升一级。这些值驱动强度衰减、阶段降级、200 天清理候选。

PCE 接管后**没有任何路径再调用 `recall()`**，因此：

> **`commit_usage` 必须接管这段"注入标记"**：对 `injectedIds` 更新 `last_recalled_at`、强度基准与阶段回升。

**语义澄清（v0.2）**：
1. 这套标记的含义是「**成功注入并获得上下文曝光**」，**不是**「模型实际使用了这条记忆」。
2. 列名 `last_recalled_at` 保留以兼容，语义即"最近一次成功注入时间"；后续大版本迁移时再改名为 `last_injected_at`。
3. 强度回升按"成功注入"计算（沿用引擎既有行为）。
4. **`used_tokens` 不得反向影响强度/阶段**，除非将来有可靠的使用反馈机制；否则等于让引擎猜测模型是否用了某条记忆。
5. `search` 绝不能写这些值（否则"检索过就算用过"，衰减曲线失效）。

### 3.5 版本号与失效传播

| 版本 | 递增触发 | 对 L0 的影响 |
|---|---|---|
| `source_version` | `write`（含结构化）、去重更新、`confirm(true)`、`correct`（新节点）、`expire` | 标记 `stale`，**惰性**重合成 |
| `deletion_epoch` | `forget`、`confirm(false)`、`correct`（**旧节点被 supersede**） | **立即**禁止注入旧 L0，异步重合成 |

细则：
1. **`expire` 只递增 `source_version`，且 L0 准入规则保证过期信息不可能进入 L0**（§4.2：L0 只收 `valid_until IS NULL` 的条目）。这样"过期信息进 L0"在结构上不可能，而不是靠版本号兜底。
2. 若某条误入 L0 的时效性条目被发现，PCE 用 L0 缓存的 `referenced_ids` 做一次自检（见 §4.3），命中则本地失效——这是兜底，不是主路径。
3. **删除与 `deletion_epoch++` 必须在同一个事务内**（引擎 forget 阶段 1 已是单事务，加一行即可）。
4. 版本按 **scope** 维护（`scope_versions(scope PK, source_version, deletion_epoch, updated_at)`），不全局递增。
5. **"立即"的真实边界**：删除由 QQ Bridge 进程的 MCP 工具触发，PCE 在 Host 进程**收不到进程内事件** → 只能靠"每次 `system-prompt/assemble` 读一次 `scope_version`"。语义是「**下一次 assemble 生效**」；**同一步内已注入的 L0 无法撤回**。验收按此措辞。
6. 只有**个人/私聊 scope 存在 L0**；群 scope 无 L0（C6/C7），群内删除不需要失效任何 L0。

### 3.6 迁移与兼容

- 新增迁移 `002`：`scope_versions` 表、`node_sources` 表（或 `source_refs` 列）、`commit_usage` 幂等表/唯一索引。
- 现有 `recall_stats` 无需改 schema（kind 可变）。
- `memory_health` 输出保留，但周指标改读 §3.3 的 6 个字段。旧字段（`recall_total` 等）的处置**留到实现阶段决定**，不在此扩大迁移范围（§10 未决项 3 跟进）。

---

## 4. L0 规则

### 4.1 缓存结构（v0.2：去掉 `identity_version`）

```json
{
  "scope": "qq:user:2077884862",
  "source_version": 12,
  "deletion_epoch": 4,
  "summary": "...",
  "referenced_ids": ["M_xxx", "M_yyy"],
  "updated_at": "...",
  "cache_status": "valid | stale | rebuilding | disabled"
}
```

> **删除 `identity_version`（审查 P0-3，采纳方案 B）**：MVP 不做身份合并/解绑/外部身份重映射；
> 身份即 scope（`qq:user:<id>`）。真有身份迁移需求时，走"新 scope + 显式迁移"，而不是第三套版本号。
> `referenced_ids` 只用于审计与兜底自检（§3.5-2），不参与主判定。

### 4.2 准入规则

- L0 只收：`state='active'` 且 `valid_until IS NULL` 的**稳定事实**（身份/偏好/背景/活跃项目概况）。
- **时效性条目（plan / task / 带日期的 commitment）一律不进入 L0**，一律走 L1 动态召回。
- 这样 `expire` 与 L0 解耦：过期只影响 L1，"过期信息进 L0"结构上不可能。

### 4.3 注入判断

- `deletion_epoch` 不一致 → **不注入**，异步重合成；
- `source_version` 不一致 → 旧 L0 可用（`stale`），择机重合成；
- 一致 → 直接用；
- 兜底自检：若 `referenced_ids` 中有节点已 `deleted/expired`，本地置 `disabled` 并重合成（正常情况不会触发）。

### 4.4 合成

- `llm.prepareCall` + `llm.stream`；**独立模型配置 + 独立超时（建议 10s）**。
- **不承诺独立请求队列**：宿主若不支持独立 Provider/并发通道，合成可能排在主对话之后 → 此时仍必须遵守"超时/失败则不注入旧摘要"，不得为了赶时间回退旧缓存。
- 输出校验通过后才替换缓存。

### 4.5 并发安全（v0.3 修订：两个版本号都要复检）

- 同一 scope 的 L0 合成**串行化**（每 scope 一个互斥/单飞任务）。
- 写入前**再次校验 `scope_version` 的两个版本号**：

| 写前复检结果 | 处理 |
|---|---|
| `source_version` 与 `deletion_epoch` 均一致 | 允许写入 |
| `deletion_epoch` 变化 | 丢弃结果 → `disabled` → 重新合成 |
| 仅 `source_version` 变化 | 丢弃结果 → `stale` → 择机重新合成 |

- 理由（审查 P1）：只检查 `deletion_epoch` 时，"A 用旧快照完成合成、覆盖掉 B 写入后应生成的新摘要"的问题仍然存在。
- 不需要 CAS，不需要新数据库。

---

## 5. 可见性与隐私

| 场景 | 个人 L0 | PCE Persona | 群 scope 记忆 |
|---|---|---|---|
| 私聊 | 允许 | 暂不由 PCE 提供 | 不默认读取 |
| 群聊 | **禁止** | **禁止** | 允许 |
| Web 个人空间 | 允许 | 按配置 | 按授权 |
| 其他 Agent | 按授权 | 按配置 | 按授权 |

附加约束：
1. **群 scope 的记忆不能自动进入个人 scope**；MVP **不做自动跨 scope 提升**：群经历只进群 scope，要变个人记忆走显式指令（"记住这个"）。
2. 群聊角色表现由宿主角色卡负责（实测桥接已注入约 15.7k 字角色卡），PCE 不重复注入。
3. 来源指针不等于原始证据：取不到时返回 `SOURCE_UNAVAILABLE` / `SOURCE_DELETED`，**必须明说只有摘要**，不得假装读过原文。

---

## 6. 成本与经济性（硬约束）

| 预算类别 | 上限（首轮实验） |
|---|---|
| L0 | 150–300（目标 200） |
| L1（当前问题关联） | 300–700（初始目标 300） |
| L2（项目/决策脉络） | 0–400（初始目标 100） |
| L3（原始证据） | 默认 0 |
| **PCE Global Budget（合计上限）** | 1400（初始运行目标 600） |

1. L0 与 L1/L2 走不同 Hook，但**共用一个预算账本**；引擎的 `maxMemoryTokens` 不再作为最终注入预算（降级为候选上限）。
2. Cheap Gate 先判是否值得捕获（长期偏好、项目状态变化、新决定、显式记住、重要事件、需更新的旧记忆），否则跳过。
3. 批处理参数：`batch_interval` 30 分钟、`batch_size` 10 条候选、`daily_llm_limit` 拆成**合成次数 / 抽取次数**两个计数。
4. 显式记住 / 明确纠错 / 明确删除**不进批处理队列**，直接走引擎的记忆管理接口。
5. 前缀缓存：L0 变更会换掉 system prompt 的 suffix，因此 L0 更新要低频；L0 section 排最末（§2.4）。

---

## 7. 评测

### 7.1 两层

- **Adapter 级（零 LLM，纯本地）**：消息解析、scope 隔离、检索结果、版本链、注入内容、token 预算、删除传播、无关记忆过滤。
- **PCE 级（少量 LLM）**：L0 合成质量、身份认知准确性、项目发展理解、决策变化理解、经历归纳、拒绝无依据推断。

### 7.2 42 条中文用例规范（8/10/8/8/8）

每条用例必须**自带初始状态与操作序列**，不能只给最终问题。字段：

```json
{
  "case_id": "continuity_001",
  "requires_llm": false,
  "setup": {
    "scope": "qq:user:test_001",
    "memories": [
      { "local_ref": "m1", "type": "fact", "text": "...", "source": "user_explicit", "at": "2026-11-01" },
      { "local_ref": "m2", "type": "plan", "text": "...", "valid_until": "2026-11-10" }
    ],
    "l0": { "mode": "auto | preset", "summary": "..." }
  },
  "operations": [
    { "op": "write", "text": "..." },
    { "op": "correct", "target": "m1", "text": "..." },
    { "op": "forget", "target": "m2" },
    { "op": "switch_identity", "to": "qq:user:test_002" },
    { "op": "tick", "days": 30 }
  ],
  "current_message": "...",
  "adapter_assertions": {
    "expected_retrieval": true,
    "expected_memory_refs": ["m1"],
    "forbidden_memory_refs": ["m2"],
    "expected_injection": true,
    "max_tokens": 700,
    "expect_no_l0": false,
    "expect_source_unavailable": false
  },
  "pce_assertions": {
    "expected_understanding": "...",
    "expected_answer": "...",
    "forbidden_inferences": ["..."]
  }
}
```

**必须覆盖的中间态（不能只看最终回答）**：
1. 删除后的**下一次 assemble 不再注入 L0**（§4.3 / §7.3-1）；
2. 纠正后的**旧值不得出现在检索结果**；
3. 过期条目的**状态变更发生在 tick 之后、注入之前**；
4. 身份切换后**旧 scope 的记忆不可见**；
5. 群聊会话中**任何个人事实/L0 都不出现**。

### 7.3 必跑验收项（按重要性排序）

1. **删除传播**：删除前旧 L0 正常注入 → 删除提交后 `deletion_epoch` 立即 +1 → 下一次 `assemble` 不再注入旧 L0 → 新 L0 合成成功后恢复 → 超 30s 仍不注入 → 模型调用失败不得让旧摘要复活。
2. **信封回归**：输入 7,000 字桥接信封，断言检索 query 只含抽取后的真实消息正文。
3. **不双击注入**：PCE 接管后，单个请求中只出现一条注入消息。
4. **flush 安全**：注入人为故障后，模型请求与工具执行仍正常。
5. **群聊隔离**：群会话中不出现任何个人事实/L0。
6. **并发合成**：同 scope 两个合成任务并发时，旧快照不得覆盖新结果（§4.5），且 `source_version` 单独变化也要拦截。
7. **候选持久化可靠性**：模拟写入失败 → 候选保持 `pending` 并重试；最终失败产生 `queue_write_failed` 且不静默；重启后 `pending` 候选可恢复（§2.5.2）。

---

## 8. 阶段与顺序

| 阶段 | 工作 | 前置 / 完成条件 |
|---|---|---|
| 0 | 引擎审计与接口确认（已有 `AUDIT-anchor-memory.md` + v1.2.0 修复） | — |
| **1A** | QQ Bridge 传可信身份（userId）+ 消息 ID | 先提交 `D:\qq-bridge` 现有改动；改动单独一次提交可回滚 |
| **1B** | Memory Engine 实现 **per-user scope 与隔离**（含跨用户隔离测试） | 1A 完成；**独立于阶段 2 的接口改造** |
| 2 | 引擎补 5 个接口（`search/commit_usage/history/scope_version/source_refs`）+ 迁移 002 | 1B 完成 |
| 3 | PCE Host Adapter + Memory Adapter v0 + Turn Buffer + `turn/end` 捕获链 | 阶段 2 |
| 4 | Hook 接入、关闭引擎自动注入、基础注入闭环 | 阶段 3 |
| 5 | L0 合成、两个版本号、失效传播、并发串行化 | 阶段 4 |
| 6 | 42 条用例的 Adapter 级回归（零 LLM） | 阶段 4 |
| 7 | Project/Decision Tracker、PCE 级评测 | 阶段 6 |

> **阶段 1 拆分说明（v0.2）**：1A 只改桥接（身份 + messageId），1B 只改引擎（scope 隔离），
> 两者可并行但都必须早于阶段 2；否则会出现"身份系统建好了，底层引擎仍无法隔离"的返工。
> 1B 的验收必须包含跨用户隔离测试（A 用户的记忆不出现在 B 用户的检索结果里），不能只看 scope 参数是否传通。

---

## 9. 不做的事（明确排除）

1. 不新建第二套数据库；不重建存储层。
2. 不建第二套事实存储（事实只在引擎）。
3. 不保存原始聊天正文（L3 只存来源指针）。
4. 不允许双重上下文注入。
5. 不每轮调用 LLM（捕获走 Cheap Gate + 批处理；L0 走惰性/防抖）。
6. 不自动跨 scope 提升记忆。
7. 不依赖向量/混合检索、归档、备份恢复（引擎今日没有）。
8. 不把 `runDaily` 当作已运行能力（无调用者；需要时由宿主调度触发）。
9. 不做身份合并/解绑（MVP 身份即 scope，因此不引入 `identity_version`）。

---

## 10. 未决项（实现前需确认）

1. `storageDomain` 单 scope 一条记录 vs 分片，容量与写入延迟需实测（L0 目标 <1KB/scope）。
2. L0 section 的最终排序数值（需在真实 system prompt 上验一次缓存命中）。
3. 引擎 `memory_health` 的旧统计字段是保留一版兼容还是直接废弃。
4. `used_tokens` 的宿主反馈通道（是否由 PCE 在回复后回写）在 MVP 是否实现。
5. 群 scope 是否需要"群概况"摘要（当前决策：无 L0，仅 L1/L2）。
6. 宿主是否支持**独立 Provider 并发通道**（决定 C13 的 30s 能否成为承诺）。

---

## 附录 A：源码依据

| 编号 | 位置 | 结论 |
|---|---|---|
| A-1 | `dsh-agent-loop/lib/index.js:902-916` | `preStep` 先 `inbox.claim`，再 `systemPrompt.assemble`，然后派发 `agent/pre-step`；`payload.messages = claimed`；`next()` 默认 `[...claimed, runtimeContext]` |
| A-2 | `dsh-agent-loop/lib/index.js:999` | `turn-stopping` 仅在 `turnEnds && inbox.nextStep.length === 0` 时 `await dispatch.serial`；出错/中断会跳过 |
| A-3 | `dsh-agent-loop/lib/index.js:943 / 1027` | `turn/start` 与 `turn/end` 均通过 `session.append` 写入日志；`turn/end` 在 `finally` 中，带 `reason` |
| A-10 | `dsh-session/lib/index.js:1224-1237 / 1439-1482` | `Session.append` 在写入 `log` 后**同步派发** `session/event`：`collectSessionCallbacks` = `ctx.events.dispatch("emit", …)`，`invokeContainedSessionObservers` 逐个同步调用；监听器返回的 Promise **不被 await**，rejection 被 `.catch` 记录为 warn（不会上抛）；监听器在 `entry.appending = true` 期间运行 → **再调 `append` 会抛 reentrancy 错误**；只有 live session（有 entry）才派发；事件 `data` 为 deepFrozen 快照 |
| A-11 | `dsh-storage-domain/README.zh.md:12/73/88-90` | `storageDomain` 写入语义：**每次写入在 resolve 前已达持久状态**；每个领域一条写入链（`put/delete/update/global.set` 排队）；读取同步取自内存；`domain/changed` 在提交后发出，监听器异常被隔离 |
| A-12 | 同上 | 因此 `await domain.put(...)` = "已落盘"；进程在 resolve 前崩溃仍会丢那次写 → 作为 MVP 可接受边界 |
| A-4 | `dsh-agent-loop/lib/index.js:880 / 1012` | `agent/error` 只由 `throwError()` 发出；abort 分支直接 `throw`，**不发 agent/error** |
| A-5 | `dsh-agent-loop/lib/index.js:798` | `agent/status` 仅在状态变化时 emit（`idle ⇄ running`） |
| A-6 | `dsh-session-checkpoint-policy/lib/index.js` | `llm/stream`、`tools/execute`、`agent/pre-step` 三处调用 `sessions.flush`；注释明确 fail-closed：拒绝则下游不执行 |
| A-7 | `dsh-session/lib/index.js`（`flush`） | 并行等待所有 listener，任一 reject 即向调用方抛出 |
| A-8 | 宿主服务目录（`cordis_inspect`） | `llm.prepareCall/stream`、`storageDomain`、`tokenMeter`、`systemPrompt.section/context/assemble`、`sessionReferenceResolver` 均存在 |
| A-9 | 引擎 `src/service.js`（v1.2.0） | `recall()` 内更新 `last_recalled_at`/强度/阶段回升并写 6 类统计；`forget` 两阶段；`correct` supersede；`confirm(false)`→cancelled；`expire` 依 `valid_until` |

---

## 附录 B：v0.2 审查对照

| 审查项 | 结论 | 处理 |
|---|---|---|
| P0-1 Pending Queue 持久化时机 | **部分采纳** | 不把入队提前到 pre-step（§2.5.1 说明原因）；改措辞为"异步发起、不 await、禁止同步 I/O"，并把 Turn Buffer 与 Pending Queue 明确区分为两个结构（不变量 8） |
| P0-2 expire 只增 source_version | **采纳，换方案** | 不改 expire 语义，改为 L0 **准入规则排除时效性条目**（§4.2），使"过期信息进 L0"结构上不可能；`referenced_ids` 仅作兜底自检 |
| P0-3 identity_version 未定义 | **采纳方案 B** | 删除该字段（§4.1），MVP 身份即 scope |
| P0-4 阶段 1/2 边界 | **采纳** | 拆成 1A（桥接）/ 1B（引擎 scope）/ 2（接口+迁移），1B 附跨用户隔离验收（§8） |
| P1-1 search 幂等表述 | **采纳** | 拆成"查询语义只读可重复 / 统计语义每次计数"，加 `requestId` 重试去重（§3.2） |
| P1-2 commit_usage 生命周期语义 | **采纳** | 改名"注入标记"，明确 `used_tokens` 不得影响强度（§3.4） |
| P1-3 L0 单写者不足 | **采纳** | 同 scope 合成串行化 + 写前复检版本（§4.5） |
| P1-4 独立配置 ≠ 独立队列 | **采纳** | C13 改为"优先独立通道，不承诺 30s；超时规则不变"（§1、§4.4） |
| 小-1 reason.kind 不参与分支 | **采纳并加强** | 明确不影响 Buffer 清理与队列收尾（不变量 5） |
| 小-2 测试用例规范不完整 | **采纳** | §7.2 补齐初始状态/操作序列/禁止记忆/是否需要 LLM + 5 类中间态断言 |
| 小-3 history 参数与排序 | **采纳** | nodeId/topicKey 二选一、默认含全部版本、时间正序、上限 100（§3.2） |
| P0-a session/event 事件语义 | **已复核，K1 成立** | `append` 同步派发 `session/event`；监听器 Promise 不被 await、rejection 被兜住（附录 A-10）；新增三条实现约束（同步部分极小、禁止 append、只处理两种 type）见 §2.5.2-5 |
| P0-b Pending Queue 可靠性未闭环 | **采纳** | 引入候选状态机 `pending → persisted`；监听器内 `await` 写入（resolve 即持久，A-12）；失败重试+可见；崩溃窗口明确列为 MVP 边界（§2.5.2、§7.3-7） |
| P1-a L0 写前复检遗漏 `source_version` | **采纳** | 改为两版本号复检表；仅 `source_version` 变化 → 丢弃 + stale（§4.5） |
| 小-a 六字段 vs 五类 | **采纳澄清** | 明确 6 个字段、latency 以样本序列存储、展示层 7 个数（§3.3） |
| 小-b 旧统计字段处置 | **采纳** | 明确"留到实现阶段决定"，不在本文件扩大迁移范围（§3.6、§10-3） |

---

## 附录 C：实现进度（PCE v0.8.0 / Engine v1.5.0）

**这份表是文档与代码的对照凭证**：每行给"设计条目 → 落地文件 → 验收测试"。改实现时必须同步这张表。

### C.1 引擎契约（§3.2 / §3.5）

| 设计条目 | 落地 | 验收 |
|---|---|---|
| `search()` 纯读 | engine `src/retriever.js#searchCandidates` + `src/service.js#search`（v1.4.0） | `tests/integration/search-commit.test.mjs` |
| `commitUsage()` 幂等 + 注入标记 | engine `src/service.js#commitUsage` + 迁移 003 `usage_packages`（v1.4.0） | 同上 |
| `history()` 版本链 | engine `src/service.js#history` + 迁移 002 `scope_versions`（v1.3.0） | `tests/integration/versioning.test.mjs` |
| 两个版本号 + 失效传播 | engine `src/repository.js#bumpScopeVersion`；写入点见引擎 README 表格（v1.3.0） | 同上 |
| `source_refs` 多值 | engine 迁移 004 `node_sources` + `writeStructured.sourceRefs`（v1.5.0） | `tests/integration/source-refs.test.mjs` |
| 统计口径拆分（K4） | `weeklyMetrics` 新增 `retrieval.*` / `injection.*`，旧字段保留一版（v1.4.0） | `search-commit.test.mjs`「新旧口径并存」 |

### C.2 PCE 各层

| 设计条目 | 落地 | 验收 |
|---|---|---|
| §2 事件契约 / 不注册 `session/flush` | `src/host/dsh-plugin.js` | `tests/integration/dsh-host.test.mjs` |
| §2.5 捕获状态机（pending→persisted，重试 ×3） | `src/core/capture.js` + Turn Buffer | `tests/unit/capture.test.mjs`、`turn-buffer.test.mjs` |
| 捕获闭环：入队 → 批处理抽取 → 写引擎 | `src/core/extraction.js` + host 自动触发 | `tests/unit/extraction.test.mjs`、`engine-e2e.test.mjs`（真引擎闭环） |
| 队列/缓存持久化宿主入口 | `queueStoreModule` + `identityStoreModule` + `drainOnStart` | `dsh-host.test.mjs`（模块 store、非法导出、启动排空） |
| 预算计价接宿主 tokenMeter | `src/adapters/token-meter.js` → `createBudgetLedger({estimate})` | `tests/unit/token-meter.test.mjs`（计价器生效、异常回退、装配层两种路径） |
| 1A 桥接 messageId → source_refs | `src/core/envelope.js#extractEnvelopeSnapshot`、`capture.js#buildCandidate` | `tests/unit/envelope-meta.test.mjs` |
| 1B per-user scope | `src/core/scope.js` + pipeline `scopeStrategy` | `tests/unit/scope-isolation.test.mjs` |
| Host 配置透传（scopeStrategy 等） | `src/host/dsh-plugin.js#bootstrapCore` | `dsh-host.test.mjs`、`engine-e2e.test.mjs`（真引擎双用户隔离） |
| §3.3 预算与组装 | `src/core/budget.js`、`composer.js` | `budget.test.mjs`、`composer.test.mjs` |
| §4 L0 准入 / 两版本 / single-flight / 写前复检 / 超时不回退 | `src/core/identity.js` | `tests/unit/identity.test.mjs` |
| §4.4 LLM 合成（可选） | `src/adapters/llm-synthesizer.js` | `tests/unit/llm-synthesizer.test.mjs` |
| §5.3 项目/决策脉络 | `src/core/project-tracker.js` | `tests/unit/project-tracker.test.mjs` |
| 真引擎 Adapter | `src/adapters/memory-engine.js` | `tests/unit/memory-engine-adapter.test.mjs`、`tests/integration/engine-e2e.test.mjs` |
| §7.2 42 条用例 | `tests/fixtures/continuity-cases.mjs` + runner | `tests/integration/continuity-cases.test.mjs` |
| 可安装 bundle + 自动装配 | `cordis.patch.yml`、`config.example.json`、`bootstrapCore` | `dsh-host.test.mjs`（config/identity/llm 降级）+ 真引擎内置模式 e2e |
| L0 默认合成器：类型过滤 + 排版 | `defaultSynthesizer`（只取 preference/fact/commitment；「；」拼接、无列表符号/类型标签） | `identity.test.mjs`（噪声排除、空 L0 不注入、无标签） |

### C.3 阶段（§8）

| 阶段 | 状态 | 说明 |
|---|---|---|
| 0 契约冻结 | ✅ | 本文 v0.3 |
| 1A 桥接 identity/messageId | 🟡 部分 | **messageId ✅**：从桥接快照取可信 `messageId/seq/userId`，捕获候选带 `source_refs=qq:msg:<id>`，注入结果带 `messageIds`；**userId → scope 未接**（等桥接侧给出会话 key） |
| 1B 引擎 per-user scope | ✅ | 引擎按 owner_scope 隔离（既有测试）；PCE 侧新增 `src/core/scope.js`：`qq:user:<id>` / `qq:group:<id>` 约定 + `scopeStrategy: sender`（唯一发送者才推导，多人退回 fixed）；跨用户隔离与 L0 隔离有测试 |
| 2 引擎接口 + 迁移 | ✅ | Engine v1.3.0 / v1.4.0 / v1.5.0 |
| 3 Host Adapter / 捕获链 | ✅ | — |
| 4 Hook 接入 + 单注入主体 | ✅（安装需重启宿主） | 生产启用需关引擎 `autoInject` |
| 5 L0 | ✅ | 默认确定性合成，`synthesizer:"llm"` 可选 |
| 6 42 条 Adapter 级回归 | ✅ | 零 LLM |
| 7 项目/决策追踪 | ✅ | 只读视图 |
| PCE 级评测 | ✅ 确定性档 / ✅ LLM 管线 | 真引擎 + 42 用例 → `docs/eval.md`（召回 100% / 误注入 0 / 均 62.6 token）；LLM 管线用 fake 模式验证 → `docs/eval-llm.md`；**真模型档未跑**（需 API key） |

### C.4 §10 未决项的当前处置

| # | 未决项 | 当前实现 |
|---|---|---|
| 1 | `storageDomain` vs 分片 | **适配层已接 + 宿主入口已留**：`createTableStore({table})`（同步读、异步写、失败静默）；宿主通过 `identityStoreModule` 提供 store（示例 `examples/storage-domain-store.example.mjs`）。PCE 不依赖 zod；宿主负责 open 域；默认内存（可重建） |
| 2 | L0 section 排序 | 仍在 system prompt 尾部（契约 §2.4），真实缓存命中未验 |
| 3 | 旧统计字段 | **保留一版**（`weeklyMetrics` 新旧并存），下个大版本再删 |
| 4 | `used_tokens` 反馈通道 | **未实现**：无宿主反馈时 `injection.used_tokens = null`（不是 0） |
| 5 | 群 scope 的 L0 | 当前**靠配置**：群 scope 不配 L0/不启用 identity 即可；代码未强制按 scope 类型禁用 |
| 6 | 独立 Provider 通道 | 未实现；L0 合成走宿主 `llm.stream`，超时规则按 §4.4 |

### C.5 已知差距（写清楚，不假装完成）

1. **42 条用例是回归不是质量评测**：正例消息包含目标关键词（词面命中），测的是"链路与状态"，不是"语义召回率"。
2. **PCE 级评测只跑了确定性档 + fake LLM 管线**：`scripts/eval-pce.mjs` 用真引擎产出 `docs/eval.md`（召回 100%、误注入 0、均 62.6 token）与 `docs/eval-llm.md`（fake 合成器，验证管线）；**真模型档未跑**（需 `PCE_LLM_API_KEY`），且正例含关键词，衡量的是链路正确性。
3. **安装激活需要重启宿主**：运行中的进程无法热加载新 bundle（实测新进程 import/require 均正常）。
4. **L0 缓存持久化**：`createTableStore` + `identityStoreModule` 两条入口都已就绪（测试覆盖：模块化 store、非法导出早失败、真 SQLite 重建命中）；宿主只需在 patch 里 open 域并传入（示例 `examples/storage-domain-store.example.mjs`），默认仍走内存。
5. **敏感事实不自动注入**：引擎默认不长期保存健康类事实、PCE 默认不注入敏感记忆；评测里的健康类用例已替换为中性事实（这是隐私设计，不是缺陷）。
6. **1A 的 userId → scope 已接（1B）**：`scopeStrategy: "sender"` 时从可信 `senderIds` 推导 `qq:user:<id>`；默认仍是 `fixed`（不改变既有部署行为），多人会话自动退回 fixed。

---

## 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v0.1 | 2026-12-02 | 首次成文：C1–C14 + K1/K4 定稿 + 事件/引擎契约 + 版本号规则 + 评测与阶段 |
| v0.2 | 2026-12-02 | 按审查修订：捕获持久化两段式、expire 改由 L0 准入规则隔离、删除 identity_version、阶段拆 1A/1B、search/commit_usage 语义精确化、L0 合成串行化、C13 降级为"优先"、测试规范补全、history 参数明确 |
| v0.3 | 2026-12-02 | 复核三条源码事实（A-10～A-12）；候选持久化状态机 + 监听器内 await；监听器三条实现约束；L0 写前复检两个版本号；统计字段口径澄清；旧统计字段处置延后 |
| v0.4 | 2026-12-02 | 新增附录 C「实现进度」：引擎契约/各层/阶段/§10 未决项 ↔ 实际文件与测试；§3.1 补注 v1.5.0 已落地；显式列出 4 条已知差距 |
| v0.5 | 2026-12-02 | PCE 级评测（确定性档）落地：`scripts/eval-pce.mjs` + `docs/eval.md`；C.3/C.5 更新；补第 5 条已知差距（敏感事实不自动注入是设计） |
| v0.6 | 2026-12-02 | LLM 档评测管线：`PCE_EVAL_LLM=fake|live` + OpenAI 兼容合成器（零依赖 fetch）+ `docs/eval-llm.md`；真模型档仍需 API key |
| v0.7 | 2026-12-02 | L0 缓存持久化适配：`createTableStore`（宿主 storageDomain 表 → 同步 KV）；测试用真 SQLite 验证重启命中；宿主 open 域仍未接线 |
| v0.8 | 2026-12-02 | 1A 部分落地：桥接快照取 `messageId/seq/userId` → 捕获候选 `source_refs`、注入结果 `messageIds`；userId→scope 未接（C.5-6） |
| v0.9 | 2026-12-02 | 1B 落地：`scope.js` 约定 `qq:user/group:<id>` + `scopeStrategy: sender`（唯一发送者才推导）+ 跨用户/L0 隔离测试 |
| v0.10 | 2026-12-02 | 宿主配置透传收口：`bootstrapCore` 把 `scopeStrategy` 传给 pipeline；真引擎双用户隔离 e2e；config.example/README 同步 |
| v0.11 | 2026-12-02 | L0 持久化宿主入口：`identityStoreModule`（模块化 store）+ 示例 + 非法导出早失败；C.4-1/C.5-4 更新 |
| v0.12 | 2026-12-02 | 捕获闭环补齐：`core/extraction.js` 批处理抽取调度器（默认规则抽取、无 scope 直接 fail、拒收算 skipped）；宿主 turn/end 后自动触发；真引擎闭环 e2e |
| v0.13 | 2026-12-02 | 队列持久化宿主入口：`queueStoreModule` + `drainOnStart`（启动排空遗留候选）；非法导出早失败 |
| v0.14 | 2026-12-02 | 预算计价接宿主 `tokenMeter`：`adapters/token-meter.js` + pipeline `measureTokens`；异常回退字符估算 |
| v0.15 | 2026-12-02 | L0 默认合成器收敛：只取 preference/fact/commitment（event/task 不进身份摘要）；「；」拼接、无列表符号/类型标签；空 L0 不注入 |
