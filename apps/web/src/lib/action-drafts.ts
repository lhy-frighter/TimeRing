/**
 * action-drafts — 未落盘行动草稿（M3·D1，评审修正版：draft_id 与提交键分离）。
 *
 * 草稿是主进程草稿区的工作数据（growth-drafts.json，fsync 持久化）：
 * 可能含健康/社交/学业等真实生活内容 → 需保护/迁移/擦除，**绝不写 renderer localStorage**。
 *
 * 身份模型（评审约束 2）：
 *   - draft_id：标识"这份可编辑草稿"，编辑反复保存安全；
 *   - submission_idempotency_key：第一次点击提交时生成并冻结，代表"一次确定的语义提交"；
 *   - 内容修改后再提交 → 新 submission key + supersedes 旧键（先确认旧提交状态）；
 *   - generation 不是意图指纹的一部分。
 */
export interface ActionDraft {
  draftId: string;
  title: string;
  dueDate?: string | null;
  /** 第一次提交时冻结；null = 纯编辑态（未提交过） */
  submissionIdempotencyKey?: string | null;
  submissionFingerprint?: string | null;
  supersedesSubmissionKey?: string | null;
  /** P7 复验 R4：来源行动依赖随草稿身份保留，改标题不丢；null = 无依赖/独立保存后解除 */
  sourceActionRef?: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

interface Api {
  gpData?: {
    saveDraft(draft: {
      draft_id?: string; title: string; due_date?: string | null;
      submission_idempotency_key?: string; submission_fingerprint?: string;
      supersedes_submission_key?: string; source_action_ref?: string | null;
    }): Promise<{ ok: boolean; draft?: Record<string, unknown>; code?: string; message?: string }>;
    deleteDraft(key: string): Promise<unknown>;
  };
}

function api(): Api['gpData'] | undefined {
  return (window as unknown as { electronAPI?: Api }).electronAPI?.gpData;
}

function mapDraft(d: Record<string, unknown>): ActionDraft {
  return {
    draftId: String(d.draft_id),
    title: String(d.title ?? ''),
    dueDate: (d.due_date as string | null) ?? null,
    submissionIdempotencyKey: (d.submission_idempotency_key as string | null) ?? null,
    submissionFingerprint: (d.submission_fingerprint as string | null) ?? null,
    supersedesSubmissionKey: (d.supersedes_submission_key as string | null) ?? null,
    sourceActionRef: (d.source_action_ref as string | null | undefined) ?? null,
    createdAt: String(d.created_at ?? ''),
    updatedAt: String(d.updated_at ?? ''),
    expiresAt: String(d.expires_at ?? ''),
  };
}

/** 保存/编辑草稿（按 draft_id 幂等；主进程生成 draft_id 并刷新 updated_at/expires_at） */
export async function saveActionDraft(input: {
  draftId?: string; title: string; dueDate?: string | null;
  submissionIdempotencyKey?: string; submissionFingerprint?: string; supersedesSubmissionKey?: string;
  /** 显式 null = 解除来源依赖（独立保存）；不传 = 沿用草稿身份上已固化的依赖 */
  sourceActionRef?: string | null;
}): Promise<ActionDraft | null> {
  const res = await api()?.saveDraft({
    ...(input.draftId ? { draft_id: input.draftId } : {}),
    title: input.title,
    due_date: input.dueDate ?? null,
    ...(input.submissionIdempotencyKey !== undefined ? { submission_idempotency_key: input.submissionIdempotencyKey } : {}),
    ...(input.submissionFingerprint !== undefined ? { submission_fingerprint: input.submissionFingerprint } : {}),
    ...(input.supersedesSubmissionKey !== undefined ? { supersedes_submission_key: input.supersedesSubmissionKey } : {}),
    ...(input.sourceActionRef !== undefined ? { source_action_ref: input.sourceActionRef } : {}),
  });
  const draft = (res as { draft?: Record<string, unknown> } | undefined)?.draft;
  return draft ? mapDraft(draft) : null;
}

/** 删除草稿（key = draft_id 或 submission_idempotency_key；不要求理由） */
export async function deleteActionDraft(key: string): Promise<ActionDraft[]> {
  const res = await api()?.deleteDraft(key);
  const drafts = (res as { drafts?: Record<string, unknown>[] } | undefined)?.drafts;
  return Array.isArray(drafts) ? drafts.map(mapDraft) : [];
}

/** 重启对账：session 事件幂等键命中 submission key → 已提交（删除草稿）；其余保留 */
export function reconcileDrafts(drafts: ActionDraft[], idempotencyKeysInSnapshot: Set<string>): {
  committed: ActionDraft[];
  remaining: ActionDraft[];
} {
  const committed = drafts.filter(
    (d) => typeof d.submissionIdempotencyKey === 'string' && idempotencyKeysInSnapshot.has(d.submissionIdempotencyKey),
  );
  const remaining = drafts.filter(
    (d) => !(typeof d.submissionIdempotencyKey === 'string' && idempotencyKeysInSnapshot.has(d.submissionIdempotencyKey)),
  );
  return { committed, remaining };
}

/** session.drafts（主进程原始记录）→ 渲染端草稿列表 */
export function draftsFromSession(list: Record<string, unknown>[]): ActionDraft[] {
  return (list ?? []).map(mapDraft);
}
