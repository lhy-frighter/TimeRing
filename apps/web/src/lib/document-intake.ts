/**
 * document-intake — 统一的「一个文件进得来」入口（S3）
 *
 * 现状裂缝：同一个 `.docx` 课表，走「导入资料」能解析（renderer 有 mammoth/pdfjs/xlsx），
 * 走「课程大纲」直接被主进程的 filters 挡掉（那边只认 md/markdown/txt/text）。
 *
 * 这里把「选文件 → 大小预检 → 解码 → 长度预检」抽成**一个**纯函数，两个出口共用：
 * - 出口 A：`DocumentImport` → `kernel.importDocument(...)` 存成资料
 * - 出口 B：`SyllabusCandidates` → 把 `{fileName, format, text}` 交给主进程的
 *   `gp:data:syllabus-preview-from-text`，走同一套候选提取
 *
 * 边界：
 * - 解析只在 renderer 做。主进程不引 mammoth / pdfjs / xlsx —— 打包体积与攻击面都不值得。
 * - 本模块不碰 kernel、不碰 IPC、不碰 React，只做「字节 → 文本 + 判定」，便于单测。
 * - 失败一律返回结构化结果，不抛异常：两个出口的 UI 处理完全不同，异常会逼它们写重复的 try/catch。
 */
import {
  extractFileText,
  DocumentParseError,
  ACCEPTED_EXTENSIONS,
  ACCEPT_ATTR,
  ACCEPT_HINT,
} from '../services/document-parse';
import { preParseFileCheck, postParseCheck, type SizeVerdict } from '../services/import-size-guard';

/** 与主进程 `IMPORT_MAX_BYTES` 保持一致：跨进程传文本时的硬上限。 */
/**
 * 隐藏 file input 的共用样式（S3/S4 三处共用）。
 *
 * 不要用 display:none：Chromium 会把这类 input 从布局里摘掉，Playwright 的
 * setInputFiles / isVisible 会直接超时，自动化验收无法真实喂文件。
 * 这里保留 1×1 的可布局盒子（opacity 0 + pointerEvents none）——用户看不见、点不到，
 * 但仍是可操作元素：按钮的 click() 与测试的文件注入都能走通。
 */
export const FILE_INPUT_STYLE = {
  position: 'absolute' as const,
  width: 1,
  height: 1,
  opacity: 0,
  overflow: 'hidden' as const,
  pointerEvents: 'none' as const,
};
export const INTAKE_MAX_TEXT_BYTES = 32 * 1024 * 1024;

export type IntakeFailureReason =
  | 'unsupported-extension'
  | 'too-large'
  | 'empty'
  | 'corrupt'
  | 'unsupported'
  | 'too-long';

export interface IntakeSuccess {
  ok: true;
  /** 解码后的纯文本（尽量带 Markdown 结构） */
  text: string;
  /** 归一化格式（无点号小写） */
  format: string;
  /** 原始文件名（只做展示；主进程还会再 basename 净化一次） */
  fileName: string;
  /** 原始字节数；粘贴来源为文本字符数 */
  bytes: number;
  /** 解析器给的提取摘要，如「PDF 共 3 页」 */
  note?: string;
  /** 容量软提醒（不阻止继续） */
  warning?: string;
}

export interface IntakeFailure {
  ok: false;
  reason: IntakeFailureReason;
  /** 面向用户的一句话（已包含文件名，可直接显示） */
  message: string;
}

export type IntakeResult = IntakeSuccess | IntakeFailure;

function extOf(fileName: string): string {
  const i = fileName.lastIndexOf('.');
  return i >= 0 ? fileName.slice(i + 1).toLowerCase() : '';
}

/** 文本按 UTF-8 编码后的字节数。跨进程传文本时用它对照主进程上限。 */
export function utf8Bytes(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  // 极端兜底：无 TextEncoder 时按 UTF-16 代码单元保守估算（只会更严，不会放过超限）
  return text.length * 3;
}

/**
 * 文件 → 文本。两个导入出口的唯一入口。
 *
 * @param file 用户选中的文件
 * @param opts.checkCapacity 是否做「解析后容量预检」（默认 true）。
 *   走大纲出口时文本不落 kernel、只做候选提取，占的是主进程文件而不是 localStorage，
 *   所以那个出口应传 false，否则会拿 5MB 的 localStorage 预算去拦一份正常的大纲。
 */
export async function intakeFile(
  file: File,
  opts: { checkCapacity?: boolean } = {},
): Promise<IntakeResult> {
  const { checkCapacity = true } = opts;
  const ext = '.' + extOf(file.name);

  if (!ACCEPTED_EXTENSIONS.includes(ext)) {
    return {
      ok: false,
      reason: 'unsupported-extension',
      message: `不支持的文件格式：${file.name}。${ACCEPT_HINT}`,
    };
  }

  // 阶段一：解析前按原始字节预检（block 直接跳过，不解码超大文件；warn 记录、放行）
  const pre: SizeVerdict = preParseFileCheck(file.size, file.name);
  if (pre.level === 'block') {
    return { ok: false, reason: 'too-large', message: pre.message ?? '文件过大，无法导入。' };
  }
  let warning = pre.level === 'warn' ? pre.message : undefined;

  let extracted;
  try {
    extracted = await extractFileText(file);
  } catch (err) {
    if (err instanceof DocumentParseError) {
      return { ok: false, reason: err.kind, message: `《${file.name}》未能导入：${err.message}` };
    }
    return {
      ok: false,
      reason: 'corrupt',
      message: `《${file.name}》读取失败：${err instanceof Error ? err.message : '未知错误'}`,
    };
  }

  const text = extracted.text;
  if (!text.trim()) {
    return {
      ok: false,
      reason: 'empty',
      message: `《${file.name}》里没有可提取的文字。`,
    };
  }

  // 跨进程传输上限：与主进程 IMPORT_MAX_BYTES 同口径
  if (utf8Bytes(text) > INTAKE_MAX_TEXT_BYTES) {
    return {
      ok: false,
      reason: 'too-long',
      message: `《${file.name}》解析出的文字超过 32 MB 上限，请拆分后重试。`,
    };
  }

  if (checkCapacity) {
    // 阶段二：按文本长度 + 当前已用量精确预检（block 不写库，避免 QuotaExceededError）
    const post = postParseCheck(text.length);
    if (post.level === 'block') {
      return {
        ok: false,
        reason: 'too-large',
        message: `《${file.name}》${post.message ?? '内容过大，无法保存。'}`,
      };
    }
    if (post.level === 'warn') warning = post.message;
  }

  return {
    ok: true,
    text,
    format: extracted.format,
    fileName: file.name,
    bytes: file.size,
    note: extracted.note,
    warning,
  };
}

/**
 * 粘贴文本 → 同构结果。粘贴没有原始字节，跳过解析前预检。
 * 粘贴来源的 bytes 记为字符数（没有真实字节可比）。
 */
export function intakeText(
  rawText: string,
  opts: { fileName?: string; format?: string; checkCapacity?: boolean } = {},
): IntakeResult {
  const { fileName = '粘贴的文本', format = 'txt', checkCapacity = true } = opts;
  const text = rawText.trim();
  if (!text) {
    return { ok: false, reason: 'empty', message: '粘贴的内容是空的。' };
  }
  if (utf8Bytes(text) > INTAKE_MAX_TEXT_BYTES) {
    return { ok: false, reason: 'too-long', message: '粘贴的内容超过 32 MB 上限，请分段处理。' };
  }

  let warning: string | undefined;
  if (checkCapacity) {
    const post = postParseCheck(text.length);
    if (post.level === 'block') {
      return { ok: false, reason: 'too-large', message: post.message ?? '内容过大，无法保存。' };
    }
    if (post.level === 'warn') warning = post.message;
  }

  return { ok: true, text, format, fileName, bytes: text.length, warning };
}

/** 给两个出口共用的「选文件」属性，避免两边各写一份 accept。 */
export const INTAKE_ACCEPT_ATTR = ACCEPT_ATTR;
export const INTAKE_ACCEPT_HINT = ACCEPT_HINT;
export const INTAKE_EXTENSIONS = ACCEPTED_EXTENSIONS;

/** 大纲出口只认这几种「纯文本语义」的格式名，用于给主进程一个合法 format。 */
const SYLLABUS_FORMAT_ALIASES: Record<string, string> = {
  md: 'md',
  markdown: 'markdown',
  txt: 'txt',
  text: 'text',
};

/**
 * 把任意解析出的 format 收敛到主进程白名单里的一个值。
 * docx/pdf/xlsx 解析出来的都是「纯文本」，对大纲提取而言语义等同 txt ——
 * 主进程只需要知道「这是文本、怎么切行」，不需要知道原始容器格式。
 */
export function toSyllabusFormat(format: string): string {
  const f = format.toLowerCase();
  return SYLLABUS_FORMAT_ALIASES[f] ?? 'txt';
}
