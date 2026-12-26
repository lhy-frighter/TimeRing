/**
 * CandidateEnvelope —— M2C·C1 统一"AI 候选信封"。
 *
 * 设计原则（M2C-PLAN v2 C1）：
 *  - 任何模型生成、要进入界面/存储的非纯聊天产物（差距候选、机会候选、行动步骤候选、认识候选…）
 *    都必须包成 CandidateEnvelope，不允许把模型文本直接塞进页面 state 就当结论。
 *  - 信封承载：来源引用、实际使用的上下文、事实/推断分界、模型与契约版本、生命周期状态、用户确认记录。
 *  - 本期复用既有 proposal/candidate 存储承载，不新增正式数据库表（M4 才随 opportunity 原子落地）。
 *  - AI 产出永远是"待确认候选"：只有用户显式接受/修改后才可能进入内核；拒绝/过期可追溯。
 */
import type { ContextUsage } from './context-budget';

/** 候选类型（可扩展，但不得用它给用户打成长分） */
export type CandidateType =
  | 'gap' // 差距原因候选（C3）
  | 'opportunity' // 成长机会候选（C4）
  | 'integration' // 整合推荐（C4b）
  | 'adjacent-break' // 相邻破壁（后续）
  | 'action-step' // 行动步骤候选（C5 协作）
  | 'insight' // 认识候选
  | (string & {});

export type CandidateState = 'pending' | 'accepted' | 'modified' | 'rejected' | 'expired';

/** 固定标注：所有候选都带「AI 联想」，与用户自己写的内容区分 */
export const AI_CANDIDATE_LABEL = 'AI 联想';
/** 提示词/信封契约版本，模型输出口径变化时递增，便于追溯复现 */
export const PROMPT_CONTRACT_VERSION = 'c1-v1';

export interface SourceRef {
  object_id: string;
  object_type?: string;
  /** 段/块/线程内定位，可点回来源 */
  locator?: string;
  title?: string;
}

export interface FactVsInference {
  /** 原始事实（来自用户记录/原文，不是模型推断） */
  facts: string[];
  /** AI 推断（假设式，需用户判断） */
  inferences: string[];
}

export interface CandidateConfirmation {
  decided: boolean;
  decided_at?: string;
  /** 用户是否在接受时改过内容 */
  modified?: boolean;
  decision?: Exclude<CandidateState, 'pending'>;
}

export interface CandidateEnvelope<T = unknown> {
  id: string;
  candidate_type: CandidateType;
  ai_label: typeof AI_CANDIDATE_LABEL;
  /** 假设式措辞标记（候选不允许下断言） */
  wording: 'hypothetical';
  source_refs: SourceRef[];
  context_used: ContextUsage;
  fact_vs_inference: FactVsInference;
  /** 已过 zod 的模型具体产物 */
  payload: T;
  /** 实际模型名；规则兜底为 null */
  model: string | null;
  prompt_contract_version: string;
  created_at: string;
  expires_at: string | null;
  state: CandidateState;
  confirmation: CandidateConfirmation | null;
  /** 是否允许再次出现（为 M4 同簇抑制预留；本期只记当次选择） */
  allow_reappear: boolean;
}

export interface CreateEnvelopeInput<T> {
  candidate_type: CandidateType;
  source_refs?: SourceRef[];
  context_used: ContextUsage;
  fact_vs_inference?: FactVsInference;
  payload: T;
  model?: string | null;
  /** 有效期毫秒；不给则不过期（机会类建议给） */
  expires_in_ms?: number;
  allow_reappear?: boolean;
  now?: Date;
}

function iso(d: Date): string {
  return d.toISOString();
}

/** 创建一个 pending 候选信封；必填缺失即抛错（不允许造一个来源不明的候选） */
export function createCandidateEnvelope<T>(input: CreateEnvelopeInput<T>): CandidateEnvelope<T> {
  if (!input.candidate_type) throw new Error('候选信封缺少 candidate_type');
  if (!input.context_used) throw new Error('候选信封缺少 context_used（上下文使用记录）');
  if (input.payload === undefined || input.payload === null) {
    throw new Error('候选信封缺少 payload（模型产物）');
  }
  const now = input.now ?? new Date();
  return {
    id: crypto.randomUUID(),
    candidate_type: input.candidate_type,
    ai_label: AI_CANDIDATE_LABEL,
    wording: 'hypothetical',
    source_refs: input.source_refs ?? [],
    context_used: input.context_used,
    fact_vs_inference: input.fact_vs_inference ?? { facts: [], inferences: [] },
    payload: input.payload,
    model: input.model ?? null,
    prompt_contract_version: PROMPT_CONTRACT_VERSION,
    created_at: iso(now),
    expires_at: input.expires_in_ms ? iso(new Date(now.getTime() + input.expires_in_ms)) : null,
    state: 'pending',
    confirmation: null,
    allow_reappear: input.allow_reappear ?? true,
  };
}

/** 用户裁决：接受 / 改后接受 / 拒绝 / 标记过期；返回新信封（不可变更新） */
export function decideCandidate<T>(
  env: CandidateEnvelope<T>,
  decision: Exclude<CandidateState, 'pending'>,
  opts: { modifiedPayload?: T; now?: Date } = {},
): CandidateEnvelope<T> {
  const now = opts.now ?? new Date();
  const next: CandidateEnvelope<T> = {
    ...env,
    state: decision,
    confirmation: {
      decided: true,
      decided_at: iso(now),
      modified: decision === 'modified' || opts.modifiedPayload !== undefined,
      decision,
    },
  };
  if (opts.modifiedPayload !== undefined) next.payload = opts.modifiedPayload;
  if (decision === 'rejected') next.allow_reappear = false;
  return next;
}

export function isExpiredCandidate(env: CandidateEnvelope, now: Date = new Date()): boolean {
  return !!env.expires_at && new Date(env.expires_at).getTime() < now.getTime();
}

/** 把仍 pending 且已过期的候选标为 expired（不可变） */
export function expireIfDue<T>(env: CandidateEnvelope<T>, now: Date = new Date()): CandidateEnvelope<T> {
  if (env.state === 'pending' && isExpiredCandidate(env, now)) {
    return decideCandidate(env, 'expired', { now });
  }
  return env;
}

export function isCandidateEnvelope(x: unknown): x is CandidateEnvelope {
  if (!x || typeof x !== 'object') return false;
  const o = x as Record<string, unknown>;
  return (
    typeof o.id === 'string' &&
    o.ai_label === AI_CANDIDATE_LABEL &&
    typeof o.candidate_type === 'string' &&
    o.context_used !== undefined &&
    typeof o.created_at === 'string' &&
    typeof o.state === 'string'
  );
}

/* ── 假设式措辞：禁用"替用户下断言"的指令性表达 ─────────────── */

/** 指令性/断言式措辞（AI 不该这样对用户说话） */
const DIRECTIVE_PATTERNS: RegExp[] = [
  /你应该/,
  /你必须/,
  /你就得/,
  /你一定要/,
  /你就是[^，。？?]*/, // 如"你就是能力不够"
  /系统判断你/,
  /我判断你适合/,
  /毫无疑问/,
  /肯定是你/,
];

/** 返回文本中命中的指令性片段（空数组=措辞干净） */
export function findDirectivePhrases(text: string): string[] {
  if (!text) return [];
  const hits: string[] = [];
  for (const re of DIRECTIVE_PATTERNS) {
    const m = text.match(re);
    if (m) hits.push(m[0]);
  }
  return hits;
}

/** 是否符合假设式措辞要求（无指令性断言） */
export function isHypothetical(text: string): boolean {
  return findDirectivePhrases(text).length === 0;
}

/**
 * 轻量把句首指令式改成假设式（只做保守替换，不改变事实信息）。
 * 主要用于兜底；根本手段是提示词约束 + 不把未过检的文本当结论。
 */
export function toHypothetical(text: string): string {
  if (!text) return text;
  return text
    .replace(/你应该/g, '这可能需要')
    .replace(/你必须/g, '或许可以')
    .replace(/你就得/g, '也许可以')
    .replace(/你一定要/g, '或许值得')
    .replace(/毫无疑问，?/g, '目前看，')
    .replace(/系统判断你/g, '目前有一些迹象显示你可能')
    .replace(/我判断你适合/g, '这或许可能适合');
}
