/**
 * model-history — 个人认识（model）的版本链视图（纯函数，零 IO）。
 *
 * 依据 docs/PERSONAL-MODEL-CONTRACT.md §3：成长页必须让用户看见
 * 「当前认识是什么 / 适用范围 / 支持证据 / 反证或不确定性 / 当前版本与历史」，
 * 并沿 previous_version_id 回溯。本模块只做「把对象列表整理成版本链」这件事，
 * 不读盘、不判断活体（证据活体由页面按 kernel.readContext 现查）。
 *
 * 重要约定：
 * - 同一 dimension 只应有一个非 superseded 版本（内核 buildConfirmWeeklyProposal 保证）；
 *   若历史档案里出现多个（旧档异常），current 取 version 最大者，其余仍列在 versions 里，
 *   由界面如实展示而不是静默隐藏。
 * - 旧档案缺 scope / counter_evidence_ids 时如实返回 null / 空数组，不做推测填充。
 */
import type { AnyObject } from '../schema/objects';

/** 一条认识的只读视图（不含任何派生的「评分」或「结论」）。 */
export interface PersonalModelEntry {
  id: string;
  dimension: string;
  content: string;
  /** 适用范围原文；null 表示通用（所有条件都适用）。 */
  scope: string | null;
  version: number;
  model_status: 'hypothesis' | 'accepted' | 'challenged' | 'superseded';
  previous_version_id: string | null;
  supporting_evidence_ids: string[];
  counter_evidence_ids: string[];
  created_at: string;
  updated_at: string;
}

/** 一个维度的版本链：current 可为 null（该维度当前无有效版本，全部被取代）。 */
export interface PersonalModelChain {
  dimension: string;
  current: PersonalModelEntry | null;
  /** 按 version 降序（最新在前），含 current。 */
  versions: PersonalModelEntry[];
}

const MODEL_STATUSES = ['hypothesis', 'accepted', 'challenged', 'superseded'] as const;

function asStatus(raw: unknown): PersonalModelEntry['model_status'] {
  const v = String(raw ?? '');
  return (MODEL_STATUSES as readonly string[]).includes(v)
    ? (v as PersonalModelEntry['model_status'])
    : 'hypothesis';
}

/** 把一个 model 对象转成只读视图；非 model 返回 null。 */
export function personalModelEntryOf(obj: AnyObject | null | undefined): PersonalModelEntry | null {
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as unknown as Record<string, unknown>;
  if (o.type !== 'model') return null;
  const scope = o.scope === null || o.scope === undefined || String(o.scope).trim() === ''
    ? null
    : String(o.scope);
  return {
    id: String(o.id),
    dimension: String(o.dimension ?? ''),
    content: String(o.content ?? ''),
    scope,
    version: Number.isInteger(o.version) ? Number(o.version) : 1,
    model_status: asStatus(o.model_status),
    previous_version_id: o.previous_version_id ? String(o.previous_version_id) : null,
    supporting_evidence_ids: Array.isArray(o.supporting_evidence_ids)
      ? o.supporting_evidence_ids.map(String)
      : [],
    counter_evidence_ids: Array.isArray(o.counter_evidence_ids) ? o.counter_evidence_ids.map(String) : [],
    created_at: String(o.created_at ?? ''),
    updated_at: String(o.updated_at ?? ''),
  };
}

/**
 * 把一组 model 对象整理成按 dimension 分组的版本链。
 * - 只收 status='active' 的（被擦除/归档的不进视图，与 queryContext 口径一致）；
 * - 链按 dimension 字典序；versions 按 version 降序、同 version 用 id 决胜（稳定排序）。
 */
export function buildPersonalModelChains(objects: readonly AnyObject[]): PersonalModelChain[] {
  const byDimension = new Map<string, PersonalModelEntry[]>();
  for (const obj of objects) {
    const entry = personalModelEntryOf(obj);
    if (!entry) continue;
    if (!entry.dimension) continue;
    const list = byDimension.get(entry.dimension) ?? [];
    list.push(entry);
    byDimension.set(entry.dimension, list);
  }
  const chains: PersonalModelChain[] = [];
  for (const [dimension, list] of byDimension) {
    const versions = [...list].sort((a, b) => {
      if (b.version !== a.version) return b.version - a.version;
      return a.id.localeCompare(b.id);
    });
    const current = versions.find((v) => v.model_status !== 'superseded') ?? null;
    chains.push({ dimension, current, versions });
  }
  chains.sort((a, b) => a.dimension.localeCompare(b.dimension));
  return chains;
}

/**
 * 沿 previous_version_id 从某版本回溯到最早一版（含自身），用于「历史」展开。
 * 断链（引用的旧版不在同一组视图里）时停在断点，不猜测补全。
 */
export function traceModelHistory(
  start: PersonalModelEntry,
  all: readonly PersonalModelEntry[],
): PersonalModelEntry[] {
  const byId = new Map(all.map((e) => [e.id, e]));
  const out: PersonalModelEntry[] = [start];
  const seen = new Set([start.id]);
  let cursor = start.previous_version_id;
  while (cursor && !seen.has(cursor)) {
    const prev = byId.get(cursor);
    if (!prev) break;
    out.push(prev);
    seen.add(prev.id);
    cursor = prev.previous_version_id;
  }
  return out;
}
