/**
 * M3·D4 Markdown 格式契约 —— 导出与导入的**唯一权威**。
 *
 * 为什么必须有这个模块（D4-4/5 hardening 复核裁定）：
 * 此前导出（markdown-export.ts）与导入（markdown-import.ts）各自维护一份
 * 字段映射、格式常量与转义规则，已经实际产生了两类漂移：
 *  ① 导入器把 `message/context_input` 的正文视为"不进 Markdown"，而
 *     portable 包里对象记录的 content 是**实际存在且必须可往返**的数据；
 *  ② 导出侧的占位转义（EMPTY_LITERAL_ESCAPE）与导入侧的还原不对称，
 *     恰好等于转义形式的正文会被错误改写。
 *
 * 因此本模块承载：
 *  - 格式常量与版本兼容区间；
 *  - 路径白名单（导出写入与导入校验共用同一条规则）；
 *  - 字段权威映射（正文字段、title 归属、YAML 键白名单、引用字段识别）；
 *  - **可逆**的字符串编解码（单遍转义，编码/解码严格互逆，附对称性测试）；
 *  - body_state / title_state 的三态语义（present/empty/absent）。
 *
 * 两侧都只允许从本模块引用这些规则；任何一侧出现同构副本都视为缺陷。
 */

/* ────────────────────────── 格式常量 ────────────────────────── */

export const MARKDOWN_FORMAT = 'gp-markdown-export';
export const MARKDOWN_GOVERNANCE_FORMAT = 'gp-markdown-governance';
/** 本契约版本；任何不兼容变更必须递增，并同步 docs/M4-D4-MARKDOWN-FORMAT.md */
export const MARKDOWN_FORMAT_VERSION = 1;

/** manifest 里允许出现的内核数据模型版本区间（超出即拒绝，不猜测降级） */
export const SUPPORTED_SCHEMA_VERSION_MIN = 1;
export const SUPPORTED_SCHEMA_VERSION_MAX = 4;
/** manifest 里允许出现的导出包格式版本区间（M4 步 4A 起支持 v2 知识命名空间） */
export const SUPPORTED_EXPORT_FORMAT_VERSION_MIN = 1;
export const SUPPORTED_EXPORT_FORMAT_VERSION_MAX = 2;

/* ────────────────────────── 路径白名单 ────────────────────────── */

/** 严格 UUID 形状（小写十六进制 + 连字符，36 字符） */
/** YAML/JSON 叶子值类型（导出与导入共用的契约类型） */
export type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const OBJECT_PATH_RE =
  /^objects\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.md$/;

/** 导出目录里允许存在的全部路径形状（导出写入与导入校验共用） */
export function isSafeExportPath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0) return false;
  if (p.includes('..') || p.includes('\\') || p.startsWith('/')) return false;
  if (p === 'index.md' || p === 'manifest.json' || p === 'governance.json') return true;
  return OBJECT_PATH_RE.test(p);
}

/** manifest.files 必须包含的文件（manifest 自身不列入自身清单） */
export const REQUIRED_MANIFEST_ENTRIES: ReadonlySet<string> = new Set([
  'index.md',
  'governance.json',
]);

/* ────────────────────────── 字段权威映射 ────────────────────────── */

/**
 * 每个对象类型的**唯一**正文字段名（逐类型对照 Schema 核实，2026-11-01）。
 *
 * 依据各类型 Schema（packages/kernel/src/schema/objects.ts）：
 *  - commitment 的正文是 `content`（它**没有** title 字段——旧映射写成
 *    description 会丢正文，且它并不在 title 类型集合里）；
 *  - value 的正文是 `description`（它的标题字段是 `name`，不是 title）；
 *  - model 的正文是 `content`（它的标识字段是 `dimension`，不是 title）；
 *  - message / context_input 的 content 是"正文唯一权威副本"，**必须**写入
 *    Markdown（portable 省略的是事件内容体，不是包内业务对象的 content）；
 *  - conversation_thread / conversation_turn / erasure_request / migration_ledger
 *    没有正文字段（空串表示无）。
 */
export const BODY_FIELD_BY_TYPE: Readonly<Record<string, string>> = Object.freeze({
  note: 'content',
  question: 'content',
  document: 'content',
  event: 'description',
  action: 'description',
  commitment: 'content',
  goal: 'description',
  reflection: 'content',
  insight: 'content',
  value: 'description',
  model: 'content',
  derived_artifact: 'content',
  conversation_thread: '',
  message: 'content',
  context_input: 'content',
  conversation_turn: '',
  erasure_request: '',
  migration_ledger: '',
  // M4 步 4A：知识枝条三类（用户资产，必须可导出/往返）
  knowledge_unit: 'content',
  knowledge_collection: 'description',
  knowledge_practice: 'practice_result',
});

/** 拥有 `title` 字段的对象类型（逐类型对照 Schema 核实，恰好 5 类） */
export const TITLE_TYPES: ReadonlySet<string> = new Set([
  'document', 'event', 'action', 'goal', 'conversation_thread',
  // M4 Step 4B：knowledge_collection.title 是必填字段（min 1）。
  // 不登记在这里会导致 Markdown 导出不写 title_state/title_raw ⇒ 往返丢失 title
  // ⇒ 自家 v2 包在导入预览被 Schema 判 `title Required`（整包拒绝）。
  'knowledge_collection',
]);

/** 正文三种状态（body_state）：原值非空 / 原值为空串 / 字段不存在或为 null */
export type BodyState = 'present' | 'empty' | 'absent';
/** title 三种状态（title_state） */
export type TitleState = 'present' | 'empty' | 'absent';

/**
 * 正文占位符。**消歧完全由 body_state 承担**：
 *  - body_state=present 时正文区是字面原文，允许恰好等于占位符文本；
 *  - body_state=empty/absent 时正文区必须精确等于对应占位符。
 * 因此不需要（也不允许）再引入"占位符字面量的转义形式"——那层转义在
 * D4-4 首版是不对称的：正文恰好等于转义形式时会被导入器错误改写。
 */
export const EMPTY_BODY_PLACEHOLDER = '<!-- gp:empty -->';
export const ABSENT_BODY_PLACEHOLDER = '<!-- gp:absent -->';

/** 固定九键（所有对象共有的基础字段；缺失导出为 null，导入还原为 null） */
export const BASE_YAML_KEYS: readonly string[] = Object.freeze([
  'id', 'type', 'status', 'created_at', 'updated_at', 'source', 'tags', 'confidence', 'body_state',
]);

/** 对象 YAML 允许出现的全部顶层键（超出即拒绝，防止静默丢字段） */
export const ALLOWED_YAML_KEYS: ReadonlySet<string> = new Set([
  ...BASE_YAML_KEYS,
  'title_state', 'title_raw', 'refs', 'meta',
]);

/** 引用类字段统一收进 YAML `refs:`（其余未知字段收进 `meta:`） */
export const REF_FIELD_RE = /(?:_ref_id|_ref_ids|_ids|parent_[a-z_]*_id|context_refs)$/;

/* ────────────────────────── 可逆字符串编解码 ────────────────────────── */

/**
 * 双引号字符串的**单遍**转义。
 *
 * 为什么要单遍：逐条 `.replace()` 串联会互相污染——例如先替换 `\n` 再替换
 * `\\`，会把字面量 `C:\\new`（即用户数据 `C:\new`）中的 `\n` 错误变成真实换行。
 * 单遍扫描对每个字符只决定一次输出，编码/解码严格互逆（有对称性测试锚定）。
 *
 * 覆盖范围：反斜杠、双引号、\n、\r、\t，以及其余全部 C0 控制字符与 DEL
 * （\uXXXX 形式）。未列出的可打印字符原样保留。
 */
export function escapeYamlQuotedBody(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0) as number;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20 || c === 0x7f) out += '\\u' + c.toString(16).padStart(4, '0');
    else out += ch;
  }
  return out;
}

/**
 * 双引号字符串的**单遍**还原（escapeYamlQuotedBody 的严格逆函数）。
 * 遇到不完整或未知的转义序列 ⇒ 返回 null（调用方按格式错误拒绝），
 * 绝不猜测——猜测就是 D4-4 首版 `C:\new` 被改写的根源。
 */
export function unescapeYamlQuotedBody(s: string): string | null {
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = s[i + 1];
    if (next === undefined) return null; // 尾随孤立反斜杠
    if (next === 'n') { out += '\n'; i += 1; continue; }
    if (next === 'r') { out += '\r'; i += 1; continue; }
    if (next === 't') { out += '\t'; i += 1; continue; }
    if (next === '"') { out += '"'; i += 1; continue; }
    if (next === '\\') { out += '\\'; i += 1; continue; }
    if (next === 'u') {
      const hex = s.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 5;
      continue;
    }
    return null; // 未知转义
  }
  return out;
}

/** 双引号形式的完整标量文本（含两侧引号） */
export function encodeYamlQuoted(s: string): string {
  return `"${escapeYamlQuotedBody(s)}"`;
}

/** 解析双引号形式（含两侧引号）；形状不合法 ⇒ null */
export function decodeYamlQuoted(raw: string): string | null {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return null;
  return unescapeYamlQuotedBody(raw.slice(1, -1));
}

/**
 * 裸写判定：返回 false ⇒ 字符串可以不加引号直接作为 YAML 标量。
 *
 * 保守取向（对第三方 YAML 阅读器兼容）：
 *  - 含 `:` / `#` / 引号 / 反斜杠 / 控制字符 ⇒ 引号；
 *  - 首字符是 YAML 指示符（`-?:,[]{}#&*!|>'"%@\``）或空白 ⇒ 引号；
 *  - 尾随空白 ⇒ 引号；
 *  - 保留字 / 纯数字 / 科学计数 / 日期形状 ⇒ 引号（防止被第三方解析成非字符串）。
 * UUID 显式放行裸写（无上述字符，且保证 id 与文件名视觉一致）。
 */
export function needsYamlQuoting(s: string): boolean {
  if (s === '') return true;
  if (UUID_RE.test(s)) return false;
  if (/[\x00-\x1f\x7f]/.test(s)) return true;
  if (/[:#"\\]/.test(s)) return true;
  if (/^[\s]|[\s]$/.test(s)) return true;
  if (/^[-?:, [\]{}&*!|>'"%@`]/.test(s)) return true;
  if (/^(true|false|null|yes|no|on|off|~)$/i.test(s)) return true;
  if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return true;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return true; // 日期形状（YAML 1.1 会解析成 date）
  return false;
}

/** 字符串标量的行内文本（裸写或双引号形式） */
export function encodeYamlScalarString(s: string): string {
  if (s === '') return "''";
  return needsYamlQuoting(s) ? encodeYamlQuoted(s) : s;
}

/**
 * 标量字符串的解析（裸写或双引号形式 ⇒ 字符串）。
 * 引号形式解码失败 ⇒ null（调用方拒绝，不猜测）。
 */
export function decodeYamlScalarString(raw: string): string | null {
  const s = raw.trim();
  if (s === "''") return '';
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    // 单引号形式本格式只用于空串；出现其他单引号内容 ⇒ 拒绝（导出侧不会生成）
    return null;
  }
  if (s.startsWith('"')) {
    return s.endsWith('"') && s.length >= 2 ? decodeYamlQuoted(s) : null;
  }
  return s;
}

/* ────────────────────────── body / title 状态判定 ────────────────────────── */

/**
 * 计算正文的写盘形态。
 *  - present：正文**原样**写盘——不做 CRLF→LF 转换（那是 D4-4 首版改变原值的缺陷），
 *    也不做任何占位转义（body_state 本身就是消歧依据）；
 *  - empty / absent：正文区写固定占位符，语义由 body_state 区分。
 */
export function computeBodyState(raw: unknown): { state: BodyState; text: string } {
  if (raw === undefined || raw === null) {
    return { state: 'absent', text: ABSENT_BODY_PLACEHOLDER };
  }
  if (typeof raw !== 'string') {
    // 类型层面的非法由导入侧 AnyObjectSchema 拒绝；此处防御性按 JSON 文本保留
    return { state: 'present', text: JSON.stringify(raw) };
  }
  if (raw === '') return { state: 'empty', text: EMPTY_BODY_PLACEHOLDER };
  return { state: 'present', text: raw };
}

/** 计算标题状态（title 字段的存在性与取值） */
export function computeTitleState(title: unknown): TitleState {
  if (title === undefined || title === null) return 'absent';
  if (title === '') return 'empty';
  return 'present';
}

/** H1 的单行规范化：换行（含 \r）折成空格、去尾随空白 */
export function titleToH1Line(title: string): string {
  return title.replace(/[\r\n]+/g, ' ').replace(/\s+$/, '');
}
