export * from './state-machine';
export * from './confirmation-gate';
export * from './view-generator';
export * from './rule-engine';
export * from './context-assembler';
export * from './gap-taxonomy';
export * from './reminder-state';
// boundary-closeout：治理当前态投影同时进入包导出（vendor bundle 入口早已显式导出），
// 供 web/主进程共享无正文的治理当前态类型与纯函数。
export * from './governance-projection';
// M4 Step 4B：知识关系候选 / 机会视图 / 最小情境编译（纯函数、只读、零写入）。
export * from './knowledge-relations';
export * from './knowledge-opportunities';
export * from './knowledge-context-compiler';
// M4 Step 4C：Context Package 交接边界（版本化 Schema + 有界预览编译，零模型调用）。
export * from './context-package-compiler';
// M5A：能力注册中心（CAPABILITY-CONTRACT 字段固化 + fail-closed 调用闸门 + 审计环）。
export * from './capability-registry';
// M5B：场景协议四件套（Manifest/Session/Ticket/Receipt）+ 学习室 Manifest + OpenMAIC 固定事实卡。
export * from './scene-protocol';
// M6B-1：Builder 供应商无关契约（隔离/受限工具/计划/patch/测试/diff/回执，无 apply 权限）。
export * from './builder-contract';
// P13：个人认识（model）版本链视图（成长页展示当前认识/范围/证据/历史，纯函数零 IO）。
export * from './model-history';
