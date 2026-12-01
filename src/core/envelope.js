/**
 * Host Adapter 的"取真实用户消息"部分（从引擎迁移过来的职责）。
 *
 * 背景（见 DECISIONS.md C1 / 附录 A-1）：宿主 `agent/pre-step` 的
 * `payload.messages` 是本步 claim 到的收件箱消息，**但消息本体可能是
 * 平台桥接塞进来的"信封"**（角色卡 + 唤醒状态 + 本次消息快照）。信封
 * 不能直接当检索 query，否则召回会被样板词驱动。
 *
 * 本模块只做纯文本处理，不依赖宿主运行时，便于单测：
 *   - 跳过 DSH 每轮追加的 runtime context 块（不是用户意图）
 *   - 从 QQ 桥接信封的【本次消息快照】里抽出真实消息
 *   - 抽不到就返回空串（宁可不注入，也不拿样板文召回）
 */

/** DSH 每轮追加的运行时上下文前缀。 */
export const RUNTIME_CONTEXT_PREFIX = 'Current runtime context';

/** QQ 桥接信封里承载真实消息的段落标记。 */
export const SNAPSHOT_MARKER = '【本次消息快照】';

/** 单条 query 上限（字符）：防止整段信封把检索候选撑爆。 */
export const MAX_QUERY_CHARS = 500;

/** 快照里最多取几条最新消息。 */
export const SNAPSHOT_MAX_MESSAGES = 5;

/** 拼接一条消息里的全部文本块。 */
export function extractMessageText(message) {
  const parts = [];
  for (const block of message?.content ?? []) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

export const isRuntimeContext = (text) => String(text ?? '').startsWith(RUNTIME_CONTEXT_PREFIX);

export const isEnvelopeText = (text) => String(text ?? '').startsWith('【当前时间】')
  || String(text ?? '').includes(SNAPSHOT_MARKER)
  || String(text ?? '').includes('【会话令牌】');

function parseSnapshot(scope) {
  const start = scope.indexOf('{');
  if (start < 0) return null;
  const candidates = [];
  const lineEnd = scope.indexOf('\n', start);
  if (lineEnd > start) candidates.push(scope.slice(start, lineEnd));
  const lastBrace = scope.lastIndexOf('}');
  if (lastBrace > start) candidates.push(scope.slice(start, lastBrace + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      /* 换下一个候选 */
    }
  }
  return null;
}

/**
 * 从信封文本里抽出"真正要回的消息"。
 * 返回空串表示抽不到（调用方应继续往更早的消息找，或本次不注入）。
 */
export function extractEnvelopeMessages(text) {
  const markerAt = text.indexOf(SNAPSHOT_MARKER);
  const scope = markerAt >= 0 ? text.slice(markerAt + SNAPSHOT_MARKER.length) : text;
  const snapshot = parseSnapshot(scope);
  const list = Array.isArray(snapshot?.messages) && snapshot.messages.length > 0
    ? snapshot.messages
    : Array.isArray(snapshot?.recent)
      ? snapshot.recent
      : [];
  const lines = [];
  for (const item of list.slice(-SNAPSHOT_MAX_MESSAGES)) {
    const who = String(item?.sender ?? item?.ownerLabel ?? '').trim();
    const content = String(item?.text ?? '').trim();
    if (content.length === 0) continue;
    lines.push(who ? `${who}：${content}` : content);
  }
  if (lines.length > 0) return lines.join('\n');

  // JSON 解析失败时的兜底：按出现顺序抓快照段里的 "text":"…"，取最后几条。
  const found = [...scope.matchAll(/"text"\s*:\s*"((?:[^"\\]|\\.)*)"/g)]
    .map((match) => {
      try {
        return JSON.parse(`"${match[1]}"`);
      } catch {
        return match[1];
      }
    })
    .filter((item) => typeof item === 'string' && item.trim().length > 0);
  return found.slice(-SNAPSHOT_MAX_MESSAGES).join('\n');
}

function clipQuery(text) {
  const value = String(text ?? '').replace(/\r/g, '').trim();
  return value.length > MAX_QUERY_CHARS ? value.slice(0, MAX_QUERY_CHARS).trim() : value;
}

/**
 * 从信封快照里取"可信的消息身份"（1A：桥接 identity / messageId）。
 *
 * 为什么值得单独抽：桥接快照里的 `messageId`/`seq`/`userId` 是**桥接侧给的**，
 * 不是模型生成的；捕获链路把它们作为 source_refs 记下来，日后才能回答
 * "这条记忆是哪条消息写进来的"。
 *
 * @returns {{ messages: Array<{text: string, sender: string|null, userId: string|null, messageId: string|null, seq: number|null}>, messageIds: string[], senderIds: string[] }}
 */
export function extractEnvelopeSnapshot(text) {
  const raw = String(text ?? '');
  const markerAt = raw.indexOf(SNAPSHOT_MARKER);
  const scope = markerAt >= 0 ? raw.slice(markerAt + SNAPSHOT_MARKER.length) : raw;
  const snapshot = parseSnapshot(scope);
  const list = Array.isArray(snapshot?.messages) && snapshot.messages.length > 0
    ? snapshot.messages
    : Array.isArray(snapshot?.recent)
      ? snapshot.recent
      : [];
  const messages = [];
  for (const item of list.slice(-SNAPSHOT_MAX_MESSAGES)) {
    const content = String(item?.text ?? '').trim();
    if (content.length === 0) continue;
    messages.push({
      text: content,
      sender: item?.sender != null ? String(item.sender) : null,
      userId: item?.userId != null ? String(item.userId) : null,
      messageId: item?.messageId != null && String(item.messageId).length > 0 ? String(item.messageId) : null,
      seq: Number.isSafeInteger(item?.seq) ? item.seq : null,
    });
  }
  return {
    messages,
    messageIds: messages.map((item) => item.messageId).filter(Boolean),
    senderIds: messages.map((item) => item.userId).filter(Boolean),
  };
}

/**
 * 从消息列表里取出"本轮真正的用户输入"。
 * @param {Array<{role?:string, content?:Array, source?:{kind?:string}, id?:string}>} messages
 * @returns {string} query；拿不到时返回空串
 */
export function extractUserQuery(messages) {
  const inspected = inspectUserTurn(messages);
  return inspected.query;
}

/**
 * 与 extractUserQuery 相同，但返回结构化信息（捕获链路需要 messageId）。
 * @returns {{ query: string, messageId: string|null, isEnvelope: boolean, skippedRuntimeContext: number, skipped: string[] }}
 */
export function inspectUserTurn(messages) {
  const result = {
    query: '',
    messageId: null,
    isEnvelope: false,
    envelope: null,
    skippedRuntimeContext: 0,
    skipped: [],
  };
  if (!Array.isArray(messages) || messages.length === 0) return result;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'user') continue;
    if (message.source && message.source.kind && message.source.kind !== 'user') {
      result.skipped.push('injected');
      continue;
    }
    const text = extractMessageText(message).trim();
    if (text.length === 0) {
      result.skipped.push('empty');
      continue;
    }
    if (isRuntimeContext(text)) {
      result.skippedRuntimeContext += 1;
      result.skipped.push('runtime_context');
      continue;
    }
    const envelope = isEnvelopeText(text);
    const snapshot = envelope ? extractEnvelopeSnapshot(text) : null;
    const candidate = envelope ? extractEnvelopeMessages(text) : text;
    const query = clipQuery(candidate);
    if (query.length >= 2) {
      result.query = query;
      // 优先信桥接快照里的 messageId（可信身份）；没有才退回 DSH 消息 id。
      result.messageId = snapshot?.messageIds?.length > 0
        ? snapshot.messageIds[snapshot.messageIds.length - 1]
        : (typeof message.id === 'string' ? message.id : null);
      result.isEnvelope = envelope;
      result.envelope = snapshot && snapshot.messages.length > 0
        ? { messageIds: snapshot.messageIds, senderIds: snapshot.senderIds }
        : null;
      return result;
    }
    result.skipped.push(envelope ? 'envelope_without_messages' : 'too_short');
  }
  return result;
}
