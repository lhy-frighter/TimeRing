/**
 * M3·D4-4 Markdown 导出序列化器（纯函数层）。
 *
 * 契约见 docs/M4-D4-MARKDOWN-FORMAT.md；全部格式规则（常量、路径白名单、
 * 字段映射、可逆编解码、body/title 状态语义）**只**从 ./markdown-format 引用，
 * 本文件不维护任何同构副本。
 *
 * 设计要点：
 *  - **单一数据源**：入参只接受 `Kernel.exportAll({mode:'portable'})` 的产物，
 *    本模块不读存储、不补历史、不旁路拼接；
 *  - **单一权威字段**：每个字段只写一处（契约 §3.3 表）；
 *  - **确定性**：同一份输入 ⇒ 逐字节相同的输出（唯一例外是显式传入的 generatedAt）；
 *  - **字段保真**（D4-4/5 hardening）：正文原样写盘（不做 CRLF→LF 转换）、
 *    空串与缺失用 body_state 区分、title 空值用 title_state 区分、
 *    meta 里的对象/非字符串数组用 JSON 内联保留类型。
 */
import { createHash } from 'crypto';
import {
  MARKDOWN_FORMAT,
  MARKDOWN_GOVERNANCE_FORMAT,
  MARKDOWN_FORMAT_VERSION,
  UUID_RE,
  BODY_FIELD_BY_TYPE,
  TITLE_TYPES,
  computeBodyState,
  computeTitleState,
  titleToH1Line,
  encodeYamlScalarString,
  ABSENT_BODY_PLACEHOLDER as ABSENT_BODY_MARKER,
  type BodyState,
  type TitleState,
  type Json,
} from './markdown-format';

export {
  MARKDOWN_FORMAT,
  MARKDOWN_GOVERNANCE_FORMAT,
  MARKDOWN_FORMAT_VERSION,
};

export interface MarkdownFile {
  /** 包内相对路径（使用 `/` 分隔，与平台无关） */
  path: string;
  /** 文件字节（UTF-8） */
  bytes: Buffer;
  /** `sha256:<hex>` */
  sha256: string;
  /** 仅对象文件有 */
  objectId?: string;
  objectType?: string;
}

export interface MarkdownSkipped {
  object_id: string;
  reason: 'invalid_id';
}

export interface MarkdownExportResult {
  files: MarkdownFile[];
  skipped: MarkdownSkipped[];
  manifest: Record<string, Json>;
  counts: { objects: number; by_type: Record<string, number> };
}

/* ────────────────────────── YAML 写入 ────────────────────────── */

/** 非有限数字无法在 JSON/YAML 中保真 ⇒ 拒绝导出（防御性，正常包不会出现） */
function assertFiniteNumber(v: number): number {
  if (!Number.isFinite(v)) throw new Error('ERR_EXPORT_NAN_VALUE');
  return v;
}

/** 标量（string/number/boolean/null）的行内文本；结构化值走 JSON 内联（调用方处理） */
function scalarInline(v: Json): string {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(assertFiniteNumber(v));
  if (typeof v === 'string') return encodeYamlScalarString(v);
  // 结构化值：JSON 紧凑内联（**不加** YAML 引号，解析侧按 {/[ 前缀 JSON.parse 还原类型）
  return JSON.stringify(v);
}

/** 值是否为「全部元素都是字符串」的数组（可写成 `- item` 列表形式） */
function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string');
}

/**
 * 序列化一层映射。
 *
 * 值的形态与解析规则严格对称：
 *  - 标量 → `k: v`（字符串走 encodeYamlScalarString，结构化值 JSON 内联）；
 *  - 空数组 → `k: []`；空对象 → `k: {}`；
 *  - 字符串数组 → `k:` + `  - item` 列表；
 *  - 非空对象/其他数组 → `k: <JSON 内联>`（类型无损）。
 */
function yamlBlock(entries: Array<[string, Json]>): string {
  const lines: string[] = [];
  for (const [k, v] of entries) {
    if (Array.isArray(v)) {
      if (v.length === 0) { lines.push(`${k}: []`); continue; }
      if (isStringArray(v)) {
        lines.push(`${k}:`);
        for (const item of v) {
          lines.push(`  - ${encodeYamlScalarString(item)}`);
        }
        continue;
      }
      lines.push(`${k}: ${JSON.stringify(v)}`);
      continue;
    }
    if (v !== null && typeof v === 'object') {
      const objEntries = Object.entries(v as Record<string, Json>);
      if (objEntries.length === 0) { lines.push(`${k}: {}`); continue; }
      lines.push(`${k}:`);
      const sorted = objEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      for (const [k2, v2] of sorted) {
        if (isStringArray(v2)) {
          lines.push(`  ${k2}:`);
          for (const item of v2) {
            lines.push(`    - ${encodeYamlScalarString(item)}`);
          }
          continue;
        }
        lines.push(`  ${k2}: ${scalarInline(v2)}`);
      }
      continue;
    }
    lines.push(`${k}: ${scalarInline(v)}`);
  }
  return lines.join('\n');
}

/* ────────────────────────── 对象文件 ────────────────────────── */

export interface ObjectFileBuild {
  path: string | null;      // null ⇒ 跳过（id 非法）
  bytes: Buffer | null;
  skipped: MarkdownSkipped | null;
  objectType: string;
  objectId: string;
  /** 显示标题（H1 实际使用的文本；供 index 复用同一规则） */
  displayTitle: string;
}

/** 类型显示名（H1 兜底与 index 分组标题共用；**不参与**字段解析） */
const TYPE_DISPLAY: Record<string, string> = {
  goal: '目标', action: '行动', commitment: '承诺', reflection: '反思',
  insight: '洞察', note: '笔记', question: '问题', value: '价值',
  model: '个人模型', document: '文档', derived_artifact: '派生制品',
  event: '事件', conversation_thread: '对话线程', message: '消息',
  conversation_turn: '对话轮次', context_input: '情境输入',
  erasure_request: '擦除请求', migration_ledger: '迁移台账',
  knowledge_unit: '知识单元', knowledge_collection: '知识集合', knowledge_practice: '知识实践',
};

/**
 * 生成单个对象的 Markdown 文件。
 *
 * 文件名**只来自严格校验后的稳定 ID**；标题仅进 H1 与 YAML `title_raw`/
 * `title_state`，永不参与路径计算（契约 §1）。
 */
export function buildObjectFile(obj: unknown): ObjectFileBuild {
  const o = (obj && typeof obj === 'object' ? obj : {}) as Record<string, Json>;
  const rawId = typeof o.id === 'string' ? o.id : '';
  const type = typeof o.type === 'string' ? o.type : 'unknown';

  // 严格 UUID 校验（只接受小写形状）；失败即跳过，不用标题兜底
  if (!UUID_RE.test(rawId)) {
    return {
      path: null, bytes: null, objectType: type, objectId: rawId, displayTitle: '',
      skipped: { object_id: rawId, reason: 'invalid_id' },
    };
  }

  // ── title 三态（契约：空串与缺失必须可区分，否则往返会改变原值） ──
  const hasTitleField = TITLE_TYPES.has(type);
  const titleState: TitleState = hasTitleField ? computeTitleState(o.title) : 'absent';
  const titleValue = hasTitleField && typeof o.title === 'string' ? o.title : null;
  // 显示标题：title 非空用 title；否则用「类型显示名 · id 前 8 位」。
  // 兜底标识绝不能从正文派生（portable 下会把内存中的正文泄漏进 index.md）。
  const displayTitle = titleValue !== null && titleValue !== ''
    ? titleValue
    : (TYPE_DISPLAY[type] ?? type) + ' · ' + rawId.slice(0, 8);

  // ── 正文三态（契约 §3.4：present 原样写盘，保留 \r；empty/absent 用占位符） ──
  const bodyField = BODY_FIELD_BY_TYPE[type] ?? '';
  let bodyState: BodyState = 'absent';
  // 无正文字段类型也写缺席占位（否则文件结构正则无法匹配，导入直接报结构错误）
  let bodyText = ABSENT_BODY_MARKER;
  if (bodyField !== '') {
    const encoded = computeBodyState(o[bodyField]);
    bodyState = encoded.state;
    bodyText = encoded.text;
  }

  // ── YAML：固定九键 + title 体系 + refs + meta ──
  const refs: Record<string, Json> = {};
  const meta: Record<string, Json> = {};
  // 正文字段与 title 不进 YAML（它们的权威位置在正文区/H1/title_state）
  const bodyFields = new Set(
    bodyField !== '' ? [bodyField] : [],
  );
  for (const [k, v] of Object.entries(o)) {
    if (k === 'id' || k === 'type' || k === 'status' || k === 'created_at'
      || k === 'updated_at' || k === 'source' || k === 'tags' || k === 'confidence'
      || k === 'title') {
      continue; // 下面显式写或不写（title 由 title_state 体系承载）
    }
    if (bodyFields.has(k)) continue; // 正文权威在正文区
    if (/^title_/.test(k)) continue; // 防御：title_* 保留键不来自数据
    if (/(?:_ref_id|_ref_ids|_ids|parent_[a-z_]*_id|context_refs)$/.test(k)) {
      refs[k] = v as Json;
      continue;
    }
    meta[k] = v as Json;
  }

  const yamlEntries: Array<[string, Json]> = [
    ['id', rawId],
    ['type', type],
    ['status', (o.status ?? null) as Json],
    ['created_at', (o.created_at ?? null) as Json],
    ['updated_at', (o.updated_at ?? null) as Json],
    ['source', (o.source ?? null) as Json],
    ['tags', (Array.isArray(o.tags) ? o.tags : []) as Json],
    ['confidence', (o.confidence ?? null) as Json],
    ['body_state', bodyState],
  ];
  if (hasTitleField) {
    yamlEntries.push(['title_state', titleState]);
    // title 非空且 H1 规范化改变了原文（含换行/尾随空白）⇒ 补 title_raw 保证无损
    if (titleState === 'present' && titleValue !== null
      && titleToH1Line(titleValue) !== titleValue) {
      yamlEntries.push(['title_raw', titleValue]);
    }
  }
  if (Object.keys(refs).length > 0) yamlEntries.push(['refs', refs]);
  if (Object.keys(meta).length > 0) yamlEntries.push(['meta', meta]);

  const parts: string[] = [];
  parts.push('---');
  parts.push(yamlBlock(yamlEntries));
  parts.push('---');
  parts.push('');
  parts.push(`# ${titleToH1Line(displayTitle)}`);
  parts.push('');
  // 正文区：present 原样（保留 \r）；empty/absent 是固定占位符。
  // 文件固定以恰好一个 \n 结尾——解析侧去掉末尾这一个换行即得原正文。
  parts.push(bodyText);
  const text = parts.join('\n') + '\n';

  return {
    path: `objects/${rawId}.md`,
    bytes: Buffer.from(text, 'utf8'),
    skipped: null,
    objectType: type,
    objectId: rawId,
    displayTitle,
  };
}

/* ────────────────────────── index.md ────────────────────────── */

/** Markdown 链接标签转义：`[`/`]`/`\` 与换行 */
function linkLabel(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]')
    .replace(/[\r\n]+/g, ' ');
}

/** 生成 index.md（只含导航与统计，**不含任何字段权威数据**） */
export function buildIndex(params: {
  objects: Array<{ id: string; type: string; title: string; path: string }>;
  counts: { objects: number; by_type: Record<string, number> };
  omittedBodies: number;
  generatedAt: string;
}): Buffer {
  const { objects, counts, omittedBodies, generatedAt } = params;
  const lines: string[] = [];
  lines.push('# 成长合伙人 · 导出索引');
  lines.push('');
  lines.push(`生成时间：${generatedAt}`);
  lines.push('');
  lines.push('本文件是导出的**导航入口**，字段的权威内容在各自对象文件与 '
    + '`governance.json` 中。');
  lines.push('');

  lines.push('## 概览');
  lines.push('');
  lines.push(`- 对象总数：${counts.objects}`);
  const typeKeys = Object.keys(counts.by_type).sort();
  if (typeKeys.length > 0) {
    lines.push('- 按类型：');
    for (const t of typeKeys) {
      lines.push(`  - ${TYPE_DISPLAY[t] ?? t}：${counts.by_type[t]}`);
    }
  }
  if (omittedBodies > 0) {
    lines.push(`- 本包省略的事件正文：${omittedBodies} 条（便携档特性，不是缺失）`);
  }
  lines.push('');

  const byType = new Map<string, Array<{ id: string; title: string; path: string }>>();
  for (const o of objects) {
    const arr = byType.get(o.type) ?? [];
    arr.push(o);
    byType.set(o.type, arr);
  }
  for (const type of [...byType.keys()].sort()) {
    lines.push(`## ${TYPE_DISPLAY[type] ?? type}`);
    lines.push('');
    const arr = byType.get(type)!.slice().sort((a, b) => {
      const t = a.title.localeCompare(b.title);
      return t !== 0 ? t : a.id.localeCompare(b.id); // 同标题再用 id 定序，保证确定性
    });
    for (const o of arr) {
      lines.push(`- [${linkLabel(o.title || '(无标题)')}](${o.path})`);
    }
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('- [完整文件清单与摘要](manifest.json)');
  lines.push('- [治理与事件结构](governance.json)');
  lines.push('');
  return Buffer.from(lines.join('\n'), 'utf8');
}

/* ────────────────────────── governance.json ────────────────────────── */

/** 生成 governance.json（只承载无法自然进 Markdown 的结构：事件三层 + 候选记录） */
export function buildGovernance(pkg: Record<string, unknown>): Buffer {
  const triples = (pkg.event_triples ?? {}) as {
    envelopes?: unknown[]; links?: unknown[]; bodies?: unknown[];
  };
  const byKey = (arr: unknown[] | undefined, key: string): unknown[] =>
    (arr ?? []).slice().sort((a, b) => {
      const ka = String((a as Record<string, unknown>)?.[key] ?? '');
      const kb = String((b as Record<string, unknown>)?.[key] ?? '');
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });

  // `governance_records` **不在这里**：治理域对象与其它对象一样以 objects/<id>.md
  // 为唯一权威（契约 §2.3）。同时携带会让导入器面对两份来源（双权威）。
  const gov = {
    format: MARKDOWN_GOVERNANCE_FORMAT,
    format_version: MARKDOWN_FORMAT_VERSION,
    proposal_records: byKey(pkg.proposal_records as unknown[], 'id'),
    event_triples: {
      // 信封按来源 ledger_seq 升序（保持事件顺序语义）
      envelopes: (triples.envelopes ?? []).slice().sort((a, b) => {
        const sa = Number((a as { ledger_seq?: number })?.ledger_seq ?? 0);
        const sb = Number((b as { ledger_seq?: number })?.ledger_seq ?? 0);
        return sa - sb;
      }),
      links: byKey(triples.links, 'event_id'),
      bodies: byKey(triples.bodies, 'body_id'),
    },
  };
  return Buffer.from(JSON.stringify(gov, null, 2) + '\n', 'utf8');
}

/* ────────────────────────── 总装 ────────────────────────── */

function sha256Of(buf: Buffer): string {
  return 'sha256:' + createHash('sha256').update(buf).digest('hex');
}

/**
 * 把 `exportAll({mode:'portable'})` 的产物转换为完整 Markdown 文件集。
 *
 * @param pkg portable 导出包（**不接受 full_audit**）
 * @param opts.generatedAt 生成时间（显式传入以保证可测试的确定性）
 */
export function buildMarkdownExport(
  pkg: Record<string, unknown>,
  opts: { generatedAt: string },
): MarkdownExportResult {
  if (pkg.export_mode === 'full_audit') {
    // v1 契约：Markdown 只支持 portable（full_audit 含正文原文，另有泄漏面）
    throw new Error('ERR_EXPORT_FULL_AUDIT_UNSUPPORTED');
  }

  // 三域对象合并（与 JSON 包口径一致；不额外读取任何来源）
  const rawObjects: unknown[] = [];
  for (const k of ['growth_records', 'workspace_records', 'governance_records']) {
    const v = pkg[k];
    if (Array.isArray(v)) rawObjects.push(...v);
  }
  if (Array.isArray(pkg.raw_materials)) rawObjects.push(...pkg.raw_materials);

  const files: MarkdownFile[] = [];
  const skipped: MarkdownSkipped[] = [];
  const byType: Record<string, number> = {};
  const indexEntries: Array<{ id: string; type: string; title: string; path: string }> = [];

  // 稳定顺序：按 id 升序处理，保证输出确定性
  const sortedObjects = rawObjects.slice().sort((a, b) => {
    const ia = String((a as { id?: string })?.id ?? '');
    const ib = String((b as { id?: string })?.id ?? '');
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  });

  const seen = new Set<string>();
  for (const raw of sortedObjects) {
    const built = buildObjectFile(raw);
    if (built.skipped) {
      skipped.push(built.skipped);
      continue;
    }
    if (!built.bytes || !built.path) continue;
    // 同一 id 重复出现：只保留第一份（包本身不该有重复，这里防御）
    if (seen.has(built.objectId)) continue;
    seen.add(built.objectId);

    files.push({
      path: built.path,
      bytes: built.bytes,
      sha256: sha256Of(built.bytes),
      objectId: built.objectId,
      objectType: built.objectType,
    });
    byType[built.objectType] = (byType[built.objectType] ?? 0) + 1;

    indexEntries.push({
      id: built.objectId,
      type: built.objectType,
      title: built.displayTitle,
      path: built.path,
    });
  }

  const counts = { objects: files.length, by_type: byType };
  const omittedBodies = Number(
    (pkg.event_triples as { bodies?: unknown[] })?.bodies?.length ?? 0,
  );

  const indexBytes = buildIndex({
    objects: indexEntries,
    counts,
    omittedBodies,
    generatedAt: opts.generatedAt,
  });
  files.push({ path: 'index.md', bytes: indexBytes, sha256: sha256Of(indexBytes) });

  const govBytes = buildGovernance(pkg);
  files.push({
    path: 'governance.json', bytes: govBytes, sha256: sha256Of(govBytes),
  });

  // manifest.json 最后生成（它要列出除自身外的所有文件）
  const manifestFiles = files.slice().sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => {
      const entry: Record<string, Json> = {
        path: f.path,
        bytes: f.bytes.length,
        sha256: f.sha256,
      };
      if (f.objectId) entry.object_id = f.objectId;
      if (f.objectType) entry.object_type = f.objectType;
      return entry;
    });

  // 版本字段：导出侧**必须**写明确的整数（不允许 null 掩盖缺字段——
  // 导入侧按严格兼容规则处理，null/缺失会被拒绝）
  const schemaVersion = typeof pkg.schema_version === 'number'
    ? Math.trunc(pkg.schema_version) : null;
  const exportFormatVersion = typeof pkg.export_format_version === 'number'
    ? Math.trunc(pkg.export_format_version) : null;

  const manifest: Record<string, Json> = {
    format: MARKDOWN_FORMAT,
    format_version: MARKDOWN_FORMAT_VERSION,
    export_mode: 'portable',
    source_schema_version: schemaVersion as Json,
    source_export_format_version: exportFormatVersion as Json,
    generated_at: opts.generatedAt,
    package_import_id: (pkg.import_id ?? null) as Json,
    // 诚实边界：摘要只用于完整性检查，不代表可信/已授权
    integrity_note: '摘要仅用于完整性检查，不代表文件可信或内容已获授权',
    attachments: {
      supported: false as Json,
      reason: 'no_package_resources' as Json,
    },
    skipped: skipped.map((s) => ({ object_id: s.object_id, reason: s.reason }) as Json),
    counts: {
      objects: counts.objects,
      by_type: counts.by_type as Json,
    },
    files: manifestFiles as Json,
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  files.push({
    path: 'manifest.json', bytes: manifestBytes, sha256: sha256Of(manifestBytes),
  });

  // 最终输出按 path 升序（与 manifest 一致，便于逐字节比对）
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, skipped, manifest, counts };
}
