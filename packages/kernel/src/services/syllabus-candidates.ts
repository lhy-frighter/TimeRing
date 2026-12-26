/**
 * 安排表 → 可确认的行动候选。保留已有课程导入的来源版本与身份规则。
 *
 * 纪律：
 * - 本模块零 IO、零 fs，不做落盘；时间戳由调用方注入真实时刻。
 * - 只复用既有 document / proposal_record / action 三桶与既有事件负载形状；
 *   不新增持久化结构，不给 ProposalRecord 增字段（strict）。
 * - ID 由 sourceDigest 确定性派生（同一来源版本重复导入得到同一组 ID），
 *   幂等靠稳定身份 + commitDomain 的幂等键，不靠确定性时间戳。
 * - 所有 created_at / 事件时间戳使用调用方注入的真实时刻，不伪造时间。
 * - 日期缺失、歧义、日历无效或用途不明（发布日等）时 due_date=null，绝不补日期；
 *   预览显示的日期与确认后写入的日期一致（同一字符串，不经归一化）。
 * - 主进程把返回的 plan 交给 storage.commitDomain 做单事务落盘。
 */
import { ActionSchema, AnyObjectSchema } from '../schema/objects';
import type { AnyObject } from '../schema/objects';
import { LedgerEventSchema, ProposalSchema } from '../schema/events';
import type { LedgerEvent } from '../schema/events';
import {
  ProposalRecordSchema,
  PROPOSAL_RECORD_DOMAIN,
  PROPOSAL_RECORD_SCHEMA_VERSION,
  transitionProposalRecord,
} from '../schema/proposal-record';
import type { ProposalRecord } from '../schema/proposal-record';
import { parseDocumentStructure, simpleHash } from './document-parser';
import { checksumOf, sha256Text } from '../storage/receipt';

export const SYLLABUS_MODEL_USED = 'syllabus-rule-v1';
export const SYLLABUS_SOURCE_VERSION = 'syllabus-v1';
export const SYLLABUS_TAG_PREFIX = 'syllabus-source:';
export const SYLLABUS_SUPPORTED_FORMATS: readonly string[] = Object.freeze([
  'md', 'markdown', 'txt', 'text',
]);
export const SYLLABUS_COMMAND_IMPORT = 'ImportSyllabus';
export const SYLLABUS_COMMAND_CONFIRM = 'CreateAction';

export type SyllabusDateStatus = 'explicit' | 'ambiguous' | 'missing' | 'invalid' | 'not_due' | 'unspecified';

export interface SyllabusCandidate {
  candidateId: string;
  title: string;
  dateStatus: SyllabusDateStatus;
  dueDate: string | null;
  dateNote: string;
  lineNumber: number;
  charPosition: number;
  excerpt: string;
  reason: string;
  kind: string;
}

export interface SyllabusImportInput {
  fileName: string;
  format: string;
  text: string;
  fileSize: number;
  /** 真实导入时刻（ISO），由调用方注入；所有 document/事件/候选的时间戳使用此值。 */
  importedAt: string;
}

export interface SyllabusImportPlan {
  ok: boolean;
  code?: string;
  sourceDigest: string;
  document: AnyObject | null;
  proposalRecords: ProposalRecord[];
  events: LedgerEvent[];
  candidates: SyllabusCandidate[];
  idempotencyKey: string;
  fingerprint: string;
  command: string;
}

export interface SyllabusCandidateView extends SyllabusCandidate {
  status: string;
  confirmed: boolean;
  sourceActive: boolean;
  sourceDocumentId: string;
  sourceFileName: string;
  sourceDigest: string;
}

export interface SyllabusConfirmPlan {
  ok: boolean;
  code?: string;
  alreadyConfirmed: boolean;
  action: AnyObject | null;
  proposalRecords: ProposalRecord[];
  events: LedgerEvent[];
  idempotencyKey: string;
  fingerprint: string;
  command: string;
}

function hexOf(seed: string): string {
  return sha256Text(seed).replace(/^sha256:/, '');
}

/** 确定性 UUID：sha256(seed) 前 32 hex，置 v4 version / variant 位，满足 z.string().uuid()。 */
export function deterministicUuid(seed: string): string {
  const h = hexOf(seed).slice(0, 32).split('');
  h[12] = '4';
  h[16] = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/** 日历合法性：2026-02-30 这类日期不是真实日期，不能填入 due_date。 */
function isValidCalendarDate(dateStr: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12) return false;
  if (d < 1 || d > 31) return false;
  const daysInMonth = new Date(y, mo, 0).getDate();
  return d <= daysInMonth;
}

const TASK_KINDS: ReadonlyArray<{ kind: string; re: RegExp }> = [
  { kind: '作业', re: /作业|homework|assignment/i },
  { kind: '测验', re: /测验|小测|quiz/i },
  { kind: '考试', re: /考试|期中|期末|exam/i },
  { kind: '截止', re: /截止|提交|交付|deadline|due\s*date|due\s*:/i },
];
// 出现下列词或两个以上不同日期，一律判为有歧义，不自行补日期。
const AMBIGUOUS_RE = /下周|下个?月|待定|暂定|未定|前后|左右|或|TBD|tentative|maybe|待确认|不确定|？|\?/i;
const DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b/g;
const LIST_MARKER_RE = /^\s*(?:[-*+•]|\d+[.)、])\s*/;
const TASK_LABEL_RE = /^(任务|待办)\s*[:：]\s*/;
const CHECKBOX_RE = /^\[([ xX])\]\s*/;
const MAX_CANDIDATES = 40;

/** 发布日期 / 开始日，不是截止日；出现在日期行上时 due_date 不填。 */
const NOT_DUE_RE = /发布|开始|开课|release|start\s*on/i;
/** 截止日语义；与 NOT_DUE_RE 共同判定日期用途。 */
const DUE_RE = /截止|提交|交付|deadline|due\s*date|due\s*:/i;
/**
 * 含「提交」但并非截止日的复合语义：提交窗口开启（开始提交/开放提交）、
 * 提交方式/渠道/说明。必须先于 DUE_RE 判定，否则「作业开始提交：X」会因
 * 标签含「提交」被误判为截止日。命中后日期留空、保留原文供用户判断。
 */
const NON_DEADLINE_SUBMISSION_RE = /开始提交|开放提交|提交方式|提交渠道|提交说明|说明/i;

/**
 * 取日期紧邻前方的「用途标签」：日期之前、最后一个分隔符之后的片段。
 * 只看紧邻标签，不做整行关键词猜测——日期用途必须明确标注在日期旁边，
 * 否则「作业发布：X；提交方式：邮件」里的「提交方式」会误把发布日当截止日。
 */
function dateLabelOf(line: string, dateIdx: number): string {
  if (dateIdx < 0) return '';
  const before = line.slice(0, dateIdx).replace(LIST_MARKER_RE, '');
  const segs = before.split(/[:：,，、;；()（）\[\]【】\s]+/).filter(Boolean);
  return segs.length ? segs[segs.length - 1].trim() : '';
}

/**
 * 从大纲正文提取候选。位置计算处理 CRLF/LF：逐行扫描原文，
 * 跳过 \r 与 \n，保证字符偏移与原文一致。
 */
/**
 * 逐行扫描原文：记录每行起始偏移，正确处理 CRLF（\r\n 两字符）与 LF（\n 一字符）。
 *
 * 这是本模块与知识点投影共用的唯一行扫描实现：知识点、任务候选的
 * 行号与字符偏移必须同源同算法，否则同一行在两边的定位会对不上。
 */
export function scanSourceLines(text: string): { raw: string; pos: number }[] {
  const lines: { raw: string; pos: number }[] = [];
  let scanIdx = 0;
  while (scanIdx < text.length) {
    const nl = text.indexOf('\n', scanIdx);
    if (nl < 0) {
      lines.push({ raw: text.slice(scanIdx), pos: scanIdx });
      break;
    }
    let lineEnd = nl;
    if (lineEnd > scanIdx && text[lineEnd - 1] === '\r') lineEnd -= 1;
    lines.push({ raw: text.slice(scanIdx, lineEnd), pos: scanIdx });
    scanIdx = nl + 1;
  }
  return lines;
}

function extractCandidates(text: string, sourceDigest: string): SyllabusCandidate[] {
  const lines = scanSourceLines(text);
  const out: SyllabusCandidate[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].raw;
    if (/^\s*#{1,6}\s/.test(raw)) continue; // 标题行不是事项
    const trimmed = raw.replace(LIST_MARKER_RE, '').trim();
    if (trimmed.length < 2) continue;
    // 只把显式待办作为通用入口，普通列表仍需命中原有的事项规则。
    // 两种顺序都接受：「任务：[ ] …」和「- [ ] 任务：…」。
    const prefix = TASK_LABEL_RE.exec(trimmed);
    const body = trimmed.slice(prefix?.[0].length ?? 0);
    const box = CHECKBOX_RE.exec(body);
    if (box && box[1] !== ' ') continue; // 已完成项即使写了「截止」也不重复加入
    const content = body.slice(box?.[0].length ?? 0);
    const labelAfterBox = box ? TASK_LABEL_RE.exec(content) : null;
    const title = content.slice(labelAfterBox?.[0].length ?? 0);
    if (!title) continue;
    const taskLabel = prefix?.[1] ?? labelAfterBox?.[1];
    const kind = taskLabel ?? (box ? '待办' : TASK_KINDS.find((t) => t.re.test(trimmed))?.kind);
    if (!kind) continue;
    const item = {
      candidateId: deterministicUuid(`${sourceDigest}:action:${i}`),
      title: title.slice(0, 200),
      lineNumber: i + 1,
      charPosition: lines[i].pos,
      excerpt: (box || taskLabel ? raw.trim() : trimmed).slice(0, 160),
      reason: box ? '清单里尚未勾选的事项' : taskLabel ? `标为「${taskLabel}」的事项` : `命中「${kind}」关键词的明确事项`,
      kind,
    };
    const dates = Array.from(trimmed.matchAll(DATE_RE), (m) => m[1]);
    const uniqueDates = Array.from(new Set(dates));
    // 歧义词/多日期优先：即使没有可解析日期，「下周/待定」这类模糊表述也算有歧义，
    // 不能静默降格成「未提供日期」。due_date 一律不补。
    if (AMBIGUOUS_RE.test(trimmed) || uniqueDates.length > 1) {
      out.push({
        ...item,
        dateStatus: 'ambiguous',
        dueDate: null,
        dateNote: '日期有歧义，未自动补齐',
      });
      if (out.length >= MAX_CANDIDATES) break;
      continue;
    }
    if (dates.length === 0) {
      out.push({
        ...item,
        dateStatus: 'missing',
        dueDate: null,
        dateNote: '未提供日期，未自动补齐',
      });
      if (out.length >= MAX_CANDIDATES) break;
      continue;
    }
    // 单一日期：核验日历合法性与日期用途。
    const dateStr = uniqueDates[0];
    if (!isValidCalendarDate(dateStr)) {
      out.push({
        ...item,
        dateStatus: 'invalid',
        dueDate: null,
        dateNote: `日期无效（${dateStr} 非合法日历日），未填入`,
      });
      if (out.length >= MAX_CANDIDATES) break;
      continue;
    }
    // 日期用途：只认日期紧邻前方的明确标签，不做整行关键词猜测。
    // 仅当标签明确是截止/提交语义才填 due_date；发布/开始语义判 not_due；
    // 用途未声明（如「期末考试：2026-12-20」）判 unspecified，保留原文供用户判断。
    const label = dateLabelOf(trimmed, trimmed.indexOf(dateStr));
    let dateStatus: SyllabusDateStatus;
    let dueDate: string | null;
    let dateNote: string;
    if (NON_DEADLINE_SUBMISSION_RE.test(label)) {
      // 「开始提交/开放提交/提交方式/说明」：日期是提交窗口开启或方式说明，不是截止日。
      dateStatus = 'not_due';
      dueDate = null;
      dateNote = `日期为提交开始/方式/说明（${dateStr}），非截止日，保留原文供判断`;
    } else if (DUE_RE.test(label)) {
      dateStatus = 'explicit';
      dueDate = dateStr;
      dateNote = `明确截止/提交日期 ${dateStr}`;
    } else if (NOT_DUE_RE.test(label)) {
      dateStatus = 'not_due';
      dueDate = null;
      dateNote = `日期为发布/开始日（${dateStr}），非截止日，未填入`;
    } else {
      dateStatus = 'unspecified';
      dueDate = null;
      dateNote = `日期用途未说明（${dateStr}），不自动当作截止日，保留原文供判断`;
    }
    out.push({
      ...item,
      dateStatus,
      dueDate,
      dateNote,
    });
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

function emptyImport(code?: string): SyllabusImportPlan {
  return {
    ok: false, code, sourceDigest: '', document: null, proposalRecords: [], events: [],
    candidates: [], idempotencyKey: '', fingerprint: '', command: SYLLABUS_COMMAND_IMPORT,
  };
}

/** 构造一次「选文件」对应的 document + 候选 + 事件；主进程用返回值做一次 commitDomain。 */
export function buildSyllabusImportPlan(input: SyllabusImportInput): SyllabusImportPlan {
  const format = String(input.format || '').toLowerCase().replace(/^\./, '');
  if (!SYLLABUS_SUPPORTED_FORMATS.includes(format)) {
    return emptyImport('ERR_SYLLABUS_FORMAT_UNSUPPORTED');
  }
  const text = String(input.text ?? '');
  if (text.trim().length === 0) return emptyImport('ERR_SYLLABUS_EMPTY');

  // 真实时间：调用方注入 importedAt（实际读取文件的时刻），不伪造、不派生。
  const importedAt = String(input.importedAt || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(importedAt)) {
    return emptyImport('ERR_SYLLABUS_TIME_INVALID');
  }

  const sourceDigest = sha256Text(text);
  const docId = deterministicUuid(`${sourceDigest}:document`);
  const docTime = importedAt;
  const structure = parseDocumentStructure(text, format);
  const contentHash = simpleHash(text);
  const candidates = extractCandidates(text, sourceDigest);
  const fileName = String(input.fileName || '安排表.md');
  const baseTitle = fileName.replace(/\.[^.]+$/, '').trim() || '安排表';
  const fileSize = Math.max(0, Math.trunc(Number(input.fileSize) || 0));

  const document: AnyObject = AnyObjectSchema.parse({
    id: docId,
    type: 'document',
    created_at: docTime,
    updated_at: docTime,
    source: 'tool',
    status: 'active',
    confidence: null,
    tags: ['syllabus-source'],
    title: baseTitle,
    content: text,
    source_type: 'imported',
    original_format: format,
    metadata: {
      source_digest: sourceDigest,
      source_version: SYLLABUS_SOURCE_VERSION,
      candidate_count: candidates.length,
      filename: fileName,
      // 落盘的候选不带 candidateId。候选确认后会成为 action.id；若把这个 UUID 存进
      // document.metadata（open-dict），单独擦除该行动会被判定 open_dict_contains_target
      // 而整单阻断。落盘只保留 lineNumber，读时用 source_digest + 行序重新派生同一个 ID。
      candidates: candidates.map((c) => ({
        title: c.title,
        dateStatus: c.dateStatus,
        dueDate: c.dueDate,
        dateNote: c.dateNote,
        lineNumber: c.lineNumber,
        charPosition: c.charPosition,
        excerpt: c.excerpt,
        reason: c.reason,
        kind: c.kind,
      })),
    },
    structure,
    file_size: fileSize,
    privacy_level: 'personal',
  });

  // document_imported 事件负载严格：仅 filename/format/file_size/content_hash/heading_count/paragraph_count。
  const docEvent = LedgerEventSchema.parse({
    id: deterministicUuid(`${sourceDigest}:event:document`),
    event_type: 'document_imported',
    object_id: docId,
    object_type: 'document',
    timestamp: docTime,
    actor: 'user',
    source: 'tool',
    payload: {
      filename: fileName.slice(0, 400),
      format,
      file_size: fileSize,
      content_hash: contentHash,
      heading_count: structure.headings.length,
      paragraph_count: structure.paragraphs.length,
    },
  });

  const proposalRecords: ProposalRecord[] = [];
  const events: LedgerEvent[] = [docEvent];

  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];
    const rationale = [
      `来源：${fileName}`,
      `位置：第 ${c.lineNumber} 行（字符偏移 ${c.charPosition}）`,
      `原文摘录：「${c.excerpt}」`,
      `提取理由：${c.reason}`,
      `日期状态：${c.dateStatus}（${c.dateNote}）`,
    ].join('；').slice(0, 4000);

    const proposedObject = ActionSchema.parse({
      id: c.candidateId,
      type: 'action',
      created_at: docTime,
      updated_at: docTime,
      source: 'ai-proposal',
      status: 'proposed',
      confidence: 0.7,
      tags: ['syllabus-candidate', `${SYLLABUS_TAG_PREFIX}${sourceDigest}`],
      title: c.title,
      description: rationale,
      due_date: c.dueDate,
      action_status: 'pending',
      execution_mode: 'self',
      action_kind: 'task',
      why_ref_ids: [docId],
    });

    const record = ProposalRecordSchema.parse({
      id: c.candidateId,
      type: 'proposal_record',
      record_domain: PROPOSAL_RECORD_DOMAIN,
      schema_version: PROPOSAL_RECORD_SCHEMA_VERSION,
      object_type: 'action',
      proposed_object: proposedObject,
      rationale,
      impact: 'medium',
      proposal_status: 'pending',
      triggered_by: docId,
      model_used: SYLLABUS_MODEL_USED,
      created_at: docTime,
      updated_at: docTime,
    });

    const proposalView = ProposalSchema.parse({
      id: c.candidateId,
      created_at: docTime,
      object_type: 'action',
      proposed_object: proposedObject,
      rationale,
      impact: 'medium',
      proposal_status: 'pending',
      triggered_by: docId,
      model_used: SYLLABUS_MODEL_USED,
    });

    // proposed 事件负载严格：仅 { proposal }。
    const proposedEvent = LedgerEventSchema.parse({
      id: deterministicUuid(`${sourceDigest}:event:proposed:${i}`),
      event_type: 'proposed',
      object_id: c.candidateId,
      object_type: 'action',
      timestamp: docTime,
      actor: 'ai',
      source: 'ai-proposal',
      payload: { proposal: proposalView },
      proposal_id: c.candidateId,
    });

    proposalRecords.push(record);
    events.push(proposedEvent);
  }

  return {
    ok: true,
    sourceDigest,
    document,
    proposalRecords,
    events,
    candidates,
    // 幂等键与指纹不得携带原始来源摘要：擦除后命令键会以墓碑形式长期留存在
    // storage-meta.json 的 idemErased 里，等于泄露已擦文档的内容摘要（卡 P0-4：
    // profile 原始文件不得残留 digest）。改用确定性文档 UUID（同内容 → 同 id，
    // 幂等语义不变），不再把原始 digest 写进命令键/指纹。
    idempotencyKey: `syllabus-import:${document.id}`,
    fingerprint: `syllabus-import:${document.id}`,
    command: SYLLABUS_COMMAND_IMPORT,
  };
}

/**
 * 只读投影：从权威候选桶 + 文档桶组装 UI 摘要。不下发原文/路径/内部对象。
 * 文档即使 status!=='active'（被软删/擦除失效）也保留展示，但 sourceActive=false。
 *
 * 候选身份不落盘：candidateId 由 source_digest + 行序重新派生（与导入时同一算法），
 * 这样 document.metadata 里不出现任何行动 UUID，单独擦除已确认的行动不会被
 * open-dict 阻断；同时旧数据（metadata.candidates 里带 candidateId）仍能正常读。
 */
export function projectSyllabusCandidates(
  records: ReadonlyArray<Record<string, unknown>>,
  documents: ReadonlyArray<Record<string, unknown>>,
): SyllabusCandidateView[] {
  const recById = new Map<string, Record<string, unknown>>();
  for (const r of records) {
    if (r && r.model_used === SYLLABUS_MODEL_USED && typeof r.id === 'string') {
      recById.set(r.id, r);
    }
  }
  const docs = documents
    .filter((d) => d && d.type === 'document'
      && d.metadata && typeof d.metadata === 'object'
      && (d.metadata as Record<string, unknown>).source_version === SYLLABUS_SOURCE_VERSION
      && Array.isArray((d.metadata as Record<string, unknown>).candidates))
    .slice()
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))
      || String(a.id).localeCompare(String(b.id)));
  const out: SyllabusCandidateView[] = [];
  for (const d of docs) {
    const meta = d.metadata as Record<string, unknown>;
    const list = meta.candidates as SyllabusCandidate[];
    const sourceActive = d.status === 'active';
    const digest = typeof meta.source_digest === 'string' ? meta.source_digest : '';
    for (const c of list) {
      // 兼容两种落盘形态：新数据不带 candidateId（按行序派生），旧数据自带 candidateId。
      const lineIndex = typeof c.lineNumber === 'number' ? c.lineNumber - 1 : -1;
      const candidateId = typeof c.candidateId === 'string' && c.candidateId
        ? c.candidateId
        : (digest && lineIndex >= 0 ? deterministicUuid(`${digest}:action:${lineIndex}`) : '');
      if (!candidateId) continue;
      const rec = recById.get(candidateId);
      const status = rec && typeof rec.proposal_status === 'string' ? rec.proposal_status : 'missing';
      out.push({
        ...c,
        candidateId,
        status,
        confirmed: status === 'confirmed',
        sourceActive,
        sourceDocumentId: String(d.id ?? ''),
        sourceFileName: typeof meta.filename === 'string'
          ? meta.filename
          : (typeof d.title === 'string' ? d.title : '安排表'),
        sourceDigest: digest,
      });
    }
  }
  return out;
}

function failConfirm(code: string): SyllabusConfirmPlan {
  return {
    ok: false, code, alreadyConfirmed: false, action: null, proposalRecords: [], events: [],
    idempotencyKey: '', fingerprint: '', command: SYLLABUS_COMMAND_CONFIRM,
  };
}

/**
 * 构造一次「确认候选」对应的 active action + confirmed 候选 + confirmed 事件。
 * 来源失效（不存在/非 active/绑定不一致/原文版本变更）一律 ERR_SYLLABUS_SOURCE_INVALID，绝不落 Action。
 */
export function buildSyllabusConfirmPlan(
  record: ProposalRecord | null | undefined,
  document: Record<string, unknown> | null | undefined,
  at: string,
): SyllabusConfirmPlan {
  if (!record || record.model_used !== SYLLABUS_MODEL_USED) {
    return failConfirm('ERR_SYLLABUS_CANDIDATE_MISSING');
  }
  const idempotencyKey = `syllabus-confirm:${record.id}`;
  const fingerprint = checksumOf({ candidateId: record.id, proposed_object: record.proposed_object });

  if (record.proposal_status === 'confirmed') {
    return {
      ok: true, alreadyConfirmed: true, action: null, proposalRecords: [], events: [],
      idempotencyKey, fingerprint, command: SYLLABUS_COMMAND_CONFIRM,
    };
  }
  if (record.proposal_status !== 'pending') return failConfirm('ERR_SYLLABUS_CANDIDATE_MISSING');

  const proposed = record.proposed_object as Record<string, unknown>;
  const tags: unknown[] = Array.isArray(proposed.tags) ? proposed.tags : [];
  const whyRefs: unknown[] = Array.isArray(proposed.why_ref_ids) ? proposed.why_ref_ids : [];

  if (!document || document.type !== 'document' || document.status !== 'active') {
    return failConfirm('ERR_SYLLABUS_SOURCE_INVALID');
  }
  if (record.triggered_by !== document.id) return failConfirm('ERR_SYLLABUS_SOURCE_INVALID');

  // 来源版本绑定：重算正文哈希，验证候选仍属于当前原文版本。
  // 不能只比 metadata.source_digest——正文改版后 metadata 不变，旧候选会静默通过。
  const actualDigest = sha256Text(String(document.content ?? ''));
  if (!actualDigest || !tags.includes(`${SYLLABUS_TAG_PREFIX}${actualDigest}`)) {
    return failConfirm('ERR_SYLLABUS_SOURCE_INVALID');
  }
  if (!whyRefs.includes(document.id)) return failConfirm('ERR_SYLLABUS_SOURCE_INVALID');

  const action: AnyObject = ActionSchema.parse({
    ...proposed,
    created_at: at,
    updated_at: at,
    status: 'active',
  });

  const confirmedRecord = transitionProposalRecord(record, 'confirmed', at);

  // confirmed 事件负载严格：仅 { proposal_id, object }。
  const confirmedEvent = LedgerEventSchema.parse({
    id: deterministicUuid(`${record.id}:event:confirmed`),
    event_type: 'confirmed',
    object_id: action.id,
    object_type: 'action',
    timestamp: at,
    actor: 'user',
    source: 'ai-proposal',
    payload: { proposal_id: record.id, object: action },
    proposal_id: record.id,
  });

  return {
    ok: true,
    alreadyConfirmed: false,
    action,
    proposalRecords: [confirmedRecord],
    events: [confirmedEvent],
    idempotencyKey,
    fingerprint,
    command: SYLLABUS_COMMAND_CONFIRM,
  };
}

/** 内部失效夹具：把来源文档软删（status='deleted'），使确认门判定来源失效。 */
export function buildSyllabusSourceInvalidation(
  document: Record<string, unknown>,
  at: string,
): AnyObject {
  return AnyObjectSchema.parse({ ...document, status: 'deleted', updated_at: at });
}
