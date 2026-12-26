/**
 * 全局搜索索引（S1）
 *
 * 设计前提（不是选择，是约束）：
 * - kernel 的读 API 只有 `queryContext/queryWorkspace/queryGovernance/listDocuments`，
 *   `ObjectQuery` 只有 type/status/source/tags/limit/offset —— 没有文本条件。
 *   所以全文检索只能在 renderer 内存里自建，不能指望后端。
 * - 索引不落盘、不进 localStorage：它只是「当前会话里这些对象的另一种读法」。
 *   落盘会制造第二份真相，且擦除请求无法穿透它。
 * - 索引随 kernel `version` 重建。version 是提交后自增的信号，等于「数据变了」。
 *
 * 分词策略：
 * - 中文没有空格，用**字 bigram**（「复习」「习计」「计划」），不引第三方分词库。
 *   单字查询退化为单字索引；两字以上查询靠 bigram 命中，召回够用且没有词表依赖。
 * - 拉丁与数字按 `[a-z0-9_]+` 小写化。
 */
import type { AnyObject, Kernel } from '@growth-partner/kernel';
import type { PageKey } from '../components/Sidebar';

export type SearchGroup =
  | 'knowledge'
  | 'action'
  | 'commitment'
  | 'question'
  | 'record'
  | 'document'
  | 'conversation';

export const SEARCH_GROUP_LABELS: Record<SearchGroup, string> = {
  knowledge: '知识',
  action: '行动',
  commitment: '承诺',
  question: '问题',
  record: '记录',
  document: '资料',
  conversation: '对话',
};

/** 结果要能跳转：page 是落地页，open 是页面内要打开的具体对象。 */
export interface SearchDoc {
  id: string;
  type: string;
  group: SearchGroup;
  title: string;
  body: string;
  tags: string[];
  updated_at: string | null;
  page: PageKey;
  /** 页面内定位参数：工作台/场景实例/对话线程 */
  open?: { kind: 'workbench' | 'scene' | 'thread'; id: string };
}

export interface SearchHit {
  doc: SearchDoc;
  score: number;
}

export interface SearchResultGroup {
  group: SearchGroup;
  total: number;
  hits: SearchHit[];
}

interface Posting {
  docIndex: number;
  weight: number;
}

export interface SearchIndex {
  docs: SearchDoc[];
  /** token → 倒排表 */
  postings: Map<string, Posting[]>;
}

/** 标题权重 3 / 标签 2 / 正文 1 —— 找东西时人先想标题，再想标签，最后才回忆正文原话。 */
const W_TITLE = 3;
const W_TAG = 2;
const W_BODY = 1;

const CJK_RUN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]+/g;
const LATIN_RE = /[a-z0-9_]+/g;

/**
 * 分词。中文按 bigram，拉丁按词。
 * 单字中文（如「书」）也保留，否则一字查询永远搜不到东西。
 */
export function tokenize(text: string): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  const out: string[] = [];

  const cjkRuns = lower.match(CJK_RUN_RE) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      out.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) out.push(run.slice(i, i + 2));
    // 单字也进索引，让「书」这类一字查询有命中
    for (const ch of run) out.push(ch);
  }

  const latin = lower.match(LATIN_RE) ?? [];
  for (const w of latin) {
    if (w.length >= 2) out.push(w);
  }
  return out;
}

/** 把任意对象压成可搜索的文本面：标题、正文、标签。 */
function flatten(obj: AnyObject): { title: string; body: string; tags: string[] } {
  const o = obj as unknown as Record<string, unknown>;
  const pick = (k: string): string => (typeof o[k] === 'string' ? (o[k] as string) : '');

  const title =
    pick('title') ||
    pick('name') ||
    pick('content').slice(0, 60) ||
    pick('question') ||
    pick('dimension') ||
    '';

  const bodyParts = [
    pick('content'),
    pick('description'),
    pick('rationale'),
    pick('summary'),
    pick('result_note'),
    pick('practice_result'),
    pick('applicable_context'),
    pick('limitations'),
    pick('applicability'),
    pick('excerpt'),
    pick('text'),
  ].filter(Boolean);

  const rawTags = Array.isArray(o.tags) ? (o.tags as unknown[]) : [];
  const tags = rawTags.filter((t): t is string => typeof t === 'string');

  return { title, body: bodyParts.join('\n'), tags };
}

const TYPE_GROUP: Record<string, SearchGroup> = {
  knowledge_unit: 'knowledge',
  knowledge_collection: 'knowledge',
  knowledge_practice: 'knowledge',
  action: 'action',
  commitment: 'commitment',
  question: 'question',
  conversation_thread: 'conversation',
  document: 'document',
  source_evidence: 'document',
};

const TYPE_PAGE: Record<string, PageKey> = {
  knowledge_unit: 'knowledge',
  knowledge_collection: 'knowledge',
  knowledge_practice: 'knowledge',
  document: 'knowledge',
  source_evidence: 'knowledge',
  conversation_thread: 'chat',
  context_input: 'chat',
};

/** 这些类型不进索引：治理对象是内部账本，检索它们没有用户体验上的意义。 */
const SKIP_TYPES = new Set(['erasure_request', 'migration_ledger', 'source_authorization', 'message', 'conversation_turn', 'proposal_record']);

function groupOf(type: string): SearchGroup {
  return TYPE_GROUP[type] ?? 'record';
}

/**
 * 建索引。开销是一次线性扫描 + 倒排；在本项目的量级（几千对象）里是毫秒级，
 * 所以直接放在 useMemo 里，不做增量维护——增量维护是第二套状态，容易和 kernel 不同步。
 */
export function buildIndex(kernel: Pick<Kernel, 'queryContext' | 'queryWorkspace' | 'listDocuments'>): SearchIndex {
  const seen = new Set<string>();
  const all: AnyObject[] = [];

  const push = (objs: AnyObject[]) => {
    for (const obj of objs) {
      if (!obj || typeof obj.id !== 'string') continue;
      if (seen.has(obj.id)) continue;
      if (SKIP_TYPES.has(obj.type)) continue;
      if (obj.status === 'deleted') continue;
      seen.add(obj.id);
      all.push(obj);
    }
  };

  try { push(kernel.queryContext()); } catch { /* 读取失败不阻断搜索：其余来源仍然可用 */ }
  try { push(kernel.queryWorkspace()); } catch { /* 同上 */ }
  try { push(kernel.listDocuments()); } catch { /* 同上 */ }

  const docs: SearchDoc[] = [];
  const postings = new Map<string, Posting[]>();

  const addPosting = (token: string, docIndex: number, weight: number) => {
    const list = postings.get(token);
    if (list) {
      const existing = list.find((p) => p.docIndex === docIndex);
      if (existing) { existing.weight = Math.max(existing.weight, weight); return; }
      list.push({ docIndex, weight });
    } else {
      postings.set(token, [{ docIndex, weight }]);
    }
  };

  for (const obj of all) {
    const { title, body, tags } = flatten(obj);
    const doc: SearchDoc = {
      id: obj.id,
      type: obj.type,
      group: groupOf(obj.type),
      title: title || '(未命名)',
      body,
      tags,
      updated_at: typeof obj.updated_at === 'string' ? obj.updated_at : null,
      page: TYPE_PAGE[obj.type] ?? 'workspace',
    };
    if (obj.type === 'conversation_thread') {
      doc.open = { kind: 'thread', id: obj.id };
    }
    const docIndex = docs.length;
    docs.push(doc);

    for (const t of tokenize(title)) addPosting(t, docIndex, W_TITLE);
    for (const tag of tags) for (const t of tokenize(tag)) addPosting(t, docIndex, W_TAG);
    for (const t of tokenize(body)) addPosting(t, docIndex, W_BODY);
  }

  return { docs, postings };
}

export interface SearchOptions {
  /** 每组最多返回几条（默认 5） */
  perGroup?: number;
  /** 总上限（默认 40） */
  maxTotal?: number;
}

/**
 * 查询。空查询返回空数组——搜索框不承担「浏览全部」的职责。
 *
 * 打分：每个查询 token 命中累加权重；标题全等额外加分（人最常按名字找东西）。
 */
export function search(index: SearchIndex, query: string, opts: SearchOptions = {}): SearchResultGroup[] {
  const q = query.trim();
  if (!q) return [];
  const perGroup = opts.perGroup ?? 5;
  const maxTotal = opts.maxTotal ?? 40;

  const qTokens = Array.from(new Set(tokenize(q)));
  if (qTokens.length === 0) return [];

  const scores = new Map<number, number>();
  for (const token of qTokens) {
    const list = index.postings.get(token);
    if (!list) continue;
    for (const p of list) {
      scores.set(p.docIndex, (scores.get(p.docIndex) ?? 0) + p.weight);
    }
  }

  const qLower = q.toLowerCase();
  const ranked: SearchHit[] = [];
  for (const [docIndex, score] of scores) {
    const doc = index.docs[docIndex];
    if (!doc) continue;
    let final = score;
    const titleLower = doc.title.toLowerCase();
    if (titleLower === qLower) final += 20;
    else if (titleLower.startsWith(qLower)) final += 8;
    else if (titleLower.includes(qLower)) final += 4;
    ranked.push({ doc, score: final });
  }

  ranked.sort((a, b) => b.score - a.score || (b.doc.updated_at ?? '').localeCompare(a.doc.updated_at ?? ''));

  const grouped = new Map<SearchGroup, SearchHit[]>();
  const totals = new Map<SearchGroup, number>();
  for (const hit of ranked) {
    totals.set(hit.doc.group, (totals.get(hit.doc.group) ?? 0) + 1);
    const bucket = grouped.get(hit.doc.group);
    if (bucket) {
      if (bucket.length < perGroup) bucket.push(hit);
    } else {
      grouped.set(hit.doc.group, [hit]);
    }
  }

  // 组顺序固定：知识 → 行动 → 承诺 → 问题 → 记录 → 资料 → 对话
  const order: SearchGroup[] = ['knowledge', 'action', 'commitment', 'question', 'record', 'document', 'conversation'];
  const result: SearchResultGroup[] = [];
  let emitted = 0;
  for (const group of order) {
    const hits = grouped.get(group);
    if (!hits || hits.length === 0) continue;
    const room = maxTotal - emitted;
    if (room <= 0) break;
    const slice = hits.slice(0, room);
    emitted += slice.length;
    result.push({ group, total: totals.get(group) ?? slice.length, hits: slice });
  }
  return result;
}

export function countHits(groups: SearchResultGroup[]): number {
  return groups.reduce((sum, g) => sum + g.total, 0);
}
