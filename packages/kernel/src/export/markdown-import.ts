/**
 * M3·D4-5 Markdown 文件集导入解析器（纯函数层）。
 *
 * 严格按 docs/M4-D4-MARKDOWN-FORMAT.md 的字段映射表反向解析；全部格式规则
 * **只**从 ./markdown-format 引用，与导出侧共享同一份契约（不得出现同构副本）。
 *
 * 不猜、不兜底、不"忽略字段制造往返一致"：
 *  - 结构不符 / 未知字段 / 重复键 / 状态矛盾 ⇒ 稳定码拒绝；
 *  - 同一字段出现两处权威 ⇒ 拒绝（防旧包/篡改包把双权威带回）；
 *  - 转义序列不可解 ⇒ 拒绝（绝不猜测，猜测是 D4-4 首版 `C:\new` 被改写的根源）；
 *  - manifest 版本缺失 ⇒ 拒绝（不用默认值掩盖）。
 */
import { createHash } from 'crypto';
import {
  MARKDOWN_FORMAT,
  MARKDOWN_GOVERNANCE_FORMAT,
  MARKDOWN_FORMAT_VERSION,
  SUPPORTED_SCHEMA_VERSION_MIN,
  SUPPORTED_SCHEMA_VERSION_MAX,
  SUPPORTED_EXPORT_FORMAT_VERSION_MIN,
  SUPPORTED_EXPORT_FORMAT_VERSION_MAX,
  UUID_RE,
  isSafeExportPath,
  REQUIRED_MANIFEST_ENTRIES,
  BODY_FIELD_BY_TYPE,
  TITLE_TYPES,
  ALLOWED_YAML_KEYS,
  EMPTY_BODY_PLACEHOLDER,
  ABSENT_BODY_PLACEHOLDER,
  unescapeYamlQuotedBody,
  encodeYamlScalarString,
  titleToH1Line,
} from './markdown-format';

export {
  MARKDOWN_FORMAT,
  MARKDOWN_GOVERNANCE_FORMAT,
  MARKDOWN_FORMAT_VERSION,
};

export interface ParsedObjectFile {
  object: Record<string, unknown>;
  /** 文件里声明的 id（可能与文件名不一致 ⇒ 由上层校验） */
  declaredId: string;
  path: string;
}

export interface ParseError {
  code: string;
  path: string;
  message: string;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: ParseError };

function fail(path: string, code: string, message: string): ParseResult<never> {
  return { ok: false, error: { code, path, message } };
}

/* ────────────────────────── YAML 子集解析 ────────────────────────── */

/**
 * 把双引号形式还原为字符串；转义序列不可解 ⇒ null（调用方拒绝）。
 * **单遍扫描**（escapeYamlQuotedBody 的严格逆）——串联 replace 会互相污染，
 * 把字面量 `C:\\new` 里的 `\n` 错误变成真实换行，这是 D4-4 首版的实测缺陷。
 */
function decodeQuotedToValue(inner: string): string | null {
  return unescapeYamlQuotedBody(inner);
}

/** 行内标量文本 → 值。严格类型判定，与导出侧的写出规则一一对应。 */
function scalarOf(raw: string, path: string): ParseResult<unknown> {
  const s = raw.trim();
  if (s === 'null') return { ok: true, value: null };
  if (s === 'true') return { ok: true, value: true };
  if (s === 'false') return { ok: true, value: false };
  if (s === '[]') return { ok: true, value: [] };
  if (s === '{}') return { ok: true, value: {} };
  if (/^-?\d+(\.\d+)?$/.test(s)) return { ok: true, value: Number(s) };
  // 双引号形式 ⇒ 字符串（导出侧对含特殊字符的字符串必加双引号）
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) {
      return fail(path, 'ERR_MD_YAML_INVALID', '引号形式的标量未闭合');
    }
    const decoded = decodeQuotedToValue(s.slice(1, -1));
    if (decoded === null) {
      return fail(path, 'ERR_MD_YAML_INVALID', '转义序列不可解（拒绝猜测）');
    }
    return { ok: true, value: decoded };
  }
  // 单引号形式只用于空串（导出侧只生成 ''）
  if (s === "''") return { ok: true, value: '' };
  // 结构化内联 ⇒ 必须是合法 JSON（导出侧对对象/非字符串数组写紧凑 JSON 且不加引号）
  if (s.startsWith('{') || s.startsWith('[')) {
    try {
      return { ok: true, value: JSON.parse(s) as unknown };
    } catch {
      return fail(path, 'ERR_MD_YAML_INVALID', '内联结构不是合法 JSON');
    }
  }
  // 裸写 ⇒ 字符串（导出侧保证形如数字/布尔的字符串必加引号，此处裸写即真字符串）
  return { ok: true, value: s };
}

/** 记录一条键值；重复键 ⇒ 双权威拒绝（顶层与嵌套同样对待） */
function putKey(
  target: Record<string, unknown>, key: string, value: unknown, path: string,
): ParseResult<null> {
  if (Object.prototype.hasOwnProperty.call(target, key)) {
    return fail(path, 'ERR_MD_DUPLICATE_KEY', 'YAML 出现重复键：' + key);
  }
  target[key] = value;
  return { ok: true, value: null };
}

/**
 * 解析本格式使用的 YAML 受限子集（与导出的写法严格对称）。
 *
 * 支持：`key: scalar`、`key: []`、`key: {}`、`key:` + `  - item`（字符串列表）、
 *       `key:` + `  k2: v2`（一层映射，值可为标量/内联结构/嵌套字符串列表）。
 * 拒绝：重复键（顶层与嵌套）、锚点/别名、未知缩进形状、不可解的转义。
 *
 * 自写解析器（而非通用 YAML 库）的正当性不再依赖"库可能有差异"的说法，
 * 而是由**对称性测试**锚定：契约测试对同一份字段值集合断言
 * `decode(encode(v)) === v` 且 `encode(decode(text)) === text`。
 */
export function parseYamlSubset(
  text: string, path: string,
): ParseResult<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const lines = text.split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') { i += 1; continue; }
    // 顶层键不允许缩进（缩进行属于上一个键的块）
    if (/^\s/.test(line)) return fail(path, 'ERR_MD_YAML_INVALID', 'YAML 缩进不合法');
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*):(?: ([\s\S]*))?$/);
    if (!m) return fail(path, 'ERR_MD_YAML_INVALID', 'YAML 行格式不合法');
    const key = m[1];
    const rest = m[2];

    if (rest !== undefined && rest.trim() !== '') {
      const v = scalarOf(rest, path);
      if (!v.ok) return v;
      const put = putKey(out, key, v.value, path);
      if (!put.ok) return put;
      i += 1;
      continue;
    }

    // 无内联值 ⇒ 读后续缩进块
    i += 1;
    const items: string[] = [];
    const map: Record<string, unknown> = {};
    let mode: 'none' | 'list' | 'map' = 'none';
    while (i < lines.length && /^\s+\S/.test(lines[i])) {
      const sub = lines[i];
      const listMatch = sub.match(/^ {2}- (.*)$/);
      const mapMatch = sub.match(/^ {2}([A-Za-z_][A-Za-z0-9_]*):(?: ([\s\S]*))?$/);
      if (listMatch) {
        if (mode === 'map') return fail(path, 'ERR_MD_YAML_INVALID', 'YAML 结构混乱');
        mode = 'list';
        const v = scalarOf(listMatch[1], path);
        if (!v.ok) return v;
        if (typeof v.value !== 'string') {
          return fail(path, 'ERR_MD_YAML_INVALID', '列表项只能是字符串');
        }
        items.push(v.value);
        i += 1;
        continue;
      }
      if (mapMatch) {
        if (mode === 'list') return fail(path, 'ERR_MD_YAML_INVALID', 'YAML 结构混乱');
        mode = 'map';
        const mk = mapMatch[1];
        const mv = mapMatch[2];
        if (mv !== undefined && mv.trim() !== '') {
          const v = scalarOf(mv, path);
          if (!v.ok) return v;
          const put = putKey(map, mk, v.value, path);
          if (!put.ok) return put;
          i += 1;
          continue;
        }
        // 嵌套字符串列表（`  k:` + `    - v`）
        i += 1;
        const nested: string[] = [];
        while (i < lines.length && /^ {4}- (.*)$/.test(lines[i])) {
          const v = scalarOf(lines[i].replace(/^ {4}- /, ''), path);
          if (!v.ok) return v;
          if (typeof v.value !== 'string') {
            return fail(path, 'ERR_MD_YAML_INVALID', '列表项只能是字符串');
          }
          nested.push(v.value);
          i += 1;
        }
        const put = putKey(map, mk, nested, path);
        if (!put.ok) return put;
        continue;
      }
      return fail(path, 'ERR_MD_YAML_INVALID', 'YAML 行格式不合法');
    }
    if (mode === 'list') {
      const put = putKey(out, key, items, path);
      if (!put.ok) return put;
    } else if (mode === 'map') {
      const put = putKey(out, key, map, path);
      if (!put.ok) return put;
    } else {
      const put = putKey(out, key, null, path);
      if (!put.ok) return put;
    }
  }

  return { ok: true, value: out };
}

/* ────────────────────────── 对象文件解析 ────────────────────────── */

/**
 * 解析单个对象 Markdown 文件。
 *
 * 结构（严格）：`---\n<yaml>\n---\n\n# <h1>\n\n<body>`
 * 正文区到文件末；文件末尾恰好一个换行属于收尾，不属于正文。
 *
 * title 的还原（与导出侧三态严格对称）：
 *  - 类型有 title 字段 ⇒ 必须有 title_state：
 *      present ⇒ title = title_raw ?? H1（title_raw 保证换行等原文无损）；
 *      empty   ⇒ title = ''（原值就是空串）；
 *      absent  ⇒ 不设置 title 字段；
 *  - 类型没有 title 字段 ⇒ 不得出现 title_state/title_raw（有 ⇒ 拒绝），
 *    也不设置 title——H1 只是显示兜底，**绝不是数据源**。
 */
export function parseObjectFile(
  text: string, path: string,
): ParseResult<ParsedObjectFile> {
  const m = text.match(/^---\n([\s\S]*?)\n---\n\n# (.*)\n\n([\s\S]*)$/);
  if (!m) return fail(path, 'ERR_MD_STRUCTURE_INVALID', '对象文件结构不符合格式契约');

  const [, yamlText, h1Raw, bodyRaw] = m;
  // 末尾恰好一个换行属于文件收尾，不属于正文（导出侧固定追加一个 \n）
  const body = bodyRaw.endsWith('\n') ? bodyRaw.slice(0, -1) : bodyRaw;

  const yamlParsed = parseYamlSubset(yamlText, path);
  if (!yamlParsed.ok) return yamlParsed;
  const y = yamlParsed.value;

  // 未知键 ⇒ 拒绝（不允许静默丢字段）
  for (const k of Object.keys(y)) {
    if (!ALLOWED_YAML_KEYS.has(k)) {
      return fail(path, 'ERR_MD_UNKNOWN_FIELD', '对象文件含未登记字段：' + k);
    }
  }

  const id = y.id;
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    return fail(path, 'ERR_MD_ID_INVALID', '对象文件的 id 不合法');
  }
  const type = y.type;
  if (typeof type !== 'string' || type === '') {
    return fail(path, 'ERR_MD_TYPE_INVALID', '对象文件缺少 type');
  }

  // ── body_state 三态还原 ──
  const bodyState = y.body_state;
  const bodyField = BODY_FIELD_BY_TYPE[type] ?? '';
  const expectsBody = bodyField !== '';
  let bodyValue: string | null = null;
  if (bodyState === 'present') {
    if (!expectsBody) {
      return fail(path, 'ERR_MD_BODY_INCONSISTENT', '该类型没有正文字段，不得声明 present');
    }
    // body_state 本身就是消歧依据：正文可以是任何文本（含占位符字面量），原样还原
    bodyValue = body;
  } else if (bodyState === 'empty') {
    if (!expectsBody) {
      return fail(path, 'ERR_MD_BODY_INCONSISTENT', '该类型没有正文字段，不得声明 empty');
    }
    if (body !== EMPTY_BODY_PLACEHOLDER) {
      return fail(path, 'ERR_MD_BODY_INCONSISTENT', 'body_state=empty 但正文区不是空占位');
    }
    bodyValue = '';
  } else if (bodyState === 'absent') {
    if (body !== ABSENT_BODY_PLACEHOLDER) {
      return fail(path, 'ERR_MD_BODY_INCONSISTENT', 'body_state=absent 但正文区不是缺席占位');
    }
    bodyValue = null;
  } else {
    return fail(path, 'ERR_MD_BODY_STATE_INVALID', 'body_state 缺失或非法');
  }

  // ── title_state 三态还原 ──
  const hasTitleField = TITLE_TYPES.has(type);
  const titleStateRaw = y.title_state;
  const titleRaw = y.title_raw;
  if (!hasTitleField) {
    if (titleStateRaw !== undefined || titleRaw !== undefined) {
      return fail(path, 'ERR_MD_TITLE_STATE_INVALID', '该类型没有 title 字段，不得声明 title 状态');
    }
  } else if (titleStateRaw !== 'present' && titleStateRaw !== 'empty'
    && titleStateRaw !== 'absent') {
    return fail(path, 'ERR_MD_TITLE_STATE_INVALID', 'title_state 缺失或非法');
  }

  // 组回对象
  const obj: Record<string, unknown> = {
    id,
    type,
    status: y.status ?? null,
    created_at: y.created_at ?? null,
    updated_at: y.updated_at ?? null,
    source: y.source ?? null,
    tags: Array.isArray(y.tags) ? y.tags : [],
    confidence: y.confidence ?? null,
  };
  if (hasTitleField) {
    if (titleStateRaw === 'present') {
      obj.title = typeof titleRaw === 'string' ? titleRaw : titleToH1Line(h1Raw);
    } else if (titleStateRaw === 'empty') {
      obj.title = '';
    }
    // absent ⇒ 不设置 title 字段（保留字段存在性）
  }
  // 正文写回该类型的正文字段（absent 不写，保留字段存在性）
  if (expectsBody && bodyValue !== null) {
    obj[bodyField] = bodyValue;
  }

  // refs 与 meta 展回顶层；与基础键/title 撞名 ⇒ 双权威拒绝
  const owned = new Set(Object.keys(obj));
  if (y.refs !== undefined && y.refs !== null) {
    if (typeof y.refs !== 'object' || Array.isArray(y.refs)) {
      return fail(path, 'ERR_MD_YAML_INVALID', 'refs 必须是映射');
    }
    for (const [k, v] of Object.entries(y.refs as Record<string, unknown>)) {
      if (owned.has(k)) return fail(path, 'ERR_MD_DUPLICATE_AUTHORITY', '字段出现两处权威：' + k);
      obj[k] = v;
      owned.add(k);
    }
  }
  if (y.meta !== undefined && y.meta !== null) {
    if (typeof y.meta !== 'object' || Array.isArray(y.meta)) {
      return fail(path, 'ERR_MD_YAML_INVALID', 'meta 必须是映射');
    }
    for (const [k, v] of Object.entries(y.meta as Record<string, unknown>)) {
      if (owned.has(k)) return fail(path, 'ERR_MD_DUPLICATE_AUTHORITY', '字段出现两处权威：' + k);
      obj[k] = v;
      owned.add(k);
    }
  }

  return { ok: true, value: { object: obj, declaredId: id, path } };
}

/* ────────────────────────── manifest 解析（严格） ────────────────────────── */

export interface ParsedManifest {
  format: string;
  format_version: number;
  export_mode: string;
  source_schema_version: number;
  source_export_format_version: number;
  generated_at: string;
  files: Array<{
    path: string; bytes: number; sha256: string; object_id?: string; object_type?: string;
  }>;
  counts: { objects: number; by_type: Record<string, number> };
  skipped: Array<{ object_id: string; reason: string }>;
}

/**
 * 解析并校验 manifest.json（严格版）。
 *
 * D4-5 复核裁定新增的硬性要求：
 *  - 版本字段必须是区间内整数（缺失/类型错 ⇒ 拒绝，不用默认值掩盖）；
 *  - 路径全部符合导出侧白名单（共用 isSafeExportPath）且无重复；
 *  - 必须包含 index.md 与 governance.json（缺任一 ⇒ 清单未证明文件集完整）；
 *  - files.length === counts.objects + 2（objects + index + governance）；
 *  - objects/*.md 的 object_id 必须存在、唯一、为 UUID，数量 === counts.objects；
 *  - counts.by_type 的总和 === counts.objects。
 */
export function parseManifest(
  text: string, path: string,
): ParseResult<ParsedManifest> {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch {
    return fail(path, 'ERR_MD_MANIFEST_INVALID', 'manifest.json 不是合法 JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(path, 'ERR_MD_MANIFEST_INVALID', 'manifest.json 必须是对象');
  }
  const m = raw as Record<string, unknown>;
  if (m.format !== MARKDOWN_FORMAT) {
    return fail(path, 'ERR_MD_MANIFEST_INVALID', 'manifest 的 format 不是本格式');
  }
  if (m.format_version !== MARKDOWN_FORMAT_VERSION) {
    return fail(path, 'ERR_MD_FORMAT_UNSUPPORTED', 'manifest 的 format_version 不受支持');
  }
  if (m.export_mode !== 'portable') {
    return fail(path, 'ERR_MD_MODE_UNSUPPORTED', 'manifest 的 export_mode 只支持 portable');
  }

  // 版本：存在 + 整数 + 区间（不用默认值掩盖缺字段）
  const sv = m.source_schema_version;
  if (typeof sv !== 'number' || !Number.isInteger(sv)
    || sv < SUPPORTED_SCHEMA_VERSION_MIN || sv > SUPPORTED_SCHEMA_VERSION_MAX) {
    return fail(path, 'ERR_MD_VERSION_UNSUPPORTED',
      `source_schema_version 必须是 ${SUPPORTED_SCHEMA_VERSION_MIN}..${SUPPORTED_SCHEMA_VERSION_MAX} 的整数`);
  }
  const fv = m.source_export_format_version;
  if (typeof fv !== 'number' || !Number.isInteger(fv)
    || fv < SUPPORTED_EXPORT_FORMAT_VERSION_MIN
    || fv > SUPPORTED_EXPORT_FORMAT_VERSION_MAX) {
    return fail(path, 'ERR_MD_VERSION_UNSUPPORTED',
      `source_export_format_version 必须是 ${SUPPORTED_EXPORT_FORMAT_VERSION_MIN}..`
      + `${SUPPORTED_EXPORT_FORMAT_VERSION_MAX} 的整数`);
  }

  if (typeof m.generated_at !== 'string' || m.generated_at === '') {
    return fail(path, 'ERR_MD_MANIFEST_INVALID', 'manifest 缺少 generated_at');
  }

  if (!Array.isArray(m.files)) {
    return fail(path, 'ERR_MD_MANIFEST_INVALID', 'manifest 缺少 files 数组');
  }
  const seenPaths = new Set<string>();
  const files: ParsedManifest['files'] = [];
  for (const f of m.files as unknown[]) {
    const e = f as Record<string, unknown>;
    if (!e || typeof e.path !== 'string' || typeof e.sha256 !== 'string'
      || typeof e.bytes !== 'number' || !Number.isInteger(e.bytes) || e.bytes < 0) {
      return fail(path, 'ERR_MD_MANIFEST_INVALID', 'manifest 的 files 项不合法');
    }
    if (!isSafeExportPath(e.path)) {
      return fail(path, 'ERR_MD_PATH_INVALID', '清单包含白名单外的路径：' + e.path);
    }
    if (seenPaths.has(e.path)) {
      return fail(path, 'ERR_MD_MANIFEST_INVALID', '清单路径重复：' + e.path);
    }
    seenPaths.add(e.path);
    if (!/^sha256:[0-9a-f]{64}$/.test(e.sha256)) {
      return fail(path, 'ERR_MD_MANIFEST_INVALID', '清单摘要形状不合法：' + e.path);
    }
    const item: ParsedManifest['files'][number] = {
      path: e.path, bytes: e.bytes, sha256: e.sha256,
    };
    if (e.path.startsWith('objects/')) {
      if (typeof e.object_id !== 'string' || !UUID_RE.test(e.object_id)) {
        return fail(path, 'ERR_MD_MANIFEST_INVALID', '对象文件缺少合法 object_id');
      }
      if (typeof e.object_type !== 'string' || e.object_type === '') {
        return fail(path, 'ERR_MD_MANIFEST_INVALID', '对象文件缺少 object_type');
      }
      item.object_id = e.object_id;
      item.object_type = e.object_type;
    }
    files.push(item);
  }

  // 必需文件
  for (const required of REQUIRED_MANIFEST_ENTRIES) {
    if (!seenPaths.has(required)) {
      return fail(path, 'ERR_MD_MANIFEST_INVALID',
        '清单缺少必需文件：' + required + '（清单未证明文件集完整）');
    }
  }

  const counts = m.counts as Record<string, unknown> | undefined;
  if (!counts || typeof counts !== 'object'
    || typeof counts.objects !== 'number' || !Number.isInteger(counts.objects)
    || (counts.objects as number) < 0) {
    return fail(path, 'ERR_MD_MANIFEST_INVALID', 'manifest 缺少合法 counts.objects');
  }
  const objectsCount = counts.objects as number;
  const byType = counts.by_type as Record<string, unknown> | undefined;
  if (!byType || typeof byType !== 'object' || Array.isArray(byType)) {
    return fail(path, 'ERR_MD_MANIFEST_INVALID', 'manifest 缺少 counts.by_type');
  }
  let byTypeSum = 0;
  for (const [t, n] of Object.entries(byType)) {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
      return fail(path, 'ERR_MD_MANIFEST_INVALID', 'counts.by_type 值不合法：' + t);
    }
    byTypeSum += n;
  }
  if (byTypeSum !== objectsCount) {
    return fail(path, 'ERR_MD_MANIFEST_INVALID', 'counts.by_type 总和与 objects 不一致');
  }

  // 文件数对账：清单 = objects + index.md + governance.json
  if (files.length !== objectsCount + 2) {
    return fail(path, 'ERR_MD_MANIFEST_INVALID',
      '清单文件数与对象数不符（应为 objects + 2）');
  }

  // 对象文件逐项对账：object_id 唯一、数量 === counts.objects、by_type 汇总一致
  const objectEntries = files.filter((f) => f.path.startsWith('objects/'));
  if (objectEntries.length !== objectsCount) {
    return fail(path, 'ERR_MD_MANIFEST_INVALID', '对象文件数与 counts.objects 不一致');
  }
  const seenIds = new Set<string>();
  const typeTally: Record<string, number> = {};
  for (const e of objectEntries) {
    if (!e.object_id) return fail(path, 'ERR_MD_MANIFEST_INVALID', '对象文件缺少 object_id');
    if (seenIds.has(e.object_id)) {
      return fail(path, 'ERR_MD_MANIFEST_INVALID', '清单对象 id 重复：' + e.object_id);
    }
    seenIds.add(e.object_id);
    const t = e.object_type ?? '';
    typeTally[t] = (typeTally[t] ?? 0) + 1;
  }
  for (const [t, n] of Object.entries(typeTally)) {
    if (byType[t] !== n) {
      return fail(path, 'ERR_MD_MANIFEST_INVALID', 'counts.by_type 与对象文件不符：' + t);
    }
  }
  for (const t of Object.keys(byType)) {
    if (typeTally[t] === undefined) {
      return fail(path, 'ERR_MD_MANIFEST_INVALID', 'counts.by_type 声明了不存在的类型：' + t);
    }
  }

  // skipped 形状
  if (m.skipped !== undefined && !Array.isArray(m.skipped)) {
    return fail(path, 'ERR_MD_MANIFEST_INVALID', 'skipped 必须是数组');
  }

  return { ok: true, value: m as unknown as ParsedManifest };
}

/* ────────────────────────── governance 解析（严格） ────────────────────────── */

export interface ParsedGovernance {
  proposal_records: unknown[];
  event_triples: { envelopes: unknown[]; links: unknown[]; bodies: unknown[] };
}

/**
 * 解析 governance.json（严格版）。
 *
 * 两条防线：
 *  ① 出现 `governance_records` ⇒ 双权威拒绝（对象文件才是权威）；
 *  ② `proposal_records` 缺失或非数组 ⇒ 拒绝（不再降级为 [] ——那会静默丢弃
 *     候选记录还声称导入成功）。
 */
export function parseGovernance(
  text: string, path: string,
): ParseResult<ParsedGovernance> {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch {
    return fail(path, 'ERR_MD_GOVERNANCE_INVALID', 'governance.json 不是合法 JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(path, 'ERR_MD_GOVERNANCE_INVALID', 'governance.json 必须是对象');
  }
  const g = raw as Record<string, unknown>;
  if (g.format !== MARKDOWN_GOVERNANCE_FORMAT) {
    return fail(path, 'ERR_MD_GOVERNANCE_INVALID', 'governance 的 format 不是本格式');
  }
  if (g.format_version !== MARKDOWN_FORMAT_VERSION) {
    return fail(path, 'ERR_MD_FORMAT_UNSUPPORTED', 'governance 的 format_version 不受支持');
  }
  if (Object.prototype.hasOwnProperty.call(g, 'governance_records')) {
    return fail(path, 'ERR_MD_DUPLICATE_AUTHORITY',
      'governance.json 不得携带 governance_records（对象文件才是权威）');
  }
  if (!Array.isArray(g.proposal_records)) {
    return fail(path, 'ERR_MD_GOVERNANCE_INVALID',
      'proposal_records 缺失或不是数组（拒绝降级为空）');
  }
  for (const p of g.proposal_records) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      return fail(path, 'ERR_MD_GOVERNANCE_INVALID', 'proposal_records 存在非法元素');
    }
  }
  const et = g.event_triples as Record<string, unknown> | undefined;
  if (!et || typeof et !== 'object' || Array.isArray(et)) {
    return fail(path, 'ERR_MD_GOVERNANCE_INVALID', 'governance 缺少 event_triples');
  }
  for (const k of ['envelopes', 'links', 'bodies']) {
    if (!Array.isArray(et[k])) {
      return fail(path, 'ERR_MD_GOVERNANCE_INVALID', 'event_triples.' + k + ' 必须是数组');
    }
  }
  return {
    ok: true,
    value: {
      proposal_records: g.proposal_records as unknown[],
      event_triples: {
        envelopes: et.envelopes as unknown[],
        links: et.links as unknown[],
        bodies: et.bodies as unknown[],
      },
    },
  };
}

/** 计算字节摘要（与导出侧同口径） */
export function sha256Of(buf: Buffer): string {
  return 'sha256:' + createHash('sha256').update(buf).digest('hex');
}

/** 供主进程读取层复用的编码工具（保持单一权威，不在 .cjs 里复刻转义规则） */
export { encodeYamlScalarString };
