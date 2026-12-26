/**
 * import-size-guard — 文档导入大小预检（M2A 自用小步，DECISION-LOG/0011 §六）
 *
 * 背景：当前所有数据持久化在 localStorage（BrowserStorageAdapter），Chromium 单源
 * 默认配额约 5 MiB、且为【全应用共享】（对象 + 事件账本 + 视图缓存）。超过后
 * localStorage.setItem 会抛 QuotaExceededError，旧版界面只笼统报"导入失败"。
 *
 * 本模块在【解析前（按原始文件字节，避免解码超大文件）】与
 * 【解析后（按提取文本长度 + 当前已用量，精确估算）】两阶段给出 ok / warn / block，
 * 把失败前置为可读、可操作的提示，而不是等存储层抛异常。
 *
 * 边界：这些阈值只服务于"localStorage 过渡期"，M3 文件双轨落地（0011 增量 B）后
 * 由文件层容量取代，本模块届时删除或降级为兜底。纯函数、不依赖 React，便于单测。
 */

/** Chromium localStorage 单源默认预算（约 5 MiB，全应用共享） */
export const STORAGE_BUDGET_BYTES = 5 * 1024 * 1024;
/** 为非文档数据（事件账本/视图缓存/模型与界面偏好）预留的空间，文档合计不宜越过 */
export const STORAGE_RESERVE_BYTES = 1 * 1024 * 1024;
/** 单条文档记录除正文外的固定开销上界（结构/账本事件/元数据，估算用，宁可保守） */
export const DOC_RECORD_OVERHEAD_BYTES = 8 * 1024;

/** 解析前：原始文件字节硬上限——超过则不解码直接拦截（localStorage 绝无可能容纳，且避免内存峰值） */
export const FILE_BLOCK_BYTES = 10 * 1024 * 1024;
/** 解析前：原始文件字节软提醒线（PDF/docx 二进制可能很大但文字不多，故只提醒、可继续） */
export const FILE_WARN_BYTES = 2 * 1024 * 1024;

export type SizeLevel = 'ok' | 'warn' | 'block';

export interface SizeVerdict {
  level: SizeLevel;
  /** 面向用户的说明（ok 时可省略） */
  message?: string;
  /** 估算的该文档入库字节数（解析后阶段填充） */
  estimatedBytes?: number;
}

/** 人类可读字节数（KB/MB，一位小数） */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 估算一段文本存入 localStorage 的字节占用。
 * localStorage 以 UTF-16 DOMString 存储，保守按每代码单元 2 字节计；
 * 中文基本落在 BMP（1 代码单元=2 字节），emoji/代理对会略多，这里取保守下界再由调用方加固定开销。
 */
export function estimateStoredBytes(textLength: number): number {
  return textLength * 2 + DOC_RECORD_OVERHEAD_BYTES;
}

/** 统计当前本应用（gp: 前缀）已占用的 localStorage 字节数；无 localStorage 时返回 0 */
export function currentStorageUsageBytes(): number {
  try {
    let total = 0;
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith('gp:')) continue;
      const val = localStorage.getItem(key) ?? '';
      total += (key.length + val.length) * 2;
    }
    return total;
  } catch {
    return 0;
  }
}

/**
 * 阶段一：解析前按原始文件字节预检（不解码）。
 * - block：达到 FILE_BLOCK_BYTES，直接不解析；
 * - warn ：达到 FILE_WARN_BYTES，提示但允许继续（二进制大小不等于文本量）；
 * - ok   ：其余。
 */
export function preParseFileCheck(fileSize: number, fileName = '该文件'): SizeVerdict {
  if (!Number.isFinite(fileSize) || fileSize < 0) return { level: 'ok' };
  if (fileSize >= FILE_BLOCK_BYTES) {
    return {
      level: 'block',
      message: `${fileName} 有 ${formatBytes(fileSize)}，超过单文件 ${formatBytes(FILE_BLOCK_BYTES)} 的上限——当前版本数据保存在浏览器本地存储（约 ${formatBytes(STORAGE_BUDGET_BYTES)} 全应用共享），无法容纳。请拆分文档、只复制需要的文字用"粘贴文本"导入，或改用更小的文件。`,
    };
  }
  if (fileSize >= FILE_WARN_BYTES) {
    return {
      level: 'warn',
      message: `${fileName} 有 ${formatBytes(fileSize)}，体积偏大；当前本地存储总预算约 ${formatBytes(STORAGE_BUDGET_BYTES)}，若提取出的文字过多可能无法保存，建议必要时只保留关键部分。`,
    };
  }
  return { level: 'ok' };
}

/**
 * 阶段二：解析后按提取文本长度 + 当前已用量精确预检。
 * @param textLength 提取出的纯文本长度（字符数）
 * @param currentUsage 当前已用字节（默认现取；单测可注入）
 *
 * - block：当前已用 + 本文档估算 ≥ 总预算（再写必抛 QuotaExceededError）；
 * - warn ：越过"预算−预留"线（会挤压账本/缓存），可保存但提醒；
 * - ok   ：其余。
 */
export function postParseCheck(textLength: number, currentUsage: number = currentStorageUsageBytes()): SizeVerdict {
  const estimated = estimateStoredBytes(Math.max(0, textLength));
  const projected = currentUsage + estimated;
  const softCeiling = STORAGE_BUDGET_BYTES - STORAGE_RESERVE_BYTES;

  if (projected >= STORAGE_BUDGET_BYTES) {
    return {
      level: 'block',
      estimatedBytes: estimated,
      message: `提取文本约 ${formatBytes(estimated)}（${textLength} 字），加上现有数据 ${formatBytes(currentUsage)} 将超过本地存储上限 ${formatBytes(STORAGE_BUDGET_BYTES)}，无法保存。请只导入需要的章节、用"粘贴文本"分批录入，或先在资料库删除不再需要的文档后再试。`,
    };
  }
  if (projected >= softCeiling) {
    return {
      level: 'warn',
      estimatedBytes: estimated,
      message: `导入后预计占用 ${formatBytes(projected)}，已接近本地存储上限 ${formatBytes(STORAGE_BUDGET_BYTES)}（为运行数据预留 ${formatBytes(STORAGE_RESERVE_BYTES)}）。本次可以保存，但建议尽快清理或只保留关键资料；后续版本的文件存储将解除该限制。`,
    };
  }
  return { level: 'ok', estimatedBytes: estimated };
}
