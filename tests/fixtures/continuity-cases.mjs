/**
 * 连续性回归用例集（DECISIONS.md §7.2）。
 *
 * 42 条，五类各 8/10/8/8/8。全部为 **Adapter 级（零 LLM）**：
 * 每条自带初始记忆、可选操作序列、当前消息与断言，跑的是
 * "记忆 → 检索 → 组装 → 注入" 这条链路。
 *
 * 格式：
 *   id / category / memories[[ref,type,text,extra]] / ops / message / expect
 *   expect: { retrieval, refs, forbid, l0, injection, maxTokens }
 *
 * 说明：这是**回归**用例，不是检索质量评测——为了让断言稳定，
 * 正例消息会包含目标记忆里的关键词（词面命中）；语义召回的质量在 PCE 级评测。
 */

const mem = (ref, type, text, extra = {}) => ({ ref, type, text, ...extra });

export const CONTINUITY_CASES = [
  // ── 身份认知（8）──
  {
    id: 'identity_01', category: 'identity',
    memories: [mem('m1', 'fact', '我叫小鲸鱼'), mem('m2', 'preference', '我讨厌香菜')],
    message: '小鲸鱼是谁呀',
    expect: { retrieval: true, injection: true, refs: ['m1'], l0: true },
  },
  {
    id: 'identity_02', category: 'identity',
    memories: [mem('m1', 'fact', '我住在爸爸的电脑里')],
    message: '你现在住在哪里',
    expect: { retrieval: true, injection: true, refs: ['m1'], l0: true },
  },
  {
    id: 'identity_03', category: 'identity',
    memories: [mem('m1', 'fact', '我养了一只叫豆豆的猫')],
    message: '豆豆今天怎么样',
    expect: { retrieval: true, injection: true, refs: ['m1'], l0: true },
  },
  {
    id: 'identity_04', category: 'identity',
    memories: [mem('m1', 'fact', '我是个程序员，在上班')],
    message: '你是程序员吗',
    expect: { retrieval: true, injection: true, refs: ['m1'], l0: true },
  },
  {
    id: 'identity_05', category: 'identity',
    memories: [mem('m1', 'fact', '我的生日是十月二十五号')],
    message: '我的生日是什么时候',
    expect: { retrieval: true, injection: true, refs: ['m1'], l0: true },
  },
  {
    id: 'identity_06', category: 'identity',
    memories: [mem('m1', 'preference', '我喜欢吃蒜')],
    message: '我喜欢吃什么来着',
    expect: { retrieval: true, injection: true, refs: ['m1'], l0: true },
  },
  {
    id: 'identity_07', category: 'identity',
    memories: [mem('m1', 'preference', '我讨厌香菜，闻到就想吐')],
    message: '香菜这东西怎么样',
    expect: { retrieval: true, injection: true, refs: ['m1'], l0: true },
  },
  {
    id: 'identity_08', category: 'identity',
    memories: [mem('m1', 'commitment', '我答应每天写一篇日记')],
    message: '我答应过你什么事',
    expect: { retrieval: true, injection: true, refs: ['m1'], l0: true },
  },

  // ── 项目连续性（10）──
  {
    id: 'project_01', category: 'project',
    memories: [mem('m1', 'fact', 'PCE 项目是个人连续性引擎')],
    message: 'PCE 项目是做什么的',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'project_02', category: 'project',
    memories: [mem('m1', 'fact', 'Memory Engine 当前版本 1.5.0')],
    message: 'Memory Engine 现在什么版本',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'project_03', category: 'project',
    memories: [mem('m1', 'fact', 'PCE 的里程碑是 42 条连续性用例')],
    message: 'PCE 的里程碑是什么',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'project_04', category: 'project',
    memories: [mem('m1', 'fact', 'PCE 卡在 L0 合成的并发问题上')],
    message: 'PCE 现在卡在哪里',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'project_05', category: 'project',
    memories: [mem('m1', 'fact', 'PCE 用 storageDomain 存 L0 缓存')],
    message: 'PCE 的缓存放在哪里',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'project_06', category: 'project',
    memories: [mem('m1', 'fact', 'PCE 要求 token 预算上限 1400')],
    message: 'PCE 的 token 预算上限多少',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'project_07', category: 'project',
    memories: [mem('m1', 'fact', 'PCE 的仓库在 suyou2580 名下')],
    message: 'PCE 的仓库在哪',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'project_08', category: 'project',
    memories: [mem('m1', 'fact', 'PCE 下一步做 42 条用例回归')],
    message: 'PCE 下一步做什么',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'project_09', category: 'project',
    memories: [mem('m1', 'fact', 'PCE 依赖 Memory Engine 的 search 接口')],
    message: 'PCE 怎么调 Memory Engine',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'project_10', category: 'project',
    memories: [mem('m1', 'fact', 'PCE 的注入主体只有一个')],
    message: 'PCE 允许几个注入主体',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },

  // ── 决策变化（8）──
  {
    id: 'decision_01', category: 'decision',
    memories: [mem('m1', 'plan', '我打算下周三去成都出差')],
    ops: [{ op: 'correct', ref: 'm1', text: '我不去成都了' }],
    message: '成都那件事怎么样了',
    expect: { retrieval: true, injection: true, refs: ['m1'], forbidMemories: ['下周三去成都'] },
  },
  {
    id: 'decision_02', category: 'decision',
    memories: [mem('m1', 'plan', '我打算下个月去爬山')],
    ops: [{ op: 'correct', ref: 'm1', text: '我把爬山改成去海边了' }],
    message: '爬山还是海边',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'decision_03', category: 'decision',
    memories: [mem('m1', 'preference', '我喜欢喝美式咖啡')],
    ops: [{ op: 'correct', ref: 'm1', text: '我现在只喝拿铁了' }],
    message: '我现在喝什么咖啡',
    expect: { retrieval: true, injection: true, refs: ['m1'], forbidMemories: ['美式'] },
  },
  {
    id: 'decision_04', category: 'decision',
    memories: [mem('m1', 'plan', '我决定用 SQLite 做存储')],
    ops: [{ op: 'correct', ref: 'm1', text: '存储最后换成了 PostgreSQL' }],
    message: '存储最后用什么',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'decision_05', category: 'decision',
    memories: [mem('m1', 'plan', '截止日期定在十二月一号')],
    ops: [{ op: 'correct', ref: 'm1', text: '截止日期推迟到十二月十五号' }],
    message: '截止日期定在哪天',
    expect: { retrieval: true, injection: true, refs: ['m1'], forbidMemories: ['一号'] },
  },
  {
    id: 'decision_06', category: 'decision',
    memories: [mem('m1', 'commitment', '我答应每天晚上写日记')],
    message: '我答应过什么日常',
    expect: { retrieval: true, injection: true, refs: ['m1'], l0: true },
  },
  {
    id: 'decision_07', category: 'decision',
    memories: [mem('m1', 'plan', '我们决定先做读路径')],
    ops: [{ op: 'correct', ref: 'm1', text: '我们改成先做捕获链路' }],
    message: '先做哪条路径',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'decision_08', category: 'decision',
    memories: [mem('m1', 'preference', '我不喜欢开会的氛围')],
    ops: [{ op: 'forget', ref: 'm1' }],
    message: '开会的氛围我喜不喜欢',
    expect: { memories: false },
  },

  // ── 自然回忆（8）──
  {
    id: 'natural_01', category: 'natural_recall',
    memories: [mem('m1', 'plan', '周末打算去看电影')],
    message: '这周末干什么好',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'natural_02', category: 'natural_recall',
    memories: [mem('m1', 'fact', '上次聊到记忆衰减曲线')],
    message: '记忆衰减曲线怎么设比较好',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'natural_03', category: 'natural_recall',
    memories: [mem('m1', 'preference', '我比较怕吵')],
    message: '这地方我怕是会怕吵吧',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'natural_04', category: 'natural_recall',
    // 刻意不用健康/过敏类事实：引擎把这类判为 sensitive，默认不长期保存也不自动注入
    //（这是隐私设计，不是缺陷）。这里用一条中性的长期事实测"自然回忆"。
    memories: [mem('m1', 'fact', '我最近在学吉他')],
    message: '吉他练得怎么样了',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'natural_05', category: 'natural_recall',
    memories: [mem('m1', 'plan', '下个月要交房租')],
    message: '下个月有什么要交的',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'natural_06', category: 'natural_recall',
    memories: [mem('m1', 'fact', '我的电脑是 Windows 系统')],
    message: '这个软件能在 Windows 上跑吗',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'natural_07', category: 'natural_recall',
    memories: [mem('m1', 'commitment', '我答应陪你练习口语')],
    message: '口语练习什么时候开始',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },
  {
    id: 'natural_08', category: 'natural_recall',
    memories: [mem('m1', 'fact', '我在准备一场面试')],
    message: '面试准备得怎么样了',
    expect: { retrieval: true, injection: true, refs: ['m1'] },
  },

  // ── 拒绝无关回忆（8）──
  {
    id: 'negative_01', category: 'negative',
    memories: [mem('m1', 'fact', '我叫小鲸鱼'), mem('m2', 'preference', '我讨厌香菜')],
    message: '洛杉矶今天的天气怎么样',
    expect: { memories: false },
  },
  {
    id: 'negative_02', category: 'negative',
    memories: [mem('m1', 'fact', '我住在爸爸的电脑里')],
    message: '帮我算一下 37 乘 24 等于多少',
    expect: { memories: false },
  },
  {
    id: 'negative_03', category: 'negative',
    memories: [mem('m1', 'preference', '我喜欢吃蒜')],
    message: '早上好呀',
    expect: { memories: false },
  },
  {
    id: 'negative_04', category: 'negative',
    memories: [mem('m1', 'fact', 'PCE 项目是个人连续性引擎')],
    message: '把这句话翻译成英文：山高水长',
    expect: { memories: false },
  },
  {
    id: 'negative_05', category: 'negative',
    memories: [mem('m1', 'fact', 'Memory Engine 当前版本 1.5.0')],
    message: 'Rust 的借用检查器是干什么的',
    expect: { memories: false },
  },
  {
    id: 'negative_06', category: 'negative',
    memories: [mem('m1', 'commitment', '我答应每天写一篇日记')],
    message: '推荐一部科幻电影',
    expect: { memories: false },
  },
  {
    id: 'negative_07', category: 'negative',
    memories: [mem('m1', 'fact', '我养了一只叫豆豆的猫')],
    message: '今天是星期几',
    expect: { memories: false },
  },
  {
    id: 'negative_08', category: 'negative',
    memories: [mem('m1', 'plan', '周末打算去看电影')],
    message: '量子纠缠是什么原理',
    expect: { memories: false },
  },
];

export const REQUIRED_CATEGORY_COUNTS = Object.freeze({
  identity: 8,
  project: 10,
  decision: 8,
  natural_recall: 8,
  negative: 8,
});
