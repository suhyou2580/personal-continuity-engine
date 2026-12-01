/**
 * Personal Continuity Engine —— 核心库入口。
 *
 * 当前阶段：**设计阶段之后的最小实现**（核心纯逻辑 + 内存参考适配器）。
 * 尚未接入 DSH Host，也尚未接入真实 Memory Engine；见 DECISIONS.md §8 阶段表。
 */

export const PACKAGE_VERSION = '0.1.0';

// DSH bundle 入口需要 name/apply（与 anchor-memory 相同的插件形态）；
// 库使用方仍然从 "." 拿到 core 下的纯逻辑。
export { name, apply } from './host/dsh-plugin.js';
export { default } from './host/dsh-plugin.js';

export { ERROR_CODES, PceError, asPceError } from './core/errors.js';
export { normalizeText, estimateTokens, clipText, joinLines } from './core/text.js';
export {
  RUNTIME_CONTEXT_PREFIX,
  SNAPSHOT_MARKER,
  MAX_QUERY_CHARS,
  SNAPSHOT_MAX_MESSAGES,
  extractMessageText,
  isRuntimeContext,
  isEnvelopeText,
  extractEnvelopeMessages,
  extractUserQuery,
  inspectUserTurn,
} from './core/envelope.js';
export { createTurnBuffer, TURN_BUFFER_LIMITS } from './core/turn-buffer.js';
export { cheapGate, GATE_SIGNALS } from './core/cheap-gate.js';
export { createBudgetLedger, BUDGET_CAPS, BUDGET_CATEGORIES } from './core/budget.js';
export {
  MEMORY_ADAPTER_METHODS,
  assertAdapter,
  createFakeAdapter,
} from './core/memory-adapter.js';
export { createEngineAdapter, loadEngineService } from './adapters/memory-engine.js';
export { createLlmSynthesizer } from './adapters/llm-synthesizer.js';
export { createOpenAiCompatibleSynthesizer } from './adapters/openai-synthesizer.js';
export { createTokenMeterMeasurer } from './adapters/token-meter.js';
export {
  IDENTITY_TYPES,
  L0_STATUS,
  createMemoryStore,
  defaultSynthesizer,
  createIdentity,
} from './core/identity.js';
export { createProjectTracker } from './core/project-tracker.js';
export { createExtractionScheduler, defaultExtractor } from './core/extraction.js';
export {
  SCOPE_DEFAULTS,
  SCOPE_PATTERN,
  groupScope,
  isValidScope,
  parseScope,
  resolveTurnScope,
  sanitizeScopeId,
  userScope,
} from './core/scope.js';
export {
  RETRIEVER_DEFAULTS,
  normalizeCandidate,
  retrieveCandidates,
} from './core/retriever.js';
export {
  COMPOSER_DEFAULTS,
  layerFor,
  renderMemoryLine,
  composePackage,
} from './core/composer.js';
export {
  CAPTURE_STATUS,
  CAPTURE_ROUTE,
  captureIdOf,
  planCapture,
  createMemoryQueueStore,
  createFailingQueueStore,
  createCaptureQueue,
  captureTurnEnd,
} from './core/capture.js';
export { PIPELINE_DEFAULTS, createPceCore } from './core/pipeline.js';
