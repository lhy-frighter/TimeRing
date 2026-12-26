/**
 * @growth-partner/kernel
 *
 * 个人成长内核 — 独立纯 TypeScript 包，零框架依赖。
 *
 * 五个公开接口：
 *   1. readContext   读取情境
 *   2. recordEvent   记录事件（用户直接写入）
 *   3. proposeChange 提出变更（AI 提案，过确认门）
 *   4. confirmChange 确认/拒绝提案
 *   5. generateView  生成视图（可重算）
 *
 * 铁律：
 *   - AI 只提交提案，不直接改写内核
 *   - 事件账本 append-only，撤销本身也是事件
 *   - Level 0（无模型）下内核可运行
 *   - 业务代码不绑定具体模型
 */

export { Kernel } from './kernel';
export type { KernelOptions, ConfirmResult, ExportData } from './kernel';

// Schema 导出
export * from './schema';

// 存储导出
// D4-6：JSON Canvas 交换（导出与导入共用的纯函数层）
export * from './export/canvas-format';
export * from './storage';

// 服务导出（状态机、确认门、视图生成、规则引擎）
export * from './services';

// 文档解析（Phase 6）
export { parseDocumentStructure, simpleHash } from './services/document-parser';

// 版本
export const KERNEL_VERSION = '0.2.0';
