/**
 * Schema 桶文件 — 内核所有数据结构定义。
 */
export * from './common';
export * from './objects';
export * from './events';
export * from './governance';
export * from './domain-commands';
export * from './domain-conversation';
export * from './domains';
// M3·D3a-0：事件三层模型骨架（零行为变更，D3a-1 起接线存储）
export * from './event-layers';
export * from './event-payload-schemas';
export * from './event-registry';
export * from './proposal-record';
export * from './import-triple';
// D3a-3-0：ledger_mode 五态只读识别（纯函数，不迁移不激活）
export * from './ledger-mode';
// D3a-3-1：语义投影之后的身份物化、六类 blocking quarantine、三计数与激活边界纯函数
export * from './name-uuid';
export * from './event-activation';
// D3a-3-3B：B 类既有三层影子的离线校验、原样晋升准备与缺失项补建（只准备、不激活）
export * from './shadow-promotion';
// D3a-3-4：唯一激活提交器的纯函数/Schema（Receipt 封套、payload 归一、三证校验、世代接续；不落盘）
export * from './activation-commit';
// D3a-4-0：redaction 原语纯函数层（闭包规划、墓碑替换、body_redacted 审计事件草稿；不落盘）
export * from './event-redaction';

export * from './erasure-hmac';
export * from './erasure-receipt';
export * from './erasure-journal';
export * from './erasure-closure';
// D3b-6-0：hard_delete 能力报告纯函数层（逐组适配器证据 + 外部残留静态声明）
export * from './erasure-hard-delete-capability';
export * from './erasure-capability';
export * from './quarantine-settlement';
