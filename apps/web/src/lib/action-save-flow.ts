/**
 * action-save-flow — 实验文件空间下行动创建的保存流（M3·D1 UI 纵切）。
 *
 * 设计：把"UI 三态 + 草稿 + 幂等重试 + 按稳定错误码分流恢复"提为**纯逻辑**，
 * 依赖全部可注入（command/fingerprintOf/saveDraft/deleteDraft/applyRemoteCommit/
 * rehydrateSession），可在组件外做可控故障注入测试（失败文案/草稿保留/重试/不重复创建）。
 *
 * 身份模型（评审约束 2）：
 *   - draft_id 标识"可编辑草稿"；submission_idempotency_key 在**第一次点击提交**时
 *     生成并冻结，代表"一次确定的语义提交"——两者分离，不长期绑定；
 *   - generation **不是**意图指纹的一部分——指纹只绑"用户想创建什么"；
 *     stale 后重新水合投影，同一草稿沿用原提交键继续（不得换新键绕过冲突）；
 *   - 内容在尝试提交后修改 → 确认旧提交状态后换新键，并记录 supersedes 溯源。
 */
export type SaveUiState = 'saving' | 'saved' | 'failed' | 'conflict';

export interface SaveFailureInfo {
  code: string;
  userMessage: string;
  /** 需要先重新水合主进程投影（generation 过期/对象状态变化） */
  rehydrate: boolean;
  /** 可沿用原提交键重试（临时 IO / 重水合后） */
  retryableSameKey: boolean;
  /** 停止本类写入（存储模式未准备），不自动重试 */
  stopWrites: boolean;
}

/** 按稳定错误码分流恢复动作（不靠文案判断） */
export function classifySaveFailure(code: string): SaveFailureInfo {
  switch (code) {
    case 'ERR_VERSION_CONFLICT':
      return { code, userMessage: '数据已被更新——已刷新快照，可继续重试', rehydrate: true, retryableSameKey: true, stopWrites: false };
    case 'ERR_SCOPE_DENIED':
      return { code, userMessage: '当前无权访问该存储空间', rehydrate: false, retryableSameKey: false, stopWrites: true };
    case 'ERR_NOT_MIGRATED':
      return { code, userMessage: '存储模式尚未准备：该类型暂不可写', rehydrate: false, retryableSameKey: false, stopWrites: true };
    case 'ERR_IDEMPOTENCY_CONFLICT':
      return { code, userMessage: '内容与已保存的记录不一致——请检查草稿后处理', rehydrate: true, retryableSameKey: false, stopWrites: false };
    case 'ERR_INVALID_STATE':
      return { code, userMessage: '对象状态已变化——已刷新快照，请重新判断', rehydrate: true, retryableSameKey: true, stopWrites: false };
    case 'ERR_LINK_CONFLICT':
      return { code, userMessage: '关联关系已变化——请刷新后重新操作', rehydrate: true, retryableSameKey: false, stopWrites: false };
    default:
      // 临时 IO/配额/网络等：保留草稿，原键原语义重试
      return { code, userMessage: '保存失败，可重试', rehydrate: false, retryableSameKey: true, stopWrites: false };
  }
}

export interface DraftRef {
  draftId?: string;
  submissionIdempotencyKey?: string | null;
  submissionFingerprint?: string | null;
}

export interface SaveActionDeps {
  command(cmd: { command: string; scope: string; input: unknown; idempotencyKey?: string; baseGeneration?: number }): Promise<{
    ok: boolean; code?: string; message?: string; receipt?: unknown; object?: unknown; event?: unknown;
  }>;
  /** 稳定意图指纹（同输入同输出；不含 generation/时间戳） */
  fingerprintOf(input: { title: string; due_date?: string | null }): string;
  saveDraft(draft: {
    draft_id?: string; title: string; due_date?: string | null;
    submission_idempotency_key?: string; submission_fingerprint?: string; supersedes_submission_key?: string;
  }): Promise<{ draft: { draft_id: string; submission_idempotency_key?: string | null; submission_fingerprint?: string | null } } | null>;
  deleteDraft(key: string): Promise<unknown>;
  applyRemoteCommit(remote: { receipt: unknown; objects: unknown[]; events: unknown[] }): void;
  rehydrateSession(): Promise<void>;
  onState(state: SaveUiState, info?: SaveFailureInfo): void;
}

export interface SaveActionResult {
  kind: 'saved' | 'failed';
  idempotencyKey: string;
  draftId: string;
  /** 创建回执返回的行动 ID（来自 resp.object.id）；失败时缺省 */
  createdObjectId?: string;
  failure?: SaveFailureInfo;
}

/**
 * 运行一次"创建行动"保存流：
 * 编辑态草稿（draft_id）→ 第一次提交冻结指纹并生成 submission key → saving →
 * 领域命令 → 回执 → applyRemoteCommit + 删草稿 → saved；
 * 失败 → 按错误码分流（rehydrate/停写/保留草稿原键）→ failed。
 * 同键同内容重放 → 主进程幂等回第一次回执（不重复创建）。
 */
export async function runCreateActionFlow(
  deps: SaveActionDeps,
  input: { title: string; due_date?: string | null },
  existingDraft?: DraftRef | null,
  forcedIdempotencyKey?: string,
): Promise<SaveActionResult> {
  const fingerprint = deps.fingerprintOf(input);

  // 1) 持久化编辑态草稿（主进程生成/确认 draft_id）
  const savedDraft = await deps.saveDraft({
    ...(existingDraft?.draftId ? { draft_id: existingDraft.draftId } : {}),
    title: input.title,
    due_date: input.due_date ?? null,
  });
  if (!savedDraft?.draft?.draft_id) {
    const info = classifySaveFailure('ERR_WRITE_FAILED');
    deps.onState('failed', info);
    return { kind: 'failed', idempotencyKey: existingDraft?.submissionIdempotencyKey ?? '', draftId: existingDraft?.draftId ?? '', failure: info };
  }
  const draftId = savedDraft.draft.draft_id;

  // 2) 提交键判定：第一次提交 → 生成并冻结；同键同语义 → 重放沿用；同键异内容 → 换键 + supersedes
  let idempotencyKey = savedDraft.draft.submission_idempotency_key ?? existingDraft?.submissionIdempotencyKey ?? null;
  let supersedes: string | null = null;
  if (forcedIdempotencyKey) {
    // W4 收口 1：工作台会话绑定确定性键——恢复时重放同键同 input 只找回原行动，
    // 不换键、不因指纹比较改写提交身份。
    idempotencyKey = forcedIdempotencyKey;
  } else {
    if (idempotencyKey && savedDraft.draft.submission_fingerprint && savedDraft.draft.submission_fingerprint !== fingerprint) {
      supersedes = idempotencyKey; // 旧提交未确认落盘且内容已变——新语义换新键，记录溯源
      idempotencyKey = crypto.randomUUID();
    }
    if (!idempotencyKey) idempotencyKey = crypto.randomUUID();
  }

  // 3) 冻结提交身份（同 draft_id 幂等 upsert）
  await deps.saveDraft({
    draft_id: draftId,
    title: input.title,
    due_date: input.due_date ?? null,
    submission_idempotency_key: idempotencyKey,
    submission_fingerprint: fingerprint,
    ...(supersedes ? { supersedes_submission_key: supersedes } : {}),
  });

  // 4) saving → 领域命令
  deps.onState('saving');
  const resp = await deps.command({
    command: 'CreateAction',
    scope: 'local',
    input: { title: input.title, ...(input.due_date ? { due_date: input.due_date } : {}) },
    idempotencyKey,
  });

  // 5) 回执/失败分流
  if (resp.ok) {
    deps.applyRemoteCommit({ receipt: resp.receipt, objects: [resp.object], events: [resp.event] });
    await deps.deleteDraft(draftId); // 提交成功：草稿移除（失败由重启对账兜底）
    deps.onState('saved');
    const createdObj = resp.object as { id?: unknown } | undefined;
    return {
      kind: 'saved',
      idempotencyKey,
      draftId,
      createdObjectId: createdObj && typeof createdObj.id === 'string' ? createdObj.id : undefined,
    };
  }
  const info = classifySaveFailure(resp.code ?? 'UNKNOWN');
  if (info.rehydrate) {
    await deps.rehydrateSession(); // 同一意图、同一提交键继续
  }
  deps.onState(info.code === 'ERR_IDEMPOTENCY_CONFLICT' ? 'conflict' : 'failed', info);
  return { kind: 'failed', idempotencyKey, draftId, failure: info };
}
