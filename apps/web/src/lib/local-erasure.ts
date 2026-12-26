// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage），只存「哪次擦除请求对的是哪条行动」这一条索引。
// 边界：不存任何行动正文、不存擦除回执、不建第二套业务台账——它只是让本机覆盖层
// （排期 / 默认耗时）能在正式擦除完成后精确收敛的依据。

/**
 * local-erasure — 本机覆盖层的擦除收敛。
 *
 * 为什么需要这一层：`gp:action-schedule-v1`（排期、已结算实际用时、修正原因）与
 * `gp:action-estimate-hint-v1`（从某条行动派生的「下次排期默认时长」）都只在本机，
 * 不在主进程的权威桶里，正式擦除不会自动带走它们。若不收敛，用户擦掉一段经历后，
 * 这段经历仍会影响未来的时间安排——这违反「记忆可撤销」。
 *
 * 为什么不能事后按 subject_ref 找：D3b 治理自清理要求擦除完成后把
 * `erasure_request.subject_ref` 抹成 null（身份一并擦掉），所以**完成之后无法再从
 * 请求认出目标**。因此必须在请求仍是 recorded / processing（subject_ref 还在）时，
 * 把 `request_id → action_id` 记进本机账本；之后只认「同一 request_id 变 completed」
 * 这一个权威信号去清理。
 *
 * 纪律：
 * - 请求读不到、被过滤、分页没拿到、读取失败 → 一律不动（宁可下次再收敛，绝不误删）。
 * - 失败/撤回的请求不清理：擦除没有发生，数据仍然有效。
 * - 普通完成、暂停、归档不经过这里；只有正式擦除完成才清。
 */

import { purgeActionSchedule, purgeEstimateHints, type SchedulePurgeResult } from './action-schedule';

export const LOCAL_ERASURE_LEDGER_KEY = 'gp:local-erasure-ledger-v1';
/** 请求本机立即做一次收敛（擦除面板在拿到 completed 回执后派发）。 */
export const LOCAL_ERASURE_CONVERGE_EVENT = 'gp:local-erasure-converge-request';

interface LocalErasureLedgerFile {
  schema: 'gp-local-erasure-ledger-v1';
  targets: LocalErasureTarget[];
}

export interface LocalErasureTarget {
  request_id: string;
  action_id: string;
  captured_at: string;
}

/** 收敛只需要这三个字段；其余请求字段一律不落盘。 */
export interface ErasureTargetSource {
  id: string;
  subject_ref: string | null;
  request_status: string;
}

export interface LocalErasureConvergeResult {
  purged: Array<{
    request_id: string;
    action_id: string;
    plans: SchedulePurgeResult;
    hints: number;
  }>;
  /** 写失败、下轮再试的目标（不静默丢账）。 */
  deferred: string[];
  /** 无关行动与无关排期不会被碰；这里只报本轮的清理对象。 */
  kept: number;
}

function readLedger(): LocalErasureTarget[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(LOCAL_ERASURE_LEDGER_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<LocalErasureLedgerFile>;
    if (!Array.isArray(parsed?.targets)) return [];
    const out: LocalErasureTarget[] = [];
    const seen = new Set<string>();
    for (const entry of parsed.targets) {
      if (!entry || typeof entry !== 'object') continue;
      const t = entry as Partial<LocalErasureTarget>;
      if (typeof t.request_id !== 'string' || !t.request_id) continue;
      if (typeof t.action_id !== 'string' || !t.action_id) continue;
      const key = `${t.request_id}|${t.action_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ request_id: t.request_id, action_id: t.action_id, captured_at: String(t.captured_at ?? '') });
    }
    return out;
  } catch {
    return [];
  }
}

function writeLedger(targets: LocalErasureTarget[]): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    localStorage.setItem(LOCAL_ERASURE_LEDGER_KEY, JSON.stringify({
      schema: 'gp-local-erasure-ledger-v1',
      targets,
    } satisfies LocalErasureLedgerFile));
    return true;
  } catch {
    return false;
  }
}

export function readLocalErasureTargets(): LocalErasureTarget[] {
  return readLedger();
}

/** `subject_ref` 只认 `action:<uuid>`；别的范围（对话线程、全局、时间范围）不归本机排期管。 */
function actionIdOf(subjectRef: string | null): string | null {
  if (typeof subjectRef !== 'string') return null;
  const prefix = 'action:';
  if (!subjectRef.startsWith(prefix)) return null;
  const id = subjectRef.slice(prefix.length).trim();
  return id ? id : null;
}

/**
 * 在请求还认得目标时记下 `request_id → action_id`。
 * 只记 recorded / processing；completed 已经没有 subject_ref，failed/withdrawn 不该清理。
 * 返回新增条数；写失败返回 -1（不假装记下了）。
 */
export function captureErasureTargets(requests: ErasureTargetSource[]): number {
  const targets = readLedger();
  const known = new Set(targets.map((t) => `${t.request_id}|${t.action_id}`));
  let added = 0;
  for (const req of requests) {
    if (req.request_status !== 'recorded' && req.request_status !== 'processing') continue;
    const actionId = actionIdOf(req.subject_ref);
    if (!actionId) continue;
    const key = `${req.id}|${actionId}`;
    if (known.has(key)) continue;
    known.add(key);
    targets.push({ request_id: req.id, action_id: actionId, captured_at: new Date().toISOString() });
    added += 1;
  }
  if (!added) return 0;
  return writeLedger(targets) ? added : -1;
}

/**
 * 按当前请求状态收敛本机覆盖层。
 *
 * 只有「账本里同一 request_id 现在是 completed」才清；其它情况（请求消失、读失败、
 * 仍在执行、失败、撤回）一律保留账本条目、不动任何数据。
 * 写失败的目标保留在账本里，下一轮继续尝试，并如实出现在 `deferred`。
 */
export function convergeLocalErasure(requests: ErasureTargetSource[]): LocalErasureConvergeResult {
  const targets = readLedger();
  if (!targets.length) return { purged: [], deferred: [], kept: 0 };
  const byId = new Map(requests.map((r) => [r.id, r]));
  const keep: LocalErasureTarget[] = [];
  const purged: LocalErasureConvergeResult['purged'] = [];
  const deferred: string[] = [];
  for (const target of targets) {
    const req = byId.get(target.request_id);
    // 读不到这次请求：不动。可能只是这一轮读取不完整。
    if (!req) {
      keep.push(target);
      continue;
    }
    // 撤回是终态：这次擦除不会发生，丢掉索引即可（不清理任何数据）。
    if (req.request_status === 'withdrawn') continue;
    // 还没完成（recorded / processing / failed）：保留索引，等真正的完成信号。
    if (req.request_status !== 'completed') {
      keep.push(target);
      continue;
    }
    const plans = purgeActionSchedule(target.action_id);
    const hints = purgeEstimateHints(target.action_id);
    if (!plans.ok || hints < 0) {
      keep.push(target);
      deferred.push(target.action_id);
      continue;
    }
    purged.push({ request_id: target.request_id, action_id: target.action_id, plans, hints });
  }
  // 账本写不进去不算致命：下一轮还会读到旧条目，已清理的会再走一遍（幂等）。
  writeLedger(keep);
  return { purged, deferred, kept: keep.length };
}

/** 请本机立刻做一次收敛（面板拿到 completed 回执后调用；不依赖轮询时点）。 */
export function requestLocalErasureConverge(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(LOCAL_ERASURE_CONVERGE_EVENT));
}