/**
 * 证据能否「带入对话」的判定（纯函数，便于单测）。
 *
 * 背景（宪法 #16：能力存在 ≠ 有权限）：
 * 问题枝条勾选的证据要被带进思辨，必须落成**显式情境对象**（context_input），
 * 主进程 `resolveSelectedContexts` / `authorizeSend` 只认这条路径来判断敏感级别与
 * 外发授权。把正文片段拼进聊天输入框，对授权判断是不可见的 —— 敏感材料会凭
 * 普通对话授权被发往云端。所以：
 *
 * 1. 证据默认**不勾选**（用户显式选择才带入）；
 * 2. 敏感或来源未确认的材料一律 `locked`，只能留在出处视图查看，不能带入。
 *
 * 判定口径：
 * - document：`privacy_level`（缺省回落 `sensitivity`，再缺省 `personal`）；
 *   public / personal 可带入，sensitive / restricted 锁定。
 * - reflection：`sensitivity_floor`（缺省 `personal-reflection`）；
 *   personal-reflection / ordinary 可带入，其余锁定。
 * - 其他对象：`sensitivity`（缺省 `ordinary`）；只有 ordinary 可带入。
 */

export type EvidenceCarryability = 'carryable' | 'locked';

type LooseRecord = Record<string, unknown>;

function asRecord(value: unknown): LooseRecord {
  return value && typeof value === 'object' ? (value as LooseRecord) : {};
}

/** 该证据对象能否作为显式情境带入对话 */
export function sensitivityOfObject(o: unknown): EvidenceCarryability {
  if (!o || typeof o !== 'object') return 'locked';
  const rec = asRecord(o);
  const type = String(rec.type ?? '');
  if (type === 'document') {
    const level = String(rec.privacy_level ?? rec.sensitivity ?? 'personal');
    return level === 'public' || level === 'personal' ? 'carryable' : 'locked';
  }
  if (type === 'reflection') {
    const level = String(rec.sensitivity_floor ?? 'personal-reflection');
    return level === 'personal-reflection' || level === 'ordinary' ? 'carryable' : 'locked';
  }
  return String(rec.sensitivity ?? 'ordinary') === 'ordinary' ? 'carryable' : 'locked';
}

/** 勾选的证据里，实际允许带入的那些 id（未勾选与锁定的都不在其中） */
export function carryableIds(
  pickedIds: readonly string[],
  readObject: (id: string) => unknown,
): string[] {
  const out: string[] = [];
  for (const id of pickedIds) {
    let obj: unknown = null;
    try {
      obj = readObject(id);
    } catch {
      obj = null;
    }
    if (sensitivityOfObject(obj) === 'carryable') out.push(id);
  }
  return out;
}

/** 证据正文的截断上限（与 CreateUserContextInput.content 的 2000 字上限一致） */
export const EVIDENCE_EXCERPT_MAX = 2000;

/** 从对象取可带入的正文摘要（document.content / reflection.content / brief 兜底） */
export function excerptOf(obj: unknown, fallbackBrief = ''): string {
  const rec = asRecord(obj);
  const body = String(rec.content ?? '').trim() || String(fallbackBrief ?? '').trim();
  return body.slice(0, EVIDENCE_EXCERPT_MAX);
}
