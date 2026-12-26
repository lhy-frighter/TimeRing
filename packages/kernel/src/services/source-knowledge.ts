/**
 * M4 步 1.2：来源原文 → 带出处的原子知识点（K1 最小投影，只读）。
 *
 * 纪律：
 * - 本模块零 IO、零 fs、零写口：知识点在读取时从已落盘的来源文档正文派生，
 *   不落盘、不进新桶、不改擦除契约、不动 ProposalRecord 字段。
 *   同一来源同一版本重复读取得到同一组确定性身份，因此不会制造第二份权威事实。
 * - 只做规则选条（要求/原则/方法/步骤/注意/前提/做法），不改写原文、
 *   不替用户下结论（宪法 #3/#7）：知识点正文就是材料原句。
 * - 身份确定性：knowledgeId = deterministicUuid(`${digest}:knowledge:${lineIndex}`)，
 *   与大纲候选同一套派生算法；行号与字符偏移与大纲候选一致，便于互相回指。
 * - 存续范围：投影只在本次读取内存在。把它升级成权威对象需要新的写入口与
 *   擦除/导出覆盖，属独立设计边界，本片不做。
 */
import { sha256Text } from '../storage/receipt';
import { deterministicUuid, scanSourceLines } from './syllabus-candidates';

export const KNOWLEDGE_SOURCE_VERSION = 'source-knowledge-v1';
export const KNOWLEDGE_MAX_POINTS = 20;

/** 只认「明确写在材料里的要求/原则/方法」这类可复用的原子知识。 */
const REQUIREMENT_RE = /^\s*(?:要求|原则|方法|步骤|注意|前提|做法)\s*[：:]\s*(.+)$/;
const HEADING_RE = /^\s*#{1,6}\s+/;

/** 鐢辨潗鏂欏紩瀵煎瓧鎺ㄥ鐭ヨ瘑绫诲瀷锛堜笉鏀瑰啓鍘熸枡锛屽彧渚涖€屼簩娆′繚瀛樻垚 K3 鏃舵「锛夈 */
const KIND_BY_LEAD: Record<string, string> = {
  '方法': 'method',
  '步骤': 'method',
  '做法': 'method',
  '原则': 'concept',
  '注意': 'concept',
  '要求': 'fact',
  '前提': 'fact',
};

function kindForLead(rawLine: string): string {
  const lead = String(rawLine || '').trim().split(/[：:]/)[0].trim();
  return KIND_BY_LEAD[lead] ?? 'concept';
}

export interface KnowledgePointView {
  knowledgeId: string;
  /** 鐭ヨ瘑绫诲瀷锛堢敤鏉愭枡閲岀殑寮曞鍐欎-sign娆℃帹瀵硷紝渚涖€屼簩娆′繚瀛樻垚 K3 鏃舵」锛変
   * 鏂规硶/姝ラ/鍋氭硶鈫抦ethod锛涘師鍒?娉ㄦ剰鈫抍oncept锛涜姹?鍓嶆彁鈫抐act銆? */
  kind: string;
  /** 材料原句（不改写）。 */
  content: string;
  /** 1-based 行号。 */
  lineNumber: number;
  /** 该行在正文中的字符偏移（与任务候选同一套扫描算法，CRLF 安全）。 */
  charPosition: number;
  /** 该行所属段落序号（按空行分段），用于回指结构。 */
  paragraphIndex: number;
  excerpt: string;
  reason: string;
  sourceDocumentId: string;
  sourceFileName: string;
  sourceDigest: string;
  sourceActive: boolean;
}

/** 同源任务候选的回指引用（同一份来源材料里的行动候选）。 */
export interface SameSourceCandidateRef {
  candidateId: string;
  title: string;
  lineNumber: number;
}

/**
 * 显式的「知识点 ↔ 任务候选」同源关系记录。
 *
 * 依据只有一种：两者出自同一份来源材料（同源证据）。
 * 不用「行号相邻/行号大小」冒充派生关系——材料里没有写「这条要求产生了那条任务」，
 * 投影就不能替用户下这个结论（宪法 #3/#7）。
 */
export interface KnowledgeTaskRelation {
  knowledgeId: string;
  candidateId: string;
  basis: 'same_source';
}

/** 一段材料 + 它的知识点 + 同源任务候选 + 显式同源关系，构成「知识点 → 任务」这条链。 */
export interface KnowledgeChainView {
  sourceDocumentId: string;
  sourceFileName: string;
  sourceDigest: string;
  sourceActive: boolean;
  points: KnowledgePointView[];
  /** 同源任务候选（同一份来源材料的行动候选），带 id 便于回指。 */
  candidates: SameSourceCandidateRef[];
  /** 显式同源关系记录。 */
  relations: KnowledgeTaskRelation[];
}

/** 段落序号：取最后一个起点不超过该字符偏移的段落；无结构时回落到 0。 */
function paragraphIndexOf(structure: unknown, charPosition: number): number {
  const paragraphs = (structure && typeof structure === 'object'
    ? (structure as Record<string, unknown>).paragraphs
    : null);
  if (!Array.isArray(paragraphs) || paragraphs.length === 0) return 0;
  let idx = 0;
  for (const p of paragraphs) {
    if (!p || typeof p !== 'object') continue;
    const rec = p as Record<string, unknown>;
    const pos = typeof rec.position === 'number' ? rec.position : -1;
    const index = typeof rec.index === 'number' ? rec.index : idx;
    if (pos >= 0 && pos <= charPosition) idx = index;
  }
  return idx;
}

/**
 * 从来源正文派生原子知识点（纯函数，零写入）。
 * 同一正文 + 同一行序 ⇒ 同一组 knowledgeId。
 *
 * 行扫描复用 `scanSourceLines`（与任务候选同一实现），保证知识点与任务候选
 * 对同一行的行号、字符偏移完全一致——包括 CRLF 文件，不会从第二行起漂移。
 */
export function extractKnowledgePoints(
  text: string,
  sourceDigest: string,
  sourceDocumentId: string,
  sourceFileName: string,
  structure?: unknown,
  sourceActive = true,
): KnowledgePointView[] {
  const lines = scanSourceLines(text);
  const out: KnowledgePointView[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (out.length >= KNOWLEDGE_MAX_POINTS) break;
    const raw = lines[i].raw;
    const at = lines[i].pos;
    if (HEADING_RE.test(raw)) continue;
    const m = REQUIREMENT_RE.exec(raw);
    if (!m) continue;
    const body = String(m[1] || '').trim();
    if (!body) continue;
    out.push({
      knowledgeId: deterministicUuid(`${sourceDigest}:knowledge:${i}`),
      content: body,
      kind: kindForLead(raw),
      lineNumber: i + 1,
      charPosition: at,
      paragraphIndex: paragraphIndexOf(structure, at),
      excerpt: raw.trim().slice(0, 400),
      reason: '材料里明确写出的要求/原则，可作为之后做同类任务时的判断依据。',
      sourceDocumentId,
      sourceFileName,
      sourceDigest,
      sourceActive,
    });
  }
  return out;
}

function metaOf(doc: Record<string, unknown>): Record<string, unknown> {
  return (doc.metadata && typeof doc.metadata === 'object')
    ? doc.metadata as Record<string, unknown>
    : {};
}

/**
 * 只读投影：为每份来源材料组装「知识点 + 同源任务候选 + 显式同源关系」这条链。
 * 任务候选引用来自既有大纲候选投影，不在本模块重新解析候选规则。
 */
export function projectKnowledgeChains(
  documents: ReadonlyArray<Record<string, unknown>>,
  candidatesByDocument: ReadonlyMap<string, SameSourceCandidateRef[]>,
): KnowledgeChainView[] {
  const out: KnowledgeChainView[] = [];
  const docs = documents
    .filter((d) => d && d.type === 'document' && typeof d.content === 'string' && d.content.trim().length > 0)
    .slice()
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))
      || String(a.id).localeCompare(String(b.id)));
  for (const d of docs) {
    const meta = metaOf(d);
    const text = String(d.content ?? '');
    const digest = typeof meta.source_digest === 'string' ? meta.source_digest : sha256Text(text);
    const fileName = typeof meta.filename === 'string'
      ? meta.filename
      : (typeof d.title === 'string' ? d.title : '来源材料');
    const docId = String(d.id ?? '');
    const points = extractKnowledgePoints(
      text, digest, docId, fileName, d.structure, d.status === 'active',
    );
    if (points.length === 0) continue;
    const candidates = (candidatesByDocument.get(docId) ?? [])
      .filter((c) => c && typeof c.candidateId === 'string' && c.candidateId.length > 0);
    // 显式记录同源关系：依据是「同一份来源材料」，不做行号推导。
    const relations: KnowledgeTaskRelation[] = [];
    for (const p of points) {
      for (const c of candidates) {
        relations.push({ knowledgeId: p.knowledgeId, candidateId: c.candidateId, basis: 'same_source' });
      }
    }
    out.push({
      sourceDocumentId: docId,
      sourceFileName: fileName,
      sourceDigest: digest,
      sourceActive: d.status === 'active',
      points,
      candidates,
      relations,
    });
  }
  return out;
}
