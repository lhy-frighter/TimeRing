'use strict';
/**
 * 领域命令白名单（M3·D1；9A-2a 抽成纯模块以便运行时单测，不再只靠静态字符串断言）。
 *
 * 关键边界：renderer 只能经 gp:data:command 发送 RENDERER_DOMAIN_COMMANDS 中的命令；
 * INTERNAL_ONLY_DOMAIN_COMMANDS 只能由主进程内部（模型链路/擦除协调器）调用 bundle builder，
 * renderer 直发一律 ERR_UNKNOWN_COMMAND，且不推进 generation、不产生对象/事件。
 */

/** renderer（preload 白名单）可发送的领域命令 */
const RENDERER_DOMAIN_COMMANDS = new Set([
  'RecordGovernanceDecision',
  'CreateAction',
  'CompleteAction',
  'CompleteActionWithReflection',
  'AddReflectionToCompletedAction',
  'ReviseReflection',
  'CreateCommitment',
  'UpdateCommitment',
  'WithdrawCommitment',
  'LinkActionToCommitment',
  'UnlinkActionFromCommitment',
  'ReassignActionCommitment',
  // M3·D1·9A 对话线程与消息（renderer 可用）。
  'CreateConversationThread',
  'AppendUserMessage',
  'ArchiveConversationThread',
  'RenameConversationThread',
  // M3·D1·9B 情境输入（renderer 侧）：用户创建/修改/激活/归档，以及"用户确认 AI 情境候选"。
  'CreateUserContextInput',
  'CreateContextFromMessage',
  'UpdateUserContextInput',
  'ActivateContextInput',
  'ArchiveContextInput',
  'ConfirmContextCandidate',
  // M4 纠偏片「能回看的枝条」：用户立问题 / 把验证结论记回问题（answer_ref_ids 既有出处字段）。
  'CreateQuestion',
  'LinkQuestionAnswer',
  // P4/P10「一个问题，两次验证」：判断记回原问题（insight 版本链）+ 按记录顺序回看枝条。
  'RecordQuestionJudgment',
  'GetQuestionBranch',
  // P4/P10 收口：打开枝条上某一条的实际记录（只读，正文按需读取）。
  'GetQuestionBranchEntry',
  // M3·D1 擦除：renderer 只能"登记删除请求"（RequestErasure，D1 恒 blocked）；
  // 真正的 EraseContent 执行与成功擦除回执签发是 D3b 主进程内部能力，绝不进此白名单。
  'RequestErasure',
  // M4 步 3：本周闭环（锚点推进 / AI 计划草案落盘 / 方向假设与个人模型候选 / 裁决 / 确认晋升）。
  'StartWeeklyAction',
  'SaveWeeklyPlan',
  'ProposeWeeklyDirection',
  'ProposeWeeklyModel',
  'DecideWeeklyProposal',
  'ConfirmWeeklyProposal',
  // 只读：本周闭环快照（候选 + 闭环事实），供紧凑区块冷重启读回；不含未授权来源内容。
  'GetWeeklySnapshot',
  // M4 步 4A：知识枝条（K1 候选提议与逐条裁决 / K2 集合 / K3 确认知识 / K4 实践证据）。
  'ProposeKnowledgeUnit',
  'ConfirmKnowledgeUnit',
  'RejectKnowledgeUnit',
  'CreateKnowledgeCollection',
  'AddKnowledgeUnitToCollection',
  'RemoveKnowledgeUnitFromCollection',
  'RecordKnowledgePractice',
  // M4 Step 4B：反证登记（关系候选确认后的真实落点之一）。
  'AddKnowledgeCounterEvidence',
  // 只读：知识工作台快照（候选 + 知识/集合/实践 + 行动复盘出处），供工作台冷重启读回。
  'GetKnowledgeWorkbenchSnapshot',
  // M4 Step 4B：知识关系 / 机会 / 情境草案（只读；唯一权威实现是 kernel 三个纯函数）。
  'GetKnowledgeInsights',
  // M4 Step 4C：Context Package 交接边界（只读预览；唯一权威实现是 kernel compileContextPackagePreview；
  // 停在交接点：零写入、零模型调用、零 context_input，M5 AgentRuntime 才负责真正执行）。
  'GetKnowledgeContextPackagePreview',
  // M5B：互动学习室（OpenMAIC 真实引擎 PoC）。票据/会话/Worker 句柄都是主进程私有；
  // renderer 只能经这些白名单命令触达场景编排，且票据从不下发。
  // ScenePreview：启动前投影预算预览（只读，不建会话/不签票据/不启 Worker）。
  'ScenePreview',
  'SceneDescribe',
  'SceneStart',
  'SceneStatus',
  'SceneDecide',
  'SceneCancel',
  'SceneExit',
  // M5D：跨场景交接（世界舱选中信号 → 一次性交接票据；renderer 只拿不透明 ticket_id）。
  'SceneHandoffRequest',
  // M5D：场景内行动草稿编辑（主进程私有内存态，零业务写入）与草稿确认晋升
  // （主进程单写队列原子事务：citation document + 真实 Action；出处字段由主进程冻结草稿读取，
  // renderer 不可自行提交 URL/provider/signal_id）。
  'SceneDraftUpdate',
  'ConfirmSceneActionDraft',
  // M6A A2：受控思辨（实验）——Trusted AgentRun Broker。renderer 只提交「选择意图 + 预览 CAS 三元组」；
  // 票据/工具白名单/模型路由/Worker 句柄全部留在主进程，候选只回 pending 视图（零晋升入口）。
  'AgentRunStart',
  'AgentRunStatus',
  'AgentRunCancel',
  // 场景工作台 W1：从一句需求到一条行动（只读推荐/装配 + 运行确认单签发；真正的模型
  // 调用仍走 AgentRunStart，确认单由主进程签发并单次消费）。
  'ScenarioRecommend',
  'ScenarioAssemble',
  'ScenarioConfirmRun',
  // W4：临时工作台会话（短暂实例：创建→装配→完成→归档/放弃→下次找回）。
  // 会话存独立文件 growth-data/workbench-sessions.json（契约
  // docs/WORKBENCH-SESSION-CONTRACT.md v2），主进程单一写者队列内原子读写；
  // List/Get 只读。会话不进 kernel 正式对象账本、不进 portable 导出。
  'WorkbenchSessionCreate',
  'WorkbenchSessionUpdate',
  'WorkbenchSessionAttachAction',
  'WorkbenchSessionArchive',
  'WorkbenchSessionAbandon',
  'WorkbenchSessionList',
  'WorkbenchSessionGet',
  // P2-2：长期场景实例（长期对象：创建/编辑/进入/暂停/重开/关闭 + 运行观察）。
  // 实例与运行摘要存独立文件 growth-data/scene-instances.json（契约
  // docs/SCENE-INSTANCE-CONTRACT.md v1），主进程单一写者队列内原子读写；
  // List/Get/ListRuns 只读。实例不进 kernel 正式对象账本、不进 portable 导出。
  // 进入（Enter）在 main 侧先做运行前复核（能力版本 vs 注册中心、资料授权 vs 来源活体），
  // 复核不通过即拒绝进入并给出实际原因——这是 P11/P12 的接缝。
  'SceneInstanceCreate',
  'SceneInstanceUpdate',
  'SceneInstanceEnter',
  'SceneInstancePause',
  'SceneInstanceResume',
  'SceneInstanceClose',
  'SceneInstanceList',
  'SceneInstanceGet',
  // SceneCapabilityCatalog：只读能力目录（与运行前复核同一份装配，界面看到的版本=核验的版本）。
  'SceneCapabilityCatalog',
  'SceneRunSummaryList',
  // SceneRunSummaryGet：单条运行摘要 + 脱敏回执视图（重启后仍可打开详情；
  // Broker 内存记录已消失时按落盘摘要如实回答，不假装可查）。
  'SceneRunSummaryGet',
  // ScenePreviewDiscard：界面「退出（不启动）」时由主进程按窗口 + 受信会话核验归属后
  // 作废该预览依据（退出后原依据不能再授权启动）。
  'ScenePreviewDiscard',
  // ── P8：跨场景多视角汇总（2–4 个场景的最近一次已完成运行并列成视角卡）──
  // 汇总存独立文件 growth-data/scene-synthesis.json，主进程单一写者队列内原子读写。
  // 不新起场景运行（只读既有运行摘要与 Broker 里那次运行的候选）；视角卡只存引用、
  // 标题与摘要截断，不存正文；活体状态读取时重算，所以擦除后如实变 invalid。
  // 采纳是整批覆盖，只记「用户选了这条」，不复制正文、不写问题枝条。
  'SceneSynthesisList',
  'SceneSynthesisGet',
  'SceneSynthesisCreate',
  'SceneSynthesisRefresh',
  'SceneSynthesisBindRuns',
  'SceneSynthesisAdopt',
  'SceneSynthesisDelete',
  // ── P11：外部能力接入（GitHub 声明式 Skill 的取回/评测/批准/安装/版本治理）──
  // 权威全在主进程：取回走端点白名单 + 固定提交 + 字节摘要对账；评测复用 M6C 宿主权威
  // （候选在受限子进程里跑，评分器与 fixture 身份由宿主冻结）；安装由主进程单写者
  // 事务写入 growth-data/external-skills.json 与制品目录。renderer 只能发起意图与
  // 出示一次性批准令牌，不能自带字节、不能自带评测结论、不能自带裁决。
  'ExternalSkillFetch',
  // v4 自助装配：用户指定仓库 / 提交 / 制品路径，摘要由宿主实算（renderer 不能自带摘要）。
  'ExternalSkillFetchSelf',
  'ExternalSkillEvaluate',
  'ExternalSkillApprove',
  'ExternalSkillInstall',
  'ExternalSkillRollback',
  'ExternalSkillDisable',
  'ExternalSkillEnable',
  'ExternalSkillUninstall',
  'ExternalSkillList',
  'ExternalSkillGet',
  'ExternalSkillRecover',
  // P5：能力证据集（用户自己的判断；独立文件 capability-evidence.json，主进程单写者）
  'CapabilityEvidenceList',
  'CapabilityEvidenceGet',
  'CapabilityEvidenceCreate',
  'CapabilityEvidenceSave',
  'CapabilityEvidenceAddItem',
  'CapabilityEvidenceEditItem',
  'CapabilityEvidenceRemoveItem',
  'CapabilityEvidenceSetSelection',
  'CapabilityEvidenceDelete',
  // P5 收口：导出前的内容预览（零 IO、零对话框），与写入共用同一份内容身份摘要
  'PreviewCapabilityEvidenceMarkdown',
  'ExportCapabilityEvidenceMarkdown',
]);

/**
 * 仅主进程内部可调用的领域命令（绝不进 renderer 白名单）：
 * - RecordAssistantResponse：AI 完整回复只能由主进程模型链路在模型结束后内部提交，
 *   renderer 无权伪造 role=assistant / provider / model / 完成状态（9A-2a P0-2）。
 * - OpenConversationTurn / AdvanceConversationTurn：轮次执行态由主进程生命周期管理。
 * - 9A-2b-1 原子 Turn 编排（Start/MarkRunning/Complete/Fail/Abort/Interrupt）：开轮、结束与
 *   异常收口全部由主进程 run-turn 链路内部提交，renderer 只能发起"运行一轮"请求，不能分步伪造。
 */
const INTERNAL_ONLY_DOMAIN_COMMANDS = new Set([
  'RecordAssistantResponse',
  'OpenConversationTurn',
  'AdvanceConversationTurn',
  'StartConversationTurn',
  'MarkTurnRunning',
  'CompleteConversationTurn',
  'FailConversationTurn',
  'AbortConversationTurn',
  'InterruptConversationTurn',
  // 9B：AI 情境候选只能由主进程内部 AI 链路产出（强制 proposed/非 current）；
  // renderer 只能在候选出现后调用 ConfirmContextCandidate 确认，不能自行伪造 AI 来源。
  'EmitContextCandidate',
]);

/** renderer 是否被允许发送该领域命令 */
function isRendererDomainCommand(name) {
  return RENDERER_DOMAIN_COMMANDS.has(name);
}

/** 是否为主进程内部专用命令（用于审计/拒绝信息，不用于放行） */
function isInternalOnlyDomainCommand(name) {
  return INTERNAL_ONLY_DOMAIN_COMMANDS.has(name);
}

module.exports = {
  RENDERER_DOMAIN_COMMANDS,
  INTERNAL_ONLY_DOMAIN_COMMANDS,
  isRendererDomainCommand,
  isInternalOnlyDomainCommand,
};
