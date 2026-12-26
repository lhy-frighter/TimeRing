/**
 * Electron 主进程专用内核入口（M3·D1；第二纵切开工前收口版）。
 * 只暴露主进程单写者需要的能力；由 scripts/build-kernel-main.cjs
 * 打成 electron/vendor/kernel-main.cjs（CommonJS，供 main.cjs require）。
 *
 * 纪律：只导出"领域命令执行所需"的内核能力，不导出通用 insert/update/delete。
 * 刻意**不导出 createErasureReceiptEvent**——擦除回执只能由未来主进程 EraseContent
 * 协调器在真实擦除后内部构造，渲染端通道无此能力。
 */
export { JsonFileStorage } from '../packages/kernel/src/storage/json-file-storage';
/**
 * M3·D4-4：Markdown 导出序列化器（纯函数，无存储访问）。
 * 主进程在**同一次 exportAll 调用**之后调用它，避免为生成 Markdown 二次追加导出审计。
 */
export {
  buildMarkdownExport,
  buildObjectFile,
  MARKDOWN_FORMAT,
  MARKDOWN_FORMAT_VERSION,
} from '../packages/kernel/src/export/markdown-export';
/**
 * M3·D4-6：JSON Canvas 思维图交换（纯函数，无存储访问）。
 */
export {
  outlineToCanvas,
  canvasToOutline,
  validateJsonCanvasText,
  draftArtifactFromCanvasText,
} from '../packages/kernel/src/export/canvas-format';
/**
 * M3·D4-5：Markdown 文件集解析器（纯函数，无存储访问）。
 * 主进程用它把导出目录读回包形状，再交给既有 importFromExport 原子事务。
 */
export {
  parseObjectFile,
  parseManifest,
  parseGovernance,
  parseYamlSubset,
  sha256Of as markdownSha256Of,
} from '../packages/kernel/src/export/markdown-import';
/**
 * M3·D4 格式契约：路径白名单从 markdown-format 统一导出。
 * 主进程读取层（markdown-import-reader.cjs）消费它做导入侧路径校验——
 * 导出与导入共用同一条白名单，不各写一份。
 */
export { isSafeExportPath } from '../packages/kernel/src/export/markdown-format';
// 域归属判定 isWorkspaceRecordType / isGovernanceRecordType 已在上方统一导出，此处不重复。
export { FileTransaction } from '../packages/kernel/src/storage/transaction';
export { ActivationFileTransaction } from '../packages/kernel/src/storage/activation-transaction';
export type {
  PreCommitGuardContext,
  ActivationCommitOptions,
  ActivationRecoverOptions,
  ActivationRecoverResult,
} from '../packages/kernel/src/storage/activation-transaction';
export { StorageError, isStorageError } from '../packages/kernel/src/storage/errors';
export {
  checksumOf,
  canonicalJson,
  CHECKSUM_ALGORITHM,
  CANONICALIZATION_VERSION,
  sha256Text,
} from '../packages/kernel/src/storage/receipt';
export type { WriteReceipt, StorageScope } from '../packages/kernel/src/storage/receipt';
export {
  planIdempotencyGc,
  validateIdempotencyKey,
  defaultIdempotencyGcPolicy,
  IDEMPOTENCY_KEY_MAX_LENGTH,
  DEFAULT_IDEM_TTL_MS,
  DEFAULT_IDEM_MAX_ENTRIES,
  PERMANENT_IDEM_COMMANDS,
} from '../packages/kernel/src/storage/idempotency-gc';
export type { IdempotencyGcPolicy, IdempotencyGcPlan } from '../packages/kernel/src/storage/idempotency-gc';
export {
  LedgerEventSchema,
  createEvent,
  createGovernanceDecisionEvent,
  GOVERNANCE_ROOT_ID,
} from '../packages/kernel/src/schema/events';
/**
 * S4：对话附件落 document 时，主进程要与 kernel 完全同源地解析结构/算内容指纹，
 * 避免主进程另写一份 heading/paragraph 规则导致 structure 与全局搜索口径分叉。
 */
export {
  parseDocumentStructure,
  simpleHash,
} from '../packages/kernel/src/services/document-parser';
export {
  GovernanceDecisionSchema,
  parseGovernanceDecision,
  resolveEffectiveSensitivity,
} from '../packages/kernel/src/schema/governance';
export {
  buildCreateAction,
  buildCompleteAction,
  buildCompleteActionWithReflection,
  buildAddReflectionToCompletedAction,
  buildReviseReflection,
  buildCreateCommitment,
  buildUpdateCommitment,
  buildWithdrawCommitment,
  buildLinkActionToCommitment,
  buildUnlinkActionFromCommitment,
  buildReassignActionCommitment,
  CreateActionInputSchema,
  CompleteActionInputSchema,
  CompleteActionWithReflectionInputSchema,
  AddReflectionInputSchema,
  ReviseReflectionInputSchema,
  CreateCommitmentInputSchema,
  UpdateCommitmentInputSchema,
  WithdrawCommitmentInputSchema,
  LinkActionToCommitmentInputSchema,
  UnlinkActionFromCommitmentInputSchema,
  ReassignActionCommitmentInputSchema,
} from '../packages/kernel/src/schema/domain-commands';
export {
  buildCreateConversationThread,
  buildAppendUserMessage,
  buildRecordAssistantResponse,
  buildArchiveConversationThread,
  buildRenameConversationThread,
  buildOpenTurn,
  buildAdvanceTurn,
  assertTurnTransition,
  TURN_TRANSITIONS,
  TURN_TERMINAL_STATES,
  buildStartConversationTurn,
  buildMarkTurnRunning,
  buildCompleteConversationTurn,
  buildSettleTurn,
  CreateConversationThreadInputSchema,
  ArchiveConversationThreadInputSchema,
  RenameConversationThreadInputSchema,
} from '../packages/kernel/src/schema/domain-conversation';
export {
  buildCreateQuestion,
  buildLinkQuestionAnswer,
  assertQuestionAnswerRefs,
  QUESTION_ANSWER_REF_TYPES,
  CreateQuestionInputSchema,
  LinkQuestionAnswerInputSchema,
} from '../packages/kernel/src/schema/domain-question';
export {
  buildRecordQuestionJudgment,
  buildQuestionBranch,
  buildQuestionBranchEntryDetail,
  assertQuestionMaterialRefs,
  RecordQuestionJudgmentInputSchema,
  QUESTION_MATERIAL_REF_TYPES,
  QUESTION_BRANCH_ROLES,
  QUESTION_BRANCH_STATES,
} from '../packages/kernel/src/schema/domain-question-branch';
export type {
  QuestionBranchEntry,
  QuestionBranchView,
  QuestionBranchEntryDetail,
  QuestionBranchRole,
  QuestionBranchState,
} from '../packages/kernel/src/schema/domain-question-branch';
export {
  SOURCE_ADAPTER_KINDS,
  SOURCE_EVIDENCE_TEXT_LIMIT,
  buildSourceEvidenceRegistration,
  buildSourceAuthorizationRegistration,
  buildSourceAuthorizationRevocation,
  buildSourceCleanupStateChange,
  buildSourceConnectionStateChange,
  SourceEvidenceRegistrationInputSchema,
  SourceRegistrationInputSchema,
  SourceRevokeInputSchema,
  SourceCleanupStateInputSchema,
  SourceConnectionInputSchema,
} from '../packages/kernel/src/schema/domain-source';
export {
  StartWeeklyActionInputSchema,
  SaveWeeklyPlanInputSchema,
  ProposeWeeklyDirectionInputSchema,
  ProposeWeeklyModelInputSchema,
  WeeklyProposalDecisionSchema,
  buildStartWeeklyAction,
  buildSaveWeeklyPlan,
  buildProposeWeeklyDirection,
  buildProposeWeeklyModel,
  buildWeeklyProposalDecision,
  buildConfirmWeeklyProposal,
  assertWeeklyProvenance,
  assertWeeklyProposalLive,
} from '../packages/kernel/src/schema/domain-weekly';
export {
  KNOWLEDGE_MODEL_USED,
  ProposeKnowledgeUnitInputSchema,
  ConfirmKnowledgeInputSchema,
  DecideKnowledgeProposalInputSchema,
  CreateKnowledgeCollectionInputSchema,
  AddKnowledgeUnitToCollectionInputSchema,
  RemoveKnowledgeUnitFromCollectionInputSchema,
  RecordKnowledgePracticeInputSchema,
  buildProposeKnowledgeUnit,
  buildConfirmKnowledgeUnit,
  buildDecideKnowledgeProposal,
  buildCreateKnowledgeCollection,
  buildAddKnowledgeUnitToCollection,
  buildRemoveKnowledgeUnitFromCollection,
  buildRecordKnowledgePractice,
  assertKnowledgeSourceLive,
  assertKnowledgeCandidateMatchesSource,
  assertKnowledgeUnitLive,
  assertKnowledgePracticeProvenance,
  assertKnowledgeProposalLive,
  AddKnowledgeCounterEvidenceInputSchema,
  buildAddKnowledgeCounterEvidence,
} from '../packages/kernel/src/schema/domain-knowledge';
// M4 Step 4B锛氬叧绯诲�欓€夛紙绾搴忥紝闆跺啓鍏ワ級
export {
  suggestKnowledgeRelations,
} from '../packages/kernel/src/services/knowledge-relations';
export type {
  KnowledgeRelationCandidate,
  KnowledgeRelationKind,
  KnowledgeRelationBasis,
} from '../packages/kernel/src/services/knowledge-relations';
// M4 Step 4B锛氭満浼氳浘锛堣�诲檪锛岄浂钀藉簱锛?
export {
  deriveKnowledgeOpportunities,
} from '../packages/kernel/src/services/knowledge-opportunities';
export type {
  KnowledgeOpportunity,
  KnowledgeOpportunityKind,
} from '../packages/kernel/src/services/knowledge-opportunities';
// M4 Step 4B锛氭�灏忔儏澧冭崏妗堬紙绾搴忥紝涓嶈惤搴撱�佷笉璋冩ā鍨嬶級
export {
  compileKnowledgeContext,
  KNOWLEDGE_CONTEXT_DRAFT_MAX_ITEMS,
} from '../packages/kernel/src/services/knowledge-context-compiler';
export type {
  KnowledgeContextDraft,
} from '../packages/kernel/src/services/knowledge-context-compiler';
export {
  isWorkspaceRecordType,
  isGovernanceRecordType,
  isGrowthDomainType,
  partitionByDomain,
  WORKSPACE_RECORD_TYPES,
  GOVERNANCE_RECORD_TYPES,
  GROWTH_DOMAIN_TYPES,
} from '../packages/kernel/src/schema/domains';
export {
  buildCreateUserContextInput,
  buildCreateContextFromSelectedSource,
  buildEmitContextCandidate,
  buildConfirmContextCandidate,
  buildUpdateUserContextInput,
  buildActivateContextInput,
  buildArchiveContextInput,
  resolveContextSensitivity,
  clampMemoryPolicy,
  assertScopeRef,
  CreateUserContextInputSchema,
  EmitContextCandidateSchema,
  ConfirmContextCandidateSchema,
  UpdateUserContextInputSchema,
  ActivateContextInputSchema,
  ArchiveContextInputSchema,
  ContextOriginEnum,
  ContextMemoryPolicyEnum,
  ContextSensitivityEnum,
  CONTEXT_DATA_CATEGORIES,
} from '../packages/kernel/src/schema/domain-context';
export {
  buildConfirmSceneActionDraft,
  worldSignalCitationDocumentId,
  sceneDraftActionId,
  canonicalSceneConfirmInput,
  WorldSignalCitationSchema,
  type ConfirmSceneActionDraftInput,
  type WorldSignalCitation,
} from '../packages/kernel/src/schema/domain-scene';
export {
  WORKBENCH_SESSION_PHASES,
  WORKBENCH_SESSION_TRANSITIONS,
  WORKBENCH_SESSION_TERMINAL_PHASES,
  WORKBENCH_SESSION_TTL_MS,
  WorkbenchSessionSchema,
  WorkbenchSessionFileEnvelopeSchema,
  WorkbenchSessionCreateInputSchema,
  WorkbenchSessionUpdateInputSchema,
  WorkbenchSessionAttachActionInputSchema,
  WorkbenchSessionArchiveInputSchema,
  WorkbenchSessionAbandonInputSchema,
  WorkbenchSessionOriginEnum,
  WorkbenchRunStatusSchema,
  WorkbenchKeepPlanSchema,
  WorkbenchArchivedRefSchema,
  WorkbenchChangeLogEntrySchema,
  WorkbenchChangeIntentEnum,
  WorkbenchSessionError,
  buildWorkbenchSessionCreate,
  applyWorkbenchSessionUpdate,
  applyWorkbenchSessionAttachAction,
  applyWorkbenchSessionArchive,
  applyWorkbenchSessionAbandon,
  isWorkbenchSessionExpired,
  canonicalWorkbenchSessionKey,
  type WorkbenchSession,
  type WorkbenchSessionPhase,
  type WorkbenchSessionOrigin,
  type WorkbenchRunStatus,
  type WorkbenchKeepPlan,
  type WorkbenchArchivedRef,
  type WorkbenchChangeLogEntry,
  type WorkbenchSessionFileEnvelope,
  type WorkbenchSessionCreateInput,
  type WorkbenchSessionUpdateInput,
  type WorkbenchSessionAttachActionInput,
  type WorkbenchSessionArchiveInput,
  type WorkbenchSessionAbandonInput,
} from '../packages/kernel/src/schema/workbench-session';
// 第二阶段第 2 段：长期场景实例与运行摘要（P3/P6；entry 可达，纳入指纹）
export {
  SCENE_INSTANCE_PHASES,
  SCENE_INSTANCE_TRANSITIONS,
  SCENE_INSTANCE_TERMINAL_PHASES,
  SCENE_INSTANCE_PURPOSES,
  SCENE_INSTANCE_CADENCE_KINDS,
  SCENE_RUN_STATUSES,
  SCENE_RUN_TERMINAL_STATUSES,
  SCENE_RUN_KINDS,
  SCENE_RUN_SUMMARIES_PER_INSTANCE_MAX,
  SCENE_RUN_SUMMARIES_MAX,
  SCENE_INSTANCES_MAX,
  SCENE_INSTANCE_CHANGE_LOG_MAX,
  SceneInstanceSchema,
  SceneStoreFileEnvelopeSchema,
  SceneRunSummarySchema,
  SceneInstanceCreateInputSchema,
  SceneInstanceUpdateInputSchema,
  SceneInstanceEnterInputSchema,
  SceneInstancePauseInputSchema,
  SceneInstanceResumeInputSchema,
  SceneInstanceCloseInputSchema,
  SceneRunSummaryStartInputSchema,
  SceneRunSummaryFinishInputSchema,
  SceneInstancePurposeEnum,
  SceneInstancePhaseEnum,
  SceneInstanceCadenceKindEnum,
  SceneRunStatusEnum,
  SceneRunKindEnum,
  SceneMaterialAuthorizationSchema,
  SceneCapabilityBindingSchema,
  SceneCadenceSchema,
  SceneOutcomeRefsSchema,
  SceneRunScopeSummarySchema,
  SceneRunReceiptViewSchema,
  SceneInstanceChangeLogEntrySchema,
  SceneInstanceChangeIntentEnum,
  SceneInstanceError,
  buildSceneInstanceCreate,
  applySceneInstanceUpdate,
  applySceneInstanceEnter,
  applySceneInstancePause,
  applySceneInstanceResume,
  applySceneInstanceClose,
  isSceneInstanceUsable,
  canonicalSceneInstanceKey,
  buildSceneRunSummary,
  isSceneRunSummaryTerminal,
  applySceneRunSummaryFinish,
  applySceneRunSummaryScope,
  applySceneRunSummaryInterrupt,
  selectRetainedRunSummaries,
  type SceneInstance,
  type SceneInstancePhase,
  type SceneInstancePurpose,
  type SceneInstanceCadenceKind,
  type SceneRunStatus,
  type SceneRunKind,
  type SceneMaterialAuthorization,
  type SceneCapabilityBinding,
  type SceneCadence,
  type SceneOutcomeRefs,
  type SceneRunScopeSummary,
  type SceneRunReceiptView,
  type SceneRunSummary,
  type SceneInstanceChangeLogEntry,
  type SceneInstanceChangeIntent,
  type SceneStoreFileEnvelope,
  type SceneInstanceCreateInput,
  type SceneInstanceUpdateInput,
  type SceneInstanceEnterInput,
  type SceneInstancePauseInput,
  type SceneInstanceResumeInput,
  type SceneInstanceCloseInput,
  type SceneRunSummaryStartInput,
  type SceneRunSummaryFinishInput,
} from '../packages/kernel/src/schema/scene-instance';
export {
  buildRequestErasure,
  buildErasureAvailabilityPromotion,
  expandErasureCoverage,
  RequestErasureInputSchema,
  ErasureRequestStatusEnum,
  ExecutionAvailabilityEnum,
  ErasureTargetKindEnum,
  ErasureScopeKindEnum,
  ERASURE_TARGET_KINDS,
  ERASURE_TARGET_GROUPS,
  ERASURE_ALL_COVERAGE,
  ERASURE_POLICY_VERSION,
  ERASURE_MATRIX_VERSION,
  EXECUTION_UNAVAILABLE_NOTE,
  EXECUTION_READY_NOTE,
  RETAINED_AUDIT_ENVELOPE_FIELDS,
  IDEMPOTENCY_LEDGER_RETENTION,
  ERASURE_CUTOFF_IS_EXCLUSIVE,
  buildErasureCutoffs,
} from '../packages/kernel/src/schema/domain-erasure';
export {
  createMigrationLedger,
  advanceMigrationStage,
  failMigrationStage,
  classifyTransition,
  canTransition,
  canRetryTo,
  isMigrationStage,
  isTerminalMigrationStage,
  nextMigrationStages,
  MigrationStageEnum,
  MIGRATION_MAIN_STAGES,
  MIGRATION_EXCEPTION_STAGES,
  MIGRATION_TERMINAL_STAGES,
  MIGRATION_POLICY_VERSION,
  CUTOVER_COMMITTED_STAGE,
} from '../packages/kernel/src/schema/domain-migration';
// D2 迁移器专用：权威 schema 重校验与旧对象归一（只读使用，不开放通用 CRUD）
export {
  AnyObjectSchema,
  ObjectSchemas,
  normalizeLegacyObject,
} from '../packages/kernel/src/schema/objects';
export { ObjectTypeEnum } from '../packages/kernel/src/schema/common';
// D3a-1 事件三层与治理当前态投影（主进程授权改读关联体，不扫事件正文）
export {
  authorizeCloudSendFromTriples,
  projectGovernanceCurrentState,
  type CloudSendQuery,
  type ConsentVerdict,
  type GovernanceCurrentState,
} from '../packages/kernel/src/services/governance-projection';
export type {
  EventTriple,
  SessionEventTriple,
  SessionEventBodyDTO,
  SessionEventLinkDTO,
  SessionBodyStatus,
  ObjectHistoryRow,
} from '../packages/kernel/src/schema/event-layers';
// D3a-3-2 hardening-2 P0-1：会话只下发状态 DTO（无 payload/content_sha256/body_id）；
// 自由文本历史只经按对象限域的 projectObjectHistoryRows 返回（reason 限长、不接受 body_id）。
export {
  projectBodyForSession,
  projectLinkForSession,
  projectTripleForSession,
  projectTriplesForSession,
  projectObjectHistoryRows,
  OBJECT_HISTORY_REASON_MAX_LEN,
} from '../packages/kernel/src/schema/event-layers';
export type { ProposalRecord } from '../packages/kernel/src/schema/proposal-record';
// D3a-2-boundary-closeout：内容体三态转换状态机（verify/主进程诊断只读，不开放通用 CRUD）
export {
  classifyBodyTransition,
  envelopeContentEqual,
  validateImportTriplePackage,
  deriveImportOmittedBodyId,
} from '../packages/kernel/src/schema/import-triple';
export type {
  BodyTransition,
  BodyTransitionKind,
  BodyTransitionInput,
} from '../packages/kernel/src/schema/import-triple';
// D3a-4：事件三层擦除原语的规划/物化（仅供 verify 与未来主进程 ErasureCoordinator，
// 不进 renderer/preload/IPC；存储端 redactEventTriples 只接收整体定型请求）
export {
  planEventRedaction,
  buildRedactionChanges,
  REDACTION_SYSTEM_OBJECT_ID,
} from '../packages/kernel/src/schema/event-redaction';
// D3a-3-0：ledger_mode 五态只读识别（verify/未来激活协调器只读使用，不开放写入）
export {
  resolveLedgerMode,
  isSteadyLedgerMode,
  parseActivationJournalEvidence,
  ACTIVATION_JOURNAL_ENVELOPE_VERSION,
  LedgerModeEnum,
  PlatformKindEnum,
  ActivationJournalPhaseEnum,
  LedgerModeEvidenceSchema,
  LedgerModeResolutionSchema,
  LEDGER_MODES,
  STEADY_LEDGER_MODES,
  LEDGER_MODE_REASONS,
  INLINE_WRITABLE_MODES,
  TRIPLE_NATIVE_WRITABLE_MODES,
  isInlineWritableMode,
  isTripleNativeWritableMode,
  inlineWriteBlockCode,
  BUSINESS_WRITABLE_MODES,
  FROZEN_LEDGER_MODES,
  isBusinessWritableMode,
  isFrozenLedgerMode,
  businessWriteBlockCode,
} from '../packages/kernel/src/schema/ledger-mode';
export type {
  LedgerMode,
  PlatformKind,
  ActivationJournalPhase,
  ActivationJournalEvidence,
  RecoveryHint,
  LedgerModeEvidence,
  LedgerModeResolution,
} from '../packages/kernel/src/schema/ledger-mode';
// D3a-3-1：历史迁移两阶段投影（语义投影/身份物化）、六类 blocking quarantine、三计数、激活边界。
// 只供未来 3-3A/3-3B 激活准备与 verify 使用，不开放通用 CRUD、不执行迁移与激活。
export {
  LEGACY_MIGRATION_ID_NAMESPACE,
  materializeEventIdentity,
  assignTripleSequence,
  projectLegacySemanticsBatch,
  materializeSemanticsBatch,
  countMaterializedTriples,
  materializationGateReport,
  assertMaterializationGate,
  buildActivationBoundary,
  isBlockingQuarantineReason,
  canUserAcceptQuarantine,
  QUARANTINE_REASON_CODES,
  QuarantineReasonCodeEnum,
  FirstCutoverIdentitySchema,
  BackfillIdentitySchema,
  ACTIVATION_BOUNDARY_POLICY_VERSION,
} from '../packages/kernel/src/schema/event-activation';
// RFC4122 v5 唯一确定性派生实现（D2 finalize-cutover 与 D3a-3 A 类迁移共用，禁止第二套算法）
export { uuidV5, sha1Bytes } from '../packages/kernel/src/schema/name-uuid';
// D3a-3-3A：A 类 D2 首次 cutover 由 live+archive 生成三层 shadow/staging（只准备、不激活；
// 复用唯一语义投影器与 first_cutover 身份物化，不复制规则，不开放通用 CRUD）。
export {
  buildFirstCutoverShadow,
  FIRST_CUTOVER_ARCHIVE_REASONS,
} from '../packages/kernel/src/schema/first-cutover-shadow';
export type {
  LegacyLiveEvent,
  LegacyArchiveEntry,
  FirstCutoverShadowResult,
  FirstCutoverShadowOk,
  FirstCutoverShadowFailure,
  FirstCutoverBlocking,
  FirstCutoverReconciliation,
  FirstCutoverShadowCounts,
  FirstCutoverArchiveReason,
  BuildFirstCutoverShadowInput,
} from '../packages/kernel/src/schema/first-cutover-shadow';
// D3a-3-3B：B 类既有三层影子离线校验/原样晋升/缺失补建（只准备、不激活；复用唯一语义投影器、
// promote_shadow 身份零改动与 RFC4122 v5 backfill，不复制规则，不开放通用 CRUD）。
export {
  planShadowPromotion,
  SHADOW_PROMOTION_REASON_CODES,
} from '../packages/kernel/src/schema/shadow-promotion';
export type {
  ExistingShadowLayer,
  PlanShadowPromotionInput,
  ShadowPromotionResult,
  ShadowPromotionOk,
  ShadowPromotionFailure,
  ShadowPromotionBlocking,
  ShadowPromotionCounts,
  PromotionItem,
  PromotionIdentity,
  PromotionDisposition,
  PromotionStage,
  ShadowPromotionReasonCode,
} from '../packages/kernel/src/schema/shadow-promotion';
export {
  INLINE_SOURCE_SCHEMA_VERSION,
  projectLegacyEventSemantics,
  assembleTripleFromSemantics,
  projectLegacyEvent,
  validateTripleConsistency,
} from '../packages/kernel/src/schema/event-registry';
export type {
  LegacyEventSemantics,
  IdentityContext,
  MaterializeOptions,
  QuarantineReasonCode,
  QuarantinedLegacyEvent,
  ProjectionCounts,
  MaterializedCounts,
  MaterializationGateReport,
  LegacyBatchItem,
  SemanticsBatchResult,
  ActivationLedgerHead,
  ActivationBoundary,
} from '../packages/kernel/src/schema/event-activation';
// D3a-3-4：唯一激活提交器纯函数（Receipt 封套/无自引用 digest、source_snapshot 严格联合、
// payload 归一与 B 身份零改动对账、重启三证校验、世代接续；只准备/校验，不激活、不落盘）。
export {
  ACTIVATION_ROUTES,
  ActivationRouteEnum,
  TRIPLE_LEDGER_FORMAT_VERSION,
  ACTIVATION_TXN_DIR,
  ACTIVATION_JOURNAL_FILE,
  ACTIVATION_RECEIPT_FILE,
  LEGACY_EVENT_ARCHIVE_FILE,
  MIGRATION_PROVENANCE_FILE,
  ARCHIVE_KEYS_FILE,
  INLINE_LEDGER_FILE,
  ENVELOPES_FILE,
  LINKS_FILE,
  BODIES_FILE,
  STUBS_FILE,
  META_FILE,
  ACTIVATION_WRITE_TARGETS,
  ACTIVATION_DELETE_TARGETS,
  ARCHIVE_PURPOSES,
  ArchivePurposeEnum,
  ACTIVATION_RECEIPT_SCHEMA,
  ACTIVATION_RECEIPT_ENVELOPE_SCHEMA,
  MIGRATION_PROVENANCE_BODY_SCHEMA,
  ACTIVATION_TRANSFORM_VERSION,
  ACTIVATION_CIPHER_ALG,
  A_ROUTE_SOURCE_FILES,
  B_ROUTE_SOURCE_FILES,
  SourceSnapshotSchema,
  sourceFilesForRoute,
  sourceSnapshotDigest,
  activationTxid,
  ActivationLedgerHeadSchema,
  buildPostActivationHead,
  assembleFinalLayers,
  B_DISPOSITIONS,
  BDispositionEnum,
  assertBIdentityUnchanged,
  ReceiptCountsSchema,
  ActivationReceiptSchema,
  ActivationReceiptEnvelopeSchema,
  deriveReceiptId,
  buildActivationReceipt,
  sealActivationReceipt,
  verifyReceiptEnvelope,
  encodeReceiptRef,
  parseReceiptRef,
  MigrationProvenanceEntrySchema,
  MigrationProvenanceBodySchema,
  buildMigrationProvenanceBody,
  buildActivationPayload,
  ACTIVATION_VERIFY_MISMATCHES,
  verifyActivationTriple,
} from '../packages/kernel/src/schema/activation-commit';
export type {
  ActivationRoute,
  SourceSnapshot,
  PostActivationHead,
  FinalTripleLayers,
  FinalTripleActualCounts,
  BDisposition,
  LiveShadowSnapshot,
  ReceiptCounts,
  ActivationReceipt,
  ActivationReceiptEnvelope,
  MigrationProvenanceEntry,
  MigrationProvenanceBody,
  ActivationPayload,
  ActivationPayloadCounts,
  BuildActivationPayloadInput,
  BuildReceiptInput,
  ActivationMetaEvidence,
  VerifyActivationInput,
  VerifyActivationResult,
} from '../packages/kernel/src/schema/activation-commit';
// D3a-2 导出/导入 v4 验证（verify-m3-d3a-2 用，不开放通用 CRUD；刻意不导出 MemoryStorage——主进程只允许文件后端）
export { Kernel } from '../packages/kernel/src/kernel';

// M4 首片：课程大纲 → 可确认的行动候选（纯函数构造层，零 IO）。
// 只向主进程开放高层构造/投影函数，不开放通用 CRUD；renderer 经受限 IPC 拿摘要投影。
export {
  SYLLABUS_MODEL_USED,
  SYLLABUS_SOURCE_VERSION,
  SYLLABUS_TAG_PREFIX,
  SYLLABUS_SUPPORTED_FORMATS,
  SYLLABUS_COMMAND_IMPORT,
  SYLLABUS_COMMAND_CONFIRM,
  buildSyllabusImportPlan,
  projectSyllabusCandidates,
  buildSyllabusConfirmPlan,
  buildSyllabusSourceInvalidation,
  deterministicUuid,
  scanSourceLines,
} from '../packages/kernel/src/services/syllabus-candidates';

// M4 来源闭环步 1.2：来源原文 → 带出处的原子知识点（只读投影，零写入）。
// 知识点在读取时从已落盘的来源正文派生，不落盘、不进新桶；只向主进程开放高层投影。
export {
  KNOWLEDGE_SOURCE_VERSION,
  KNOWLEDGE_MAX_POINTS,
  extractKnowledgePoints,
  projectKnowledgeChains,
} from '../packages/kernel/src/services/source-knowledge';

// M4 学习闭环：ICS 只读解析（会话级，不落库）。主进程据此把用户选中的 .ics 规范化为近期日程与时间约束。
export {
  ICS_MAX_EVENTS,
  ICS_CONSTRAINT_HORIZON_DAYS,
  parseIcsCalendar,
  deriveIcsConstraint,
} from '../packages/kernel/src/services/ics-calendar';

// M4 步 2：只读 SourceAdapter 最小契约（会话级；不落盘、不进 Evidence Vault）。
// 撤销只产出「该失效什么」的计划，实际清理由主进程会话态执行。
export {
  LOCAL_FILE_ACCOUNT_ID,
  ICS_SCOPES,
  SOURCE_CONTRACT_VERSION,
  describeLocalIcsSource,
  normalizeIcsSourceItems,
  buildSyncCursor,
  cursorMatchesSource,
  buildRevokePlan,
} from '../packages/kernel/src/services/source-adapter';
export {
  SceneSourceAuthorizationSchema,
  SceneSourceContextEntrySchema,
  SCENE_SOURCE_ERROR_CODES,
  SceneSourceError,
  assertSceneSourceAuthorization,
  buildSceneSourceContext,
} from '../packages/kernel/src/services/scene-source-context';

// D3b-0 全域擦除协调器纯函数（成员证据/drift/入向引用闭包/矩阵/备份/命令键/治理自清理/登记快照）。
// 仅供主进程未来 ErasureCoordinator 与 verify 使用，不进 renderer/preload/IPC 写通道。
export {
  ClosureBlockingReasonEnum,
  ScopeDriftReasonEnum,
  classifyObjectMembership,
  detectErasureScopeDrift,
  assertErasureScopePlanReady,
  buildErasureScopeSnapshot,
  computeInboundReferenceClosure,
  EXTENDED_ERASURE_LOCATIONS,
  diffErasureCoverageMatrix,
  HARD_DELETE_REQUIRED_GROUPS,
  validateHardDeleteGroupCoverage,
  selectBackupsForRevocation,
  classifyCommandKeys,
  assertNoBlockingCommandKeys,
  locateGovernanceSelfCleanup,
  resolveSubsetDraftAttribution,
  resolveCommandPrimaryKey,
  isCommandKeySuffixToken,
  COMMAND_KEY_SUFFIX_STAGE_WORDS,
} from '../packages/kernel/src/schema/erasure-closure';
export type {
  ErasureHead,
  ErasureScopeSnapshot,
  ObjectMembership,
  ErasureScopeDriftResult,
  UnlinkInstruction,
  ClosureBlocking,
  InboundReferenceClosure,
  CoverageMatrixDiffInput,
  ActiveBackupInfo,
  CommandKeyEntry,
  CommandKeyPolicy,
  ClassifiedCommandKeys,
  DraftAttributionItem,
  DraftAttributionResult,
} from '../packages/kernel/src/schema/erasure-closure';
// D3b-6-0 hard_delete 能力报告纯函数层（逐组适配器证据 + 外部残留静态声明；不接生产、不解封）
export {
  HardDeleteGroupEvidenceCodeEnum,
  HardDeleteGroupCapabilitySchema,
  HardDeleteCapabilityReportSchema,
  HARD_DELETE_REPORT_GROUP_ORDER,
  ExternalResidueDeclarationSchema,
  EXTERNAL_RESIDUE_MATRIX_VERSION,
  buildHardDeleteAvailableGroups,
  collectHardDeleteCapabilityGaps,
  HARD_DELETE_GROUP_PLAN_FIELDS,
  isGroupPlanBound,
  HARD_DELETE_GROUP_IMPLEMENTATION,  HARD_DELETE_GROUP_BASELINE,
  baselineEvidenceCode,
  buildPlatformHardDeleteReport,
  enumerateExternalConnectorWritePoints,
  buildPlatformExternalResidueDeclaration,
  PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS,
  HARD_DELETE_GROUP_CHECK_STAGE,
  HARD_DELETE_LOCAL_SCHEMA_ALLOWLIST,
  HARD_DELETE_FORBIDDEN_LOCAL_SCHEMAS,
  // D3b-6-5c：非副本组立法（erasure_maintenance 不走副本组四布尔判据）
  HARD_DELETE_NON_COPY_GROUPS,
  isHardDeleteNonCopyGroup,
  isNonCopyGroupAvailable,
  // D3b-6-5b-2：逐类义务判定 + 覆盖完成码集合
  evaluateCacheKindDuty,
  summarizeCacheGroupDuty,
  HARD_DELETE_COVERAGE_COMPLETE_CODES,
} from '../packages/kernel/src/schema/erasure-hard-delete-capability';
// D3b-6-5b：缓存定位符（prepare 期冻结，五分支判别联合 + 恰含五类）
export {
  ViewCacheLocatorSchema,
  SessionProjectionGapSchema,
  DerivedIndexGapSchema,
  ExportCacheGapSchema,
  CoordinatorTempGapSchema,
  ErasureCacheLocatorSchema,
  ErasureCacheLocatorsSchema,
  CACHE_LOCATOR_DOMAIN,
  CACHE_LOCATOR_KIND_ORDER,
  CACHE_LOCATOR_GAP_KINDS,
  VIEW_CACHE_FILE_NAME,
  computeViewCacheBeforeCommitment,
  VIEW_CACHE_EMPTY_COMMITMENT,
  ErasureCacheTerminalSchema,
  CACHE_EVIDENCE_GAP_SCHEMA,
  CACHE_GAP_NO_PROVIDER,
  CACHE_GAP_LEGACY_NO_LOCATOR,
  // D3b-6-5b-2：版本化 provider registry（显式覆盖五类，禁补集推导）
  CACHE_GAP_NOT_MATERIALIZED,
  CACHE_MATERIALIZATION_STATUS,
  CacheProviderEntrySchema,
  CacheProviderRegistrySchema,
  CACHE_PROVIDER_REGISTRY,
  CACHE_MATERIALIZED_KINDS,
  CACHE_NOT_MATERIALIZED_KINDS,
  cacheProviderStatus,
  isCacheMaterialized,
  isCacheNotMaterialized,
  assertCacheProviderRegistryIntegrity,
} from '../packages/kernel/src/schema/erasure-closure';
// D3b-6-5：workspace_content 独立冻结定位符（恰一条：五类 kinds +
// thread_ids/object_ids/thread_message_counts/unlink_instructions + 重算承诺）
// M4 最终复验 §3：恢复读取路径容忍旧四类 locator（normalize 升级为五类）。
export {
  WORKSPACE_CONTENT_KINDS,
  LEGACY_WORKSPACE_CONTENT_KINDS,
  normalizePersistedWorkspaceLocators,
  deriveRuntimeWorkspaceLocators,
  isValidPersistedWorkspaceLocator,
  expandKnowledgeErasureCascade,
  ErasureWorkspaceLocatorSchema,
  ErasureWorkspaceLocatorsSchema,
  LegacyErasureWorkspaceLocatorSchema,
  LegacyErasureWorkspaceLocatorsSchema,
  PersistedWorkspaceLocatorsSchema,
  WORKSPACE_LOCATOR_DOMAIN,
  computeWorkspaceBeforeCommitment,
} from '../packages/kernel/src/schema/erasure-closure';
// D3b-6-5b hardening P1：权威 ISO 校验器（runtime 的 ticket.now 复用，
// 避免两处时间口径漂移）+ 阶段 5 结果 Schema（终验先做权威解析）
// + 变体感知入口（P0：计划变体与 gap 枚举的绑定）
export {
  CachesClearedResultSchema,
  cachesClearedResultForPlan,
  cacheClearedExpectedGap,
  CacheClearedVariantEnum,
  Iso,
} from '../packages/kernel/src/schema/erasure-journal';
export type { ErasureCacheTerminal } from '../packages/kernel/src/schema/erasure-closure';
export type {
  ErasureCacheLocator,
  ErasureCacheLocators,
} from '../packages/kernel/src/schema/erasure-closure';
export type {
  HardDeleteGroupEvidenceCode,
  HardDeleteGroupCapability,
  HardDeleteCapabilityReport,
  ExternalResidueDeclaration,
  BuildAvailableGroupsInput,
  BuildAvailableGroupsResult,
  HardDeleteCapabilityGaps,
  HardDeleteGroupBaseline,
  FrozenPlanLocatorView,
} from '../packages/kernel/src/schema/erasure-hard-delete-capability';
// D3b-0 三域隔离 HMAC（scope-v1/evidence-v1/receipt-v1）与密钥生命周期（纯函数，不做真实落盘）
export {
  ERASURE_HMAC_ALG,
  ERASURE_HMAC_DOMAINS,
  hmacSha256,
  hmacSha256Hex,
  domainHmacHex,
  computeScopeCommitment,
  computeEvidenceCommitment,
  computeReceiptHmac,
  generateErasureHmacKey,
  timingSafeEqualHex,
} from '../packages/kernel/src/schema/erasure-hmac';
export type { ErasureHmacDomain, ErasureHmacKeyRecord } from '../packages/kernel/src/schema/erasure-hmac';
// D3b-0 永久 Receipt / 可擦 EvidenceBody Schema 与签发/验证（身份绑定、unsigned receipt 投影）
export {
  ErasureGroupResultEnum,
  ErasureRetainedReasonEnum,
  LegacyArchiveStatusEnum,
  ErasureVerificationStateEnum,
  ErasureCompletionReceiptSchema,
  toUnsignedReceipt,
  ErasureScopeDescriptorSchema,
  ErasureEvidenceBodySchema,
  issueErasureReceipt,
  verifyErasureReceipt,
} from '../packages/kernel/src/schema/erasure-receipt';
export type {
  ErasureGroupResult,
  LegacyArchiveStatus,
  ErasureVerificationState,
  ErasureCompletionReceipt,
  UnsignedErasureReceipt,
  ErasureScopeDescriptor,
  ErasureEvidenceBody,
  IssueErasureReceiptInput,
  VerifyErasureReceiptResult,
} from '../packages/kernel/src/schema/erasure-receipt';
// D3b-0 最小 journal 信封 + 加密 PlanBody Schema + 恢复矩阵（纯解析/分类，不做 IO）
export {
  ERASURE_JOURNAL_ENVELOPE_VERSION,
  ErasureJournalPhaseEnum,
  ErasureJournalDataSchema,
  ErasureJournalFileEnvelopeSchema,
  ErasureJournalWebEnvelopeSchema,
  parseErasureJournalEvidence,
  ERASURE_PLAN_STAGES,
  ErasurePlanBodySchema,
  ERASURE_REDACTION_BATCH_SIZE,
  ErasureDraftsModeEnum,
  ErasureDraftsPlanSchema,
  ErasureUnmappedKeysPolicyEnum,
  ErasureCoverageSchema,
  ErasureExecutionPlanSchema,
  ERASURE_EXECUTION_COMMITMENT_KIND,
  computeErasurePlanExecutionCommitment,
  executionPlanFromPlanBody,
  computeErasurePlanExecutionCommitmentFromBody,
  assertErasurePlanBodyCommitment,
  // D3b-6-3：preview 承诺（与 execution 承诺分离；只覆盖源事实）
  ERASURE_PREVIEW_COMMITMENT_KIND,
  ERASURE_PREVIEW_SOURCE_FIELDS,
  ERASURE_PREVIEW_EXECUTION_ARTIFACT_FIELDS,
  previewProjectionFromPlan,
  computeErasurePreviewCommitment,
  // D3b-6-4：字段分类权威表 + 完整性守卫（防新增字段静默漏绑）
  ERASURE_PLAN_FIELD_CLASSIFICATION,
  assertPreviewFieldClassificationComplete,
  ErasureClearedCacheKindEnum,
  ErasureStageResultsSchema,
  PreallocatedEventsSchema,
  STAGE_RESULT_KEYS,
  createInitialStageBitmap,
  createInitialStageResults,
  ErasureRecoveryDecisionEnum,
  classifyErasureRecovery,
} from '../packages/kernel/src/schema/erasure-journal';
export type {
  ErasureJournalPhase,
  ErasureJournalData,
  ErasureJournalEvidence,
  ErasurePlanStage,
  ErasurePlanBody,
  ErasureDraftsMode,
  ErasureDraftsPlan,
  ErasureUnmappedKeysPolicy,
  ErasureCoverage,
  ErasureExecutionPlan,
  ErasureClearedCacheKind,
  ErasureStageResults,
  PreallocatedEvents,
  ErasureRecoveryDecision,
  ErasureRecoveryInput,
  ErasureRecoveryClassification,
} from '../packages/kernel/src/schema/erasure-journal';
// D3b-0 不可伪造阶段能力票据（进程内对象身份，不可序列化，不进文件/IPC/preload/renderer）
export {
  ErasureCapabilityPortEnum,
  ErasureCapabilityPhaseEnum,
  ERASURE_STAGE_ALLOWED_PORTS,
  ERASURE_STAGE_BY_PHASE,
  stageMatchesPhase,
  isPortAllowedInStage,
  ERASURE_PHASE_ALLOWED_PORTS,
  isPortAllowedInPhase,
  createErasureCapabilityRegistry,
  createErasureMaintenanceLease,
  assertMaintenanceBindingShape,
  freezeMaintenanceBinding,
  frozenAuthorityEqual,
  ErasureFrozenEventAuthoritySchema,
} from '../packages/kernel/src/schema/erasure-capability';
export type {
  ErasureCapabilityPort,
  ErasureCapabilityPhase,
  ErasureCapabilityToken,
  IssueCapabilityInput,
  VerifyCapabilityInput,
  ErasureCapabilityRegistry,
  ErasureMaintenanceBinding,
  ErasureMaintenanceAdvance,
  ErasureMaintenanceLease,
  ErasureFrozenEventAuthority,
  ErasureFrozenRedactionBatch,
} from '../packages/kernel/src/schema/erasure-capability';
// D3b-2 步骤2：ErasureRequest 状态转移 Schema 与纯函数（治理三层草稿，不做 IO）
export {
  ErasureStatusTransitionKindEnum,
  ErasureStatusTransitionSchema,
  ERASURE_TRANSITIONS_BY_PHASE,
  assertTransitionAllowedInPhase,
  buildErasureRequestStatusUpdate,
} from '../packages/kernel/src/schema/erasure-status';
export type {
  ErasureStatusTransition,
  ErasureStatusTransitionKind,
  UpdateErasureRequestStatusRequest,
  ErasureStatusUpdate,
} from '../packages/kernel/src/schema/erasure-status';

// D3b-1 对象物理擦除纯事务变换（仅供 verify 与未来主进程 ErasureCoordinator，
// 不进 renderer/preload/IPC 写通道；文件端 eraseDomainObjects 是 JsonFileStorage 内部方法）。
export {
  countUnlinked,
  eraseRequestHasWork,
  computeErasurePlanCommitment,
  recognizeCompletedErasure,
  validateEraseDomainObjectsRequest,
  buildErasureReferencesAuditDraft,
  verifyErasureBusinessCredential,
  verifyErasurePlanAgainstState,
  applyDomainObjectErasure,
} from '../packages/kernel/src/storage/domain-erasure';

// D3b-3（3-3-0）备份批量吊销与归档事务纯函数/严格 Schema（备份 registry txn journal、
// archive-keys v2、不可变 ArchiveSettlementManifest + current pointer、archive-txn transaction.json、
// per-request 明文删除 manifest、settlement 链遍历与逐 purpose 状态向量）。
// 仅供主进程未来 ErasureCoordinator committed 阶段与 verify 使用，不进 renderer/preload/IPC 写通道。
export {
  ArchiveEncEnvelopeSchema,
  ArchiveKeysV1EntrySchema,
  ArchiveKeysV1DocSchema,
  ArchiveInlineLedgerDataSchema,
  BACKUP_REGISTRY_FILE,
  BACKUP_REGISTRY_STAGE,
  BACKUP_REGISTRY_TXN,
  BACKUP_FORMAT_VERSION,
  BACKUP_REGISTRY_SCHEMA,
  BACKUP_REGISTRY_TXN_SCHEMA,
  ActiveBackupRecordSchema,
  RevokedBackupRecordSchema,
  BackupRecordSchema,
  BackupRegistryDocSchema,
  BackupRegistryTxnJournalSchema,
  classifyBackupRegistryRecovery,
  ARCHIVE_KEYS_VERSION,
  ArchiveKeyEntryV2Schema,
  ArchiveKeysV2DocSchema,
  SETTLEMENT_MANIFEST_SCHEMA,
  SETTLEMENT_CURRENT_SCHEMA,
  ArchiveSettlementActionSchema,
  ArchiveSettlementManifestSchema,
  ArchiveSettlementCurrentPointerSchema,
  computeSettlementManifestCommitment,
  ErasureArchivePlanEntrySchema,
  ErasureArchivePlanSchema,
  computeRemovedEventIdsCommitment,
  assertPointerAnchorsManifest,
  assertManifestMatchesArchivePlan,
  acceptArchiveSettlement,
  ARCHIVE_TXN_SCHEMA,
  ArchiveTransactionJsonSchema,
  nextArchiveForwardSteps,
  DELETE_MANIFEST_SCHEMA,
  DeleteManifestLocatorSchema,
  ErasurePlaintextLocatorSchema,
  ErasurePlaintextLocatorsSchema,
  ErasureDeleteManifestSchema,
  computeDeleteManifestCommitment,
  deleteManifestConverged,
  walkSettlementChain,
  computePurposeStateVector,
  verifyArchiveSettlementChain,
} from '../packages/kernel/src/schema/archive-settlement';
export {
  ErasureQuarantineDispositionEnum,
  ErasureQuarantineFrozenLocatorSchema,
  ErasureQuarantinePlanSchema,
  canonicalQuarantineRecord,
  computeQuarantineRecordsCommitment,
  acceptQuarantineSettlement,
  verifyQuarantineConverged,
  computeQuarantineAbsenceMarker,
  buildQuarantinePlan,
} from '../packages/kernel/src/schema/quarantine-settlement';
export type {
  ErasureQuarantineDisposition,
  ErasureQuarantinePlan,
} from '../packages/kernel/src/schema/quarantine-settlement';
export type {
  ArchivePurpose,
  ArchiveEncEnvelope,
  ArchiveKeysV1Entry,
  ArchiveKeysV1Doc,
  ArchiveInlineLedgerData,
  BackupRecord,
  BackupRegistryDoc,
  BackupRegistryTxnJournal,
  BackupRegistryRecoveryDecision,
  BackupRegistryRecoveryInput,
  BackupRegistryRecovery,
  ArchiveKeyEntryV2,
  ArchiveKeysV2Doc,
  ArchiveSettlementAction,
  ArchiveSettlementManifest,
  ArchiveSettlementCurrentPointer,
  ErasureArchivePlanEntry,
  ErasureArchivePlan,
  PointerAnchor,
  ArchiveTransactionJson,
  ArchiveSettlementAcceptance,
  ArchiveForwardStep,
  ArchiveObservedState,
  DeleteManifestLocator,
  ErasureDeleteManifest,
  PurposeState,
} from '../packages/kernel/src/schema/archive-settlement';
// M4 Step 4C：Context Package 交接边界（版本化 Schema + 有界预览编译，零模型调用）。
export {
  compileContextPackagePreview,
  ContextPackagePreviewSchema,
  CONTEXT_PACKAGE_VERSION,
  CONTEXT_PACKAGE_PURPOSES,
  CONTEXT_PACKAGE_MAX_ITEMS,
} from '../packages/kernel/src/services/context-package-compiler';
export type {
  ContextPackagePreview,
  ContextPackagePurpose,
} from '../packages/kernel/src/services/context-package-compiler';
// M5B：场景协议四件套 + 候选/Worker 输出投影（主进程侧单一权威校验）。
export {
  SCENE_PROTOCOL_VERSION,
  SCENE_MANIFEST_VERSION,
  SCENE_SESSION_VERSION,
  SCENE_TICKET_VERSION,
  SCENE_RECEIPT_VERSION,
  SCENE_CANDIDATE_VERSION,
  SCENE_WORKER_RESULT_VERSION,
  SceneManifestSchema,
  SceneSessionSchema,
  CapabilityInvocationTicketSchema,
  SceneReceiptSchema,
  SceneWorkerResultSchema,
  SceneCandidateEnvelopeSchema,
  SCENE_PURPOSES,
  SCENE_CANDIDATE_TYPES,
  SCENE_MAX_CANDIDATES,
  SCENE_PROJECTION_MAX_BYTES,
  SCENE_WORKER_TIMEOUT_MS,
  OPENMAIC_PINNED_COMMIT_SHA,
  OPENMAIC_PINNED_VERSION,
  OPENMAIC_ADAPTER_VERSION,
  OPENMAIC_PROJECT_REFERENCE_CARD,
  OPENMAIC_CAPABILITY_MANIFEST,
  WORLD_TOPIC,
  WORLD_TIME_WINDOWS,
  WORLD_SOURCE_DOMAINS,
  ARXIV_API_BASE,
  GITHUB_API_BASE,
  WORLD_CABIN_CONNECTOR_PROJECT_ID,
  WORLD_CABIN_ADAPTER_VERSION,
  WORLD_MAX_ITEMS,
  WORLD_DISPLAY_MAX,
  WORLD_SIGNAL_VERSION,
  WorldSignalSchema,
  WORLD_CABIN_CAPABILITY_MANIFEST,
  SCENE_HANDOFF_VERSION,
  HANDOFF_PURPOSE,
  HANDOFF_TICKET_TTL_MS,
  SceneHandoffPackageSchema,
  SceneHandoffTicketSchema,
  SceneHandoffEvidenceSchema,
  assertSceneWording,
} from '../packages/kernel/src/services/scene-protocol';
export type {
  SceneManifest,
  SceneSession,
  CapabilityInvocationTicket,
  SceneReceipt,
  SceneWorkerResult,
  SceneCandidateEnvelope,
  WorldSignal,
  SceneHandoffPackage,
  SceneHandoffTicket,
  SceneHandoffEvidence,
} from '../packages/kernel/src/services/scene-protocol';
// M5B：能力注册中心（M5A 单一权威）——场景运行前登记事实卡/Manifest 并做合同预检。
export {
  createCapabilityRegistry,
  CapabilityManifestSchema,
  ProjectReferenceCardSchema,
  CapabilityInvocationRequestSchema,
  CAPABILITY_SCOPE_NAMES,
  CAPABILITY_CATEGORIES,
  INTEGRATION_LEVELS,
  BUILTIN_CAPABILITY_MANIFESTS,
} from '../packages/kernel/src/services/capability-registry';
export type {
  CapabilityManifest,
  CapabilityManifestInput,
  CapabilityInvocationRequest,
  CapabilityInvocationAudit,
  CapabilityRegistry,
  ProjectReferenceCard,
} from '../packages/kernel/src/services/capability-registry';
// M6A：AgentRuntime 供应商无关契约（Pi 候选信封/回执/Worker 协议 Schema）。
export {
  AGENT_CONTEXT_PACKAGE_VERSION,
  AGENT_CANDIDATE_VERSION,
  AGENT_RUN_RECEIPT_VERSION,
  AGENT_WORKER_PROTOCOL_VERSION,
  AGENT_CANDIDATE_TYPES,
  AGENT_STATEMENT_KINDS,
  AGENT_MAX_CANDIDATES,
  AGENT_MODEL_MODES,
  AGENT_RUN_STATUSES,
  AGENT_RUNTIME_PINNED,
  AGENT_CANDIDATE_TTL_MS,
  AGENT_DELIBERATION_CAPABILITY_ID,
  AGENT_RUN_TICKET_TTL_MS,
  AGENT_MAX_DELIVERED_IDS,
  AGENT_PROJECTION_VERSION,
  AGENT_PROJECTION_MAX_BYTES,
  AGENT_PROJECTION_OBJECT_MAX_BYTES,
  PI_AGENT_PROJECT_REFERENCE_CARD,
  PI_DELIBERATION_CAPABILITY_MANIFEST,
  AgentCandidateEnvelopeSchema,
  AgentWorkerRequestSchema,
  AgentWorkerResultSchema,
  AgentRunReceiptSchema,
  AgentRunTicketSchema,
  AgentKnowledgeProjectionSchema,
  AgentKnowledgeProjectionEntrySchema,
  AgentTaskDirectiveSchema,
} from '../packages/kernel/src/services/agent-runtime';
export type {
  AgentCandidateType,
  AgentStatementKind,
  AgentModelMode,
  AgentRunStatus,
  AgentCandidateEnvelope,
  AgentWorkerRequest,
  AgentWorkerResult,
  AgentRunReceipt,
  AgentRunTicket,
  AgentKnowledgeProjection,
  AgentKnowledgeProjectionEntry,
  AgentTaskDirective,
} from '../packages/kernel/src/services/agent-runtime';
// M6B-1：Builder 供应商无关契约（作业/计划/patch/测试/diff/回执六件套 + 稳定码 + 限额）。
export {
  BUILDER_JOB_REQUEST_VERSION,
  BUILDER_PLAN_VERSION,
  BUILDER_PATCH_REQUEST_VERSION,
  BUILDER_TEST_RESULT_VERSION,
  BUILDER_DIFF_ARTIFACT_VERSION,
  BUILDER_RECEIPT_VERSION,
  BUILDER_WORKER_PROTOCOL_VERSION,
  BUILDER_ISOLATION_KINDS,
  BUILDER_APPROVAL_STATES,
  BUILDER_TOOL_NAMES,
  BUILDER_TEST_PLAN_IDS,
  BUILDER_FIXTURE_IDS,
  BUILDER_TASK_IDS,
  BUILDER_RUN_STATUSES,
  BUILDER_MAX_CHANGED_FILES,
  BUILDER_MAX_PATCH_BYTES,
  BUILDER_MAX_READ_FILE_BYTES,
  BUILDER_TEST_TIMEOUT_MS,
  BUILDER_MAX_STREAM_CHARS,
  BUILDER_MAX_DIFF_CHARS,
  BUILDER_MAX_ALLOWED_PATHS,
  BUILDER_MAX_PLAN_STEPS,
  BUILDER_ERROR_CODES,
  BUILDER_CONTROL_PATH_PREFIXES,
  BUILDER_CONTROL_PATH_NAMES,
  BUILDER_EXECUTION_PORT_METHODS,
  SAFE_RELATIVE_PATH_PATTERN,
  isSafeRelativePath,
  isControlPath,
  builderErrorCodeOf,
  BuilderJobRequestSchema,
  BuilderPlanSchema,
  BuilderPlanStepSchema,
  BuilderPatchRequestSchema,
  BuilderPatchOperationSchema,
  BuilderTestResultSchema,
  BuilderDiffArtifactSchema,
  BuilderDiffFileSchema,
  BuilderReceiptSchema,
} from '../packages/kernel/src/services/builder-contract';
export type {
  BuilderIsolationKind,
  BuilderApprovalState,
  BuilderToolName,
  BuilderTestPlanId,
  BuilderFixtureId,
  BuilderTaskId,
  BuilderRunStatus,
  BuilderErrorCode,
  BuilderExecutionPortMethod,
  BuilderJobRequest,
  BuilderPlan,
  BuilderPlanStep,
  BuilderPatchRequest,
  BuilderPatchOperation,
  BuilderTestResult,
  BuilderDiffArtifact,
  BuilderReceipt,
} from '../packages/kernel/src/services/builder-contract';
import {
  BUILDER_RUN_TICKET_VERSION,
  BUILDER_RUN_TICKET_MAX_TTL_MS,
  BUILDER_WORKER_TOOL_NAMES,
  BUILDER_TICKET_MAX_TOOL_ALLOWLIST,
  BuilderRunTicketSchema,
  computeBuilderJobCommitment,
  computeWorkerEngineCommitment,
  validateBuilderTicketConsumption,
} from '../packages/kernel/src/services/builder-run-ticket';
export {
  BUILDER_RUN_TICKET_VERSION,
  BUILDER_RUN_TICKET_MAX_TTL_MS,
  BUILDER_WORKER_TOOL_NAMES,
  BUILDER_TICKET_MAX_TOOL_ALLOWLIST,
  BuilderRunTicketSchema,
  computeBuilderJobCommitment,
  computeWorkerEngineCommitment,
  validateBuilderTicketConsumption,
};
export type {
  BuilderRunTicket,
  BuilderRunTicketState,
  BuilderWorkerToolName,
  BuilderWorkerEngineFile,
  BuilderTicketConsumptionProof,
  BuilderTicketRejectionCode,
  BuilderTicketValidationOk,
  BuilderTicketValidationFailure,
} from '../packages/kernel/src/services/builder-run-ticket';
// M6B-3：Builder 运行记录契约（确定性 record_id + 全生命周期状态 + 单一 owner view 投影）。
import {
  BUILDER_RUN_RECORD_VERSION,
  BUILDER_RUN_RECORD_STATUSES,
  BUILDER_RUN_RECORD_INTERMEDIATE_STATUSES,
  BUILDER_RUN_RECORD_TERMINAL_STATUSES,
  BUILDER_RUN_RECORD_CLOCK_SOURCE,
  BuilderRunRecordSchema,
  BuilderRunRecordIdentitySchema,
  canonicalBuilderRunRecordJson,
  computeBuilderRunRecordId,
  buildBuilderRunRecord,
  parseBuilderRunRecord,
  projectBuilderRunRecordView,
} from '../packages/kernel/src/services/builder-run-record';
export {
  BUILDER_RUN_RECORD_VERSION,
  BUILDER_RUN_RECORD_STATUSES,
  BUILDER_RUN_RECORD_INTERMEDIATE_STATUSES,
  BUILDER_RUN_RECORD_TERMINAL_STATUSES,
  BUILDER_RUN_RECORD_CLOCK_SOURCE,
  BuilderRunRecordSchema,
  BuilderRunRecordIdentitySchema,
  canonicalBuilderRunRecordJson,
  computeBuilderRunRecordId,
  buildBuilderRunRecord,
  parseBuilderRunRecord,
  projectBuilderRunRecordView,
};
export type {
  BuilderRunRecord,
  BuilderRunRecordStatus,
  BuilderRunRecordIdentity,
  BuilderRunRecordView,
} from '../packages/kernel/src/services/builder-run-record';

// M6C：Skill Evaluation Bench 契约（候选冻结信封 + 评测报告 + 裁决合成 + 敏感泄漏扫描）。
import {
  SKILL_EVAL_REPORT_VERSION,
  SKILL_EVAL_VERDICTS,
  SKILL_EVAL_HARD_GATE_CODES,
  SKILL_EVAL_STABILITY_CODES,
  SkillCandidateEnvelopeSchema,
  SkillEvalReportSchema,
  canonicalSkillEvalJson,
  computeCandidateEnvelopeId,
  computeSkillEvalReportId,
  combineSkillEvalVerdict,
  findSensitiveLeaks,
} from '../packages/kernel/src/services/skill-eval-contract';
export {
  SKILL_EVAL_REPORT_VERSION,
  SKILL_EVAL_VERDICTS,
  SKILL_EVAL_HARD_GATE_CODES,
  SKILL_EVAL_STABILITY_CODES,
  SkillCandidateEnvelopeSchema,
  SkillEvalReportSchema,
  canonicalSkillEvalJson,
  computeCandidateEnvelopeId,
  computeSkillEvalReportId,
  combineSkillEvalVerdict,
  findSensitiveLeaks,
};
export type {
  SkillEvalVerdict,
  SkillEvalHardGateCode,
  SkillEvalStabilityCode,
  SkillCandidateEnvelope,
  SkillEvalReport,
} from '../packages/kernel/src/services/skill-eval-contract';

// P11（2B）：外部 Skill 接入——安装记录、相位状态机、制品格式校验（entry 可达，纳入指纹）
export {
  EXTERNAL_SKILL_PHASES,
  EXTERNAL_SKILL_TRANSITIONS,
  EXTERNAL_SKILL_INTENTS,
  EXTERNAL_SKILL_ERROR_CODES,
  EXTERNAL_SKILL_MAX_FILES,
  EXTERNAL_SKILL_MAX_FILE_BYTES,
  EXTERNAL_SKILL_MAX_TOTAL_BYTES,
  EXTERNAL_SKILL_MAX_TOKEN_LENGTH,
  EXTERNAL_SKILL_MAX_SKILLS,
  EXTERNAL_SKILL_MAX_INSTALLS,
  EXTERNAL_SKILL_CHANGE_LOG_MAX,
  ExternalSkillSourceFileSchema,
  ExternalSkillSourceRecordSchema,
  ExternalSkillChangeLogEntrySchema,
  ExternalSkillInstallSchema,
  ExternalSkillStoreFileEnvelopeSchema,
  ExternalSkillError,
  parseExternalSkillArtifact,
  EXTERNAL_SKILL_ARTIFACT_FORMATS,
  inferExternalSkillArtifactFormat,
  parseExternalSkillTextArtifact,
  parseExternalSkillArtifactAny,
  buildExternalSkillRecord,
  applyExternalSkillFetched,
  applyExternalSkillEvaluated,
  applyExternalSkillInstalled,
  applyExternalSkillDisabled,
  applyExternalSkillEnabled,
  applyExternalSkillRolledBack,
  applyExternalSkillRemoved,
  applyExternalSkillCorrupted,
  isExternalSkillUsable,
  externalSkillArtifactRelativeDir,
  type ExternalSkillPhase,
  type ExternalSkillIntent,
  type ExternalSkillArtifactFormat,
  type ExternalSkillErrorCode,
  type ExternalSkillSourceFile,
  type ExternalSkillSourceRecord,
  type ExternalSkillChangeLogEntry,
  type ExternalSkillInstall,
  type ExternalSkillStoreFileEnvelope,
} from '../packages/kernel/src/schema/external-skill';

// P13：场景级个人认识（model）授权复核与上下文摘要（纯函数零 IO）。
export {
  SceneModelAuthorizationSchema,
  SceneModelContextEntrySchema,
  SceneModelSuggestionSchema,
  SCENE_MODEL_ERROR_CODES,
  SceneModelError,
  assertSceneModelAuthorization,
  buildSceneModelContext,
  buildSceneModelSuggestion,
  deriveSceneModelAuthorization,
  type SceneModelAuthorization,
  type SceneModelContextEntry,
  type SceneModelSuggestion,
  type SceneModelErrorCode,
  type ModelAuthorityView,
  type SceneModelLookup,
} from '../packages/kernel/src/services/scene-model-context';

// P13：个人认识版本链视图（成长页展示当前认识/适用范围/证据/历史，纯函数零 IO）。
export {
  personalModelEntryOf,
  buildPersonalModelChains,
  traceModelHistory,
  type PersonalModelEntry,
  type PersonalModelChain,
} from '../packages/kernel/src/services/model-history';

// P5：能力证据集——Schema、活体判定、选中过滤、Markdown 渲染（纯函数零 IO，entry 可达纳入指纹）
export {
  CAPABILITY_EVIDENCE_SET_MAX,
  CAPABILITY_EVIDENCE_ITEM_MAX,
  CAPABILITY_EVIDENCE_CHANGE_LOG_MAX,
  CAPABILITY_EVIDENCE_GAP_MAX,
  CAPABILITY_EVIDENCE_CONTEXT_MAX,
  CAPABILITY_EVIDENCE_SUMMARY_MAX,
  CAPABILITY_EVIDENCE_TITLE_MAX,
  CAPABILITY_EVIDENCE_EXCERPT_MAX,
  CAPABILITY_EVIDENCE_INTENTS,
  CAPABILITY_EVIDENCE_ERROR_CODES,
  EVIDENCE_INVALID_REASONS,
  EVIDENCE_INVALID_LABEL,
  CapabilityEvidenceChangeLogEntrySchema,
  CapabilityEvidenceItemSchema,
  CapabilityEvidenceSetSchema,
  CapabilityEvidenceStoreFileEnvelopeSchema,
  CapabilityEvidenceError,
  buildEvidenceSet,
  applyEvidenceSetEdit,
  applyEvidenceItemAdd,
  applyEvidenceItemEdit,
  applyEvidenceItemRemove,
  applyEvidenceSelection,
  resolveEvidenceItemState,
  resolveEvidenceSet,
  selectEvidenceItems,
  buildCapabilityEvidenceMarkdown,
  type CapabilityEvidenceIntent,
  type CapabilityEvidenceErrorCode,
  type EvidenceInvalidReason,
  type CapabilityEvidenceChangeLogEntry,
  type CapabilityEvidenceItem,
  type CapabilityEvidenceSet,
  type CapabilityEvidenceStoreFileEnvelope,
  type EvidenceResolution,
} from '../packages/kernel/src/schema/capability-evidence';

// ── P8：跨场景多视角汇总（视角卡快照 + 活体重算 + 张力并列） ───────────────
export {
  SCENE_SYNTHESIS_VERSION,
  SCENE_SYNTHESIS_MAX,
  SYNTHESIS_VIEW_MIN,
  SYNTHESIS_VIEW_MAX,
  SYNTHESIS_EVIDENCE_MAX,
  SYNTHESIS_JUDGMENT_MAX,
  SYNTHESIS_QUESTION_MAX,
  SYNTHESIS_NOTE_MAX,
  SYNTHESIS_EXCERPT_MAX,
  SYNTHESIS_TITLE_MAX,
  SYNTHESIS_REF_STATES,
  SYNTHESIS_JUDGMENT_SOURCES,
  SYNTHESIS_VIEW_UNAVAILABLE_REASONS,
  SYNTHESIS_INVALID_REASONS,
  SYNTHESIS_INVALID_LABEL,
  SYNTHESIS_UNAVAILABLE_LABEL,
  SYNTHESIS_TENSION_KINDS,
  SYNTHESIS_ERROR_CODES,
  SYNTHESIS_ARCHIVE_MAX,
  SceneSynthesisError,
  SynthesisEvidenceRefSchema,
  SynthesisJudgmentSchema,
  SynthesisLimitationSchema,
  SynthesisViewSchema,
  SynthesisSnapshotArchiveEntrySchema,
  SynthesisAdoptedRefSchema,
  SceneSynthesisSchema,
  SceneSynthesisStoreFileEnvelopeSchema,
  SceneSynthesisCreateInputSchema,
  SynthesisTensionSchema,
  SynthesisRunBindingSchema,
  buildSceneSynthesis,
  applySynthesisRefresh,
  applySynthesisRunBinding,
  boundRunId,
  applyBindingToViews,
  effectiveViews,
  applySynthesisAdoption,
  resolveSynthesisViewState,
  detectSynthesisTensions,
  resolveAdoptedRefs,
  excerptOf,
  type SynthesisRefState,
  type SynthesisJudgmentSource,
  type SynthesisViewUnavailableReason,
  type SynthesisInvalidReason,
  type SynthesisErrorCode,
  type SynthesisEvidenceRef,
  type SynthesisJudgment,
  type SynthesisLimitation,
  type SynthesisView,
  type SynthesisSnapshotArchiveEntry,
  type SynthesisAdoptedRef,
  type SceneSynthesis,
  type SceneSynthesisStoreFileEnvelope,
  type SceneSynthesisCreateInput,
  type SynthesisTension,
  type SynthesisRunBinding,
} from '../packages/kernel/src/schema/scene-synthesis';
