/**
 * QuestionBranch — M4 纠偏片「一根能回看的枝条」。
 *
 * 把一次学习收束在一个**问题**上：资料、旧经验、思辨、验证行动和新证据围绕它累积，
 * 事后能沿**既有出处关系**回看「原先怎么想 → 实验发生了什么 → 现在怎么判断」。
 *
 * 复用（不新造轮子、不新增持久化桶、不改确认/擦除契约）：
 * - Question / Reflection / Action 既有 schema；`question.answer_ref_ids` 与
 *   `reflection.action_ref_id` 是**既有**出处字段，用它把结论挂回原问题（K4/H3 回流）；
 * - `selectRelated`（integration-assist，0013 已签认）做**确定性**证据选条：按词面重合度、
 *   再按时间新近，可解释、不按点击/停留优化；读范围只限当前获准材料池；
 * - 草稿→确认门：`saveActionDraft` + `runCreateActionFlow`（CreateAction 领域命令）；
 * - 完成与复盘走既有 CompleteActionDialog；深入思辨走既有 onOpenChat('reflect')。
 *
 * 铁律：选条与建议只是候选并给出处，不替用户下结论（宪法 #3/#7）；复盘正文不复制进草稿。
 */
import { useCallback, useMemo, useState } from 'react';
import type { AnyObject } from '@growth-partner/kernel';
import { useKernel } from '../lib/kernel-context';
import { selectRelated, type IntegrationItem } from '../services/integration-assist';
import { saveActionDraft } from '../lib/action-drafts';
import { runCreateActionFlow } from '../lib/action-save-flow';
import {
  createQuestion,
  linkQuestionAnswer,
  addReflectionToCompletedAction,
  DataCommandError,
} from '../lib/data-command';
import { objectTitle, timeAgo } from '../lib/format';
import type { DialogueMode } from '../services/dialogue';

export interface QuestionBranchProps {
  /**
   * 进入既有「深入思辨」对话（reflect 模式）。
   * 第三个参数 `carryContextIds` 仍保留在签名里（ChatPanel/App 的显式情境携带通道），
   * 但本组件第四轮收口后**不再自动生成情境**，因此始终不传。
   */
  onOpenChat: (mode?: DialogueMode, seedText?: string, carryContextIds?: string[]) => void;
  /** 请求打开既有完成/复盘弹窗（NowPage 的 completingAction） */
  onRequestComplete: (action: AnyObject) => void;
}

interface DraftRef {
  draftId: string;
  submissionIdempotencyKey?: string | null;
  submissionFingerprint?: string | null;
}

const QUESTION_KINDS: Array<{ value: string; label: string }> = [
  { value: 'practical', label: '实践问题' },
  { value: 'self-understanding', label: '自我理解' },
  { value: 'direction', label: '方向' },
  { value: 'unknown', label: '先记下' },
];

function asRecord(o: unknown): Record<string, unknown> {
  return (o ?? {}) as Record<string, unknown>;
}

/** FNV-1a 32 位（仅用于派生幂等键，区分两条同长度的不同正文；非安全用途） */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/*
 * 第四轮收口（m10350）：本组件**不再自动带入证据**。证据只留在出处视图查阅，
 * 进入思辨只预填问题 —— 证据摘录一旦落成 context_input，即使用户没发送就已
 * 写进权威存储，而 `memory_policy:'temporary'` 没有到期时间、主进程创建时也
 * 不回查来源对象的敏感级别。在来源校验、外发授权与擦除能覆盖「实际带入的
 * 证据」之前，自动携带会绕过「只供这一次使用」的边界（宪法 #16）。
 * 判定工具仍留在 lib/evidence-carry.ts，供该能力补齐后复用。
 */

export function QuestionBranch({ onOpenChat, onRequestComplete }: QuestionBranchProps) {
  const { kernel, version, experimentalFileStorage, applyRemoteCommit, rehydrateSession } = useKernel();

  const [expanded, setExpanded] = useState(false);
  const [questionInput, setQuestionInput] = useState('');
  const [questionKind, setQuestionKind] = useState('practical');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [showSourceFor, setShowSourceFor] = useState<string | null>(null);
  const [adoptTitle, setAdoptTitle] = useState('');
  const [adopting, setAdopting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [branchMsg, setBranchMsg] = useState('');
  const [branchError, setBranchError] = useState('');
  const [heldDraft, setHeldDraft] = useState<DraftRef | null>(null);
  const [linking, setLinking] = useState(false);
  // 挂回失败待重试的引用（行动/复盘 ID）；不吞错误，给用户可见的重试入口
  const [pendingLinkRefIds, setPendingLinkRefIds] = useState<string[] | null>(null);
  const [retryingLink, setRetryingLink] = useState(false);
  // 「现在的判断」由用户自己写（或选一条已有复盘），与「实验结果」分开记录
  const [judgmentDraft, setJudgmentDraft] = useState('');
  const [judgmentFor, setJudgmentFor] = useState<string | null>(null);
  const [judgmentBusy, setJudgmentBusy] = useState(false);
  // 挂回要绑定的问题 ID：失败重试时用**原问题**，不按重试时的当前渲染问题写入
  const [linkTargetQuestionId, setLinkTargetQuestionId] = useState<string | null>(null);

  /* ---------- 问题主干 ---------- */
  const questions = useMemo(() => {
    try {
      return kernel.queryContext({ type: 'question', status: 'active' }) as unknown as AnyObject[];
    } catch {
      return [] as AnyObject[];
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kernel, version]);
  const activeQuestion = questions.length ? questions[questions.length - 1] : null;

  /* ---------- 证据池（确定性选条，读范围只限这些池） ---------- */
  const materials = useMemo(() => {
    if (!activeQuestion) return [] as IntegrationItem[];
    let docs: AnyObject[] = [];
    try {
      docs = kernel.queryContext({ type: 'document', status: 'active' }) as unknown as AnyObject[];
    } catch {
      docs = [];
    }
    return selectRelated(activeQuestion, docs).slice(0, 3);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kernel, version, activeQuestion]);

  const oldExperiences = useMemo(() => {
    if (!activeQuestion) return [] as IntegrationItem[];
    let refs: AnyObject[] = [];
    try {
      refs = (kernel.queryContext({ type: 'reflection', status: 'active' }) as unknown as AnyObject[]).filter((r) => {
        const aid = asRecord(r).action_ref_id;
        if (typeof aid !== 'string') return false;
        const a = kernel.readContext(aid);
        return !!a && asRecord(a).status === 'active';
      });
    } catch {
      refs = [];
    }
    return selectRelated(activeQuestion, refs).slice(0, 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kernel, version, activeQuestion]);

  /** 本枝条的验证行动：已通过 answer_ref_ids 挂到问题上的 action */
  const verificationActions = useMemo(() => {
    if (!activeQuestion) return [] as AnyObject[];
    const refs = (asRecord(activeQuestion).answer_ref_ids as string[] | undefined) ?? [];
    return refs
      .map((rid) => kernel.readContext(rid))
      .filter((o): o is AnyObject => !!o && asRecord(o).type === 'action');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kernel, version, activeQuestion]);

  /** 全部有效复盘（用于把「现在的判断」按 action_ref_id 对回验证行动） */
  const allReflections = useMemo(() => {
    try {
      return kernel.queryContext({ type: 'reflection', status: 'active' }) as unknown as AnyObject[];
    } catch {
      return [] as AnyObject[];
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kernel, version]);

  /** 问题当前已挂回的引用（answer_ref_ids），用于判断某条复盘是否已记回 */
  const answerRefs = useMemo(() => {
    if (!activeQuestion) return [] as string[];
    const refs = asRecord(activeQuestion).answer_ref_ids;
    return Array.isArray(refs) ? (refs as string[]) : [];
  }, [activeQuestion]);

  /**
   * 把某个验证行动的两类记录分开（第四轮收口）：
   * - **实验结果**：只取完成时记录的那一条（completion-note / brief 复盘）。**不再读
   *   `Action.result_note`** —— 那是展示字段，`mp-storage.deriveReflectionDisplay`
   *   会用任意一条复盘正文把它派生出来，读到的不一定是完成时那笔输入。
   * - **现在的判断**：只取**用户已记回问题**的复盘（id 在 `answer_ref_ids` 里），
   *   而不是「该行动下最新的一条」——否则用户新写一条还没记回的复盘，就会把之前
   *   已记回的判断挤掉。
   *
   * 内核把两者都存成 reflection（Action 不复制正文），靠 `reflection_kind` /
   * `reflection_source` 区分类型，靠 `answer_ref_ids` 区分「用户确认过的」。
   */
  const reviewOf = useCallback((actionId: string) => {
    const own = allReflections.filter((r) => String(asRecord(r).action_ref_id ?? '') === actionId);
    const isResult = (r: AnyObject) =>
      String(asRecord(r).reflection_kind ?? '') === 'completion-note' ||
      String(asRecord(r).reflection_source ?? '') === 'brief';
    const resultNote = own
      .filter(isResult)
      .map((r) => String(asRecord(r).content ?? '').trim())
      .filter(Boolean)[0] ?? '';
    // 已记回问题的复盘（按 answer_ref_ids 顺序，取最近一次挂回的）
    const linkedOwn = answerRefs
      .map((rid) => own.find((r) => String(asRecord(r).id) === rid))
      .filter((r): r is AnyObject => !!r && !isResult(r))
      .map((r) => ({ id: String(asRecord(r).id), content: String(asRecord(r).content ?? '').trim() }))
      .filter((x) => x.content);
    const judgment = linkedOwn.length ? linkedOwn[linkedOwn.length - 1] : null;
    // 尚未记回的最新一条判断（用于给出「把这次复盘记回问题」入口）
    const unlinked = own
      .filter((r) => !isResult(r) && !answerRefs.includes(String(asRecord(r).id)))
      .map((r) => ({ id: String(asRecord(r).id), content: String(asRecord(r).content ?? '').trim() }))
      .filter((x) => x.content);
    return {
      resultNote,
      judgment,
      /** 判断是否已挂回问题（按 id 命中 answer_ref_ids） */
      judgmentLinked: !!judgment,
      /** 已写下但尚未记回的判断（最新的那条） */
      pendingJudgment: unlinked.length ? unlinked[unlinked.length - 1] : null,
    };
  }, [allReflections, answerRefs]);

  /* ---------- 动作 ---------- */
  const handleCreateQuestion = useCallback(async () => {
    const content = questionInput.trim();
    if (!content || creating) return;
    setCreating(true);
    setCreateError('');
    try {
      if (experimentalFileStorage) {
        const r = await createQuestion({ content, question_kind: questionKind as 'practical' });
        if (r.receipt) applyRemoteCommit({ receipt: r.receipt, objects: r.objects ?? [], events: r.events ?? [] });
      } else {
        // legacy：走既有只读内核记录口（与 QuickRecord 同路径）
        kernel.recordObject({ type: 'question', content, question_status: 'open', source: 'user' } as unknown as Parameters<typeof kernel.recordObject>[0]);
      }
      setQuestionInput('');
      setExpanded(true);
    } catch (err) {
      const code = err instanceof DataCommandError ? err.code : 'ERR_WRITE_FAILED';
      setCreateError(`创建问题失败（${code}）。可重试。`);
    } finally {
      setCreating(false);
    }
  }, [questionInput, questionKind, creating, experimentalFileStorage, kernel, applyRemoteCommit]);

  /** 采纳为草稿：只落草稿区（可在下方核对），尚未创建行动 */
  const handleAdoptDraft = useCallback(async () => {
    const title = adoptTitle.trim();
    if (!title || adopting) return;
    setAdopting(true);
    setBranchError('');
    setBranchMsg('');
    try {
      const saved = await saveActionDraft({ title });
      if (saved?.draftId) {
        setHeldDraft({
          draftId: saved.draftId,
          submissionIdempotencyKey: saved.submissionIdempotencyKey ?? null,
          submissionFingerprint: saved.submissionFingerprint ?? null,
        });
        setBranchMsg('已存为草稿（还不是行动）。核对无误后点「确认创建行动」。');
      } else {
        setBranchError('草稿保存失败，请重试。');
      }
    } catch (err) {
      const code = err instanceof DataCommandError ? err.code : 'ERR_WRITE_FAILED';
      setBranchError(`草稿保存失败（${code}）。`);
    } finally {
      setAdopting(false);
    }
  }, [adoptTitle, adopting]);

  /** 确认创建行动：走既有 CreateAction 确认门（草稿→领域命令→回执→删草稿） */
  /** 统一挂回入口：把引用（行动/复盘）写进问题的 answer_ref_ids（既有出处字段） */
  const linkRefsToQuestion = useCallback(async (refIds: string[], status?: 'resolved' | 'exploring', questionId?: string) => {
    const targetId = questionId ?? linkTargetQuestionId ?? (activeQuestion ? String(activeQuestion.id) : '');
    if (!targetId) throw new Error('ERR_NO_QUESTION');
    const lr = await linkQuestionAnswer({
      question_id: targetId,
      answer_ref_ids: refIds,
      ...(status ? { question_status: status } : {}),
    });
    if (lr.receipt) applyRemoteCommit({ receipt: lr.receipt, objects: lr.objects ?? [], events: lr.events ?? [] });
  }, [activeQuestion, linkTargetQuestionId, applyRemoteCommit]);

  const handleConfirmAction = useCallback(async () => {
    const title = adoptTitle.trim();
    if (!title || !heldDraft || confirming) return;
    setConfirming(true);
    setBranchError('');
    try {
      const api = (window as unknown as {
        electronAPI?: { gpData?: { command(c: unknown): Promise<{ ok: boolean; code?: string; message?: string; receipt?: unknown; object?: unknown; event?: unknown }> } };
      }).electronAPI;
      const res = await runCreateActionFlow(
        {
          command: (c) => api!.gpData!.command(c),
          fingerprintOf: (inp) => JSON.stringify([inp.title, inp.due_date ?? null]),
          saveDraft: (d) => (window as unknown as { electronAPI: { gpData: { saveDraft(x: unknown): Promise<{ draft: { draft_id: string; submission_idempotency_key?: string | null; submission_fingerprint?: string | null } } | null> } } }).electronAPI.gpData.saveDraft(d),
          deleteDraft: (k) => (window as unknown as { electronAPI: { gpData: { deleteDraft(x: string): Promise<unknown> } } }).electronAPI.gpData.deleteDraft(k),
          applyRemoteCommit,
          rehydrateSession,
          onState: () => {},
        },
        { title, due_date: null },
        { draftId: heldDraft.draftId, submissionIdempotencyKey: heldDraft.submissionIdempotencyKey ?? null, submissionFingerprint: heldDraft.submissionFingerprint ?? null },
      );
      if (res.kind === 'saved') {
        setHeldDraft(null);
        // 用创建回执返回的行动 ID 直接挂回问题（不按标题猜测，避免同名行动挂错）
        const createdId = res.createdObjectId;
        const qid = activeQuestion ? String(activeQuestion.id) : '';
        if (qid && createdId) {
          try {
            await linkRefsToQuestion([createdId], undefined, qid);
            setPendingLinkRefIds(null);
            setLinkTargetQuestionId(null);
            setBranchMsg('已创建验证行动，并已挂回这个问题。完成后可把结论记回。');
          } catch {
            // 挂回失败不阻断创建：给出可见的重试入口（绑定原问题 ID）
            setPendingLinkRefIds([createdId]);
            setLinkTargetQuestionId(qid);
            setBranchMsg('已创建验证行动；挂回问题时失败，可点「重试挂回」。');
          }
        } else {
          setBranchMsg('已创建验证行动。完成后可把结论记回这个问题。');
        }
      } else {
        setBranchError('创建行动失败，草稿已保留，可重试。');
      }
    } catch (err) {
      const code = err instanceof DataCommandError ? err.code : 'ERR_WRITE_FAILED';
      setBranchError(`创建行动失败（${code}）。`);
    } finally {
      setConfirming(false);
    }
  }, [adoptTitle, heldDraft, confirming, applyRemoteCommit, rehydrateSession, activeQuestion, linkRefsToQuestion]);

  /** 把结论/验证挂回问题（answer_ref_ids，既有出处字段） */
  const handleLinkBack = useCallback(async (refIds: string[], status?: 'resolved' | 'exploring') => {
    if (!activeQuestion || linking) return;
    const qid = String(activeQuestion.id);
    setLinking(true);
    setBranchError('');
    try {
      await linkRefsToQuestion(refIds, status, qid);
      setPendingLinkRefIds(null);
      setLinkTargetQuestionId(null);
      setBranchMsg('已记入这个问题，可随时回看。');
    } catch (err) {
      const code = err instanceof DataCommandError ? err.code : 'ERR_WRITE_FAILED';
      setPendingLinkRefIds(refIds);
      setLinkTargetQuestionId(qid);
      setBranchError(`记回问题失败（${code}）。可点「重试挂回」。`);
    } finally {
      setLinking(false);
    }
  }, [activeQuestion, linking, linkRefsToQuestion]);

  /** 挂回失败后的重试（绑定原问题 ID，不按重试时的当前问题写入） */
  const handleRetryLink = useCallback(async () => {
    if (!pendingLinkRefIds || retryingLink) return;
    setRetryingLink(true);
    setBranchError('');
    try {
      await linkRefsToQuestion(pendingLinkRefIds, undefined, linkTargetQuestionId ?? undefined);
      setPendingLinkRefIds(null);
      setLinkTargetQuestionId(null);
      setBranchMsg('已重新挂回这个问题。');
    } catch (err) {
      const code = err instanceof DataCommandError ? err.code : 'ERR_WRITE_FAILED';
      setBranchError(`重试仍失败（${code}）。`);
    } finally {
      setRetryingLink(false);
    }
  }, [pendingLinkRefIds, retryingLink, linkRefsToQuestion, linkTargetQuestionId]);

  /**
   * 进入深入思辨：**只预填问题**，一条证据正文都不复制、不落盘。
   *
   * 为什么不自动带入（第四轮收口，m10350）：把证据正文摘录落成 `context_input`，
   * 即使用户没发送就退出，副本也已经写进权威存储；`memory_policy:'temporary'`
   * 没有到期时间，主进程创建时也不回查来源对象的敏感级别（接收的是 renderer
   * 提交的正文 + 固定 `personal`）。在来源校验、外发授权与擦除能覆盖「实际带入
   * 的证据」之前，自动携带会绕过「只供这一次使用」的边界（宪法 #16）。
   * 因此本片只把问题预填进输入框；证据留在出处视图供查阅，用户要引用时可自己写。
   */
  const handleDeliberate = useCallback(() => {
    if (!activeQuestion) return;
    const questionText = String(asRecord(activeQuestion).content ?? '');
    const seed = [
      '【当前问题】' + questionText,
      '请围绕这个问题帮我追问证据、反例与代价，不要直接替我下结论。',
    ].join('\n');
    onOpenChat('reflect', seed);
  }, [activeQuestion, onOpenChat]);

  /**
   * 记下「现在的判断」：作为一条独立复盘挂到该验证行动（AddReflectionToCompletedAction）。
   * 与「实验结果」（完成时记的 completion-note）分开写入，不共用同一段文字。
   * **不自动挂回问题** —— 由用户点「把这次复盘记回问题」，走同一条带错误与重试的关联路径。
   *
   * 幂等键含正文指纹：只按长度会让两条同长度的不同判断共用同一键，第二次会被当成重放。
   */
  const handleWriteJudgment = useCallback(async (actionId: string) => {
    const text = judgmentDraft.trim();
    if (!activeQuestion || !actionId || !text || judgmentBusy) return;
    setJudgmentBusy(true);
    setBranchError('');
    try {
      const r = await addReflectionToCompletedAction(
        { action_id: actionId, content: text, reflection_source: 'freeform' },
        { idempotencyKey: `judgment-${actionId}-${fnv1a(text)}` },
      );
      if (r.receipt) applyRemoteCommit({ receipt: r.receipt, objects: r.objects ?? [], events: r.events ?? [] });
      setJudgmentDraft('');
      setJudgmentFor(null);
      setBranchMsg('已记下你现在的判断；确认无误后可以把它记回问题。');
    } catch (err) {
      const code = err instanceof DataCommandError ? err.code : 'ERR_WRITE_FAILED';
      setBranchError(`记下判断失败（${code}）。可重试。`);
    } finally {
      setJudgmentBusy(false);
    }
  }, [activeQuestion, judgmentDraft, judgmentBusy, applyRemoteCommit]);

  /* ---------- 渲染 ---------- */
  return (
    <div id="gp-question-branch" style={{ marginTop: 'var(--spacing-md)' }}>
      {activeQuestion ? (
        <div style={{
          border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-tag)',
          padding: 'var(--spacing-sm) var(--spacing-md)', background: 'var(--color-surface)',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)' }}>
            <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>当前问题</span>
            <span style={{
              fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)',
              border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-tag)', padding: '0 6px',
            }} id="gp-question-status">{String(asRecord(activeQuestion).question_status ?? 'open')}</span>
          </div>
          <p id="gp-question-content" style={{ margin: '6px 0 0', fontSize: 'var(--font-size-body)', fontFamily: 'var(--font-family-display)' }}>
            {String(asRecord(activeQuestion).content ?? '')}
          </p>
          <button
            id="gp-question-expand"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            style={{ marginTop: 'var(--spacing-sm)', background: 'none', border: 'none', color: 'var(--color-accent)', cursor: 'pointer', padding: 0, fontSize: 'var(--font-size-aux)' }}
          >
            {expanded ? '收起这条枝条' : '展开这条枝条（证据 · 思辨 · 验证 · 回看）'}
          </button>

          {expanded && (
            <div style={{ marginTop: 'var(--spacing-md)', borderTop: '1px dashed var(--color-divider)', paddingTop: 'var(--spacing-md)' }}>
              {/* 证据：材料 + 一条有出处的旧经验 */}
              <div id="gp-evidence-list">
                <p style={{ margin: 0, fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
                  围绕这个问题的材料与旧经验（按词面相关确定性选条，附出处；不按点击优化）
                </p>
                {materials.length === 0 && oldExperiences.length === 0 && (
                  <p style={{ margin: '6px 0 0', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
                    暂时没有词面相关的材料或旧经验；可以先导入资料，或直接进入思辨。
                  </p>
                )}
                {[...materials, ...oldExperiences].map((it) => {
                  return (
                  <div key={it.id} className="gp-evidence-item" style={{ marginTop: 'var(--spacing-sm)' }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-accent)' }}>
                        {it.type === 'reflection' ? '旧经验' : '材料'}
                      </span>
                      <strong style={{ fontSize: 'var(--font-size-body)' }}>{it.title}</strong>
                      <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                        相关度 {it.overlap}
                      </span>
                      <button
                        className="gp-evidence-source"
                        onClick={() => setShowSourceFor((v) => (v === it.id ? null : it.id))}
                        style={{ background: 'none', border: 'none', color: 'var(--color-accent)', cursor: 'pointer', padding: 0, fontSize: 'var(--font-size-caption)' }}
                      >
                        {showSourceFor === it.id ? '收起源' : '查看出处'}
                      </button>
                    </div>
                    {showSourceFor === it.id && (
                      <div style={{ marginTop: 4, fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
                        {it.brief}
                      </div>
                    )}
                  </div>
                  );
                })}
              </div>

              {/* 思辨：**只预填问题**。证据正文不复制、不落盘、不进对话文本 */}
              <div style={{ marginTop: 'var(--spacing-md)' }}>
                <p id="gp-q-evidence-picked" style={{ margin: '0 0 6px', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                  证据只在这里查阅，默认不带入对话；要引用请自己写进对话。
                </p>
                <button
                  id="gp-q-deliberate"
                  onClick={handleDeliberate}
                  style={{
                    background: 'none', border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-tag)',
                    padding: '6px 10px', cursor: 'pointer', fontSize: 'var(--font-size-aux)', color: 'var(--color-text)',
                  }}
                >
                  进入深入思辨（追问证据 / 反例 / 代价）
                </button>
                <p style={{ margin: '6px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                  只预填这个问题。证据留在上面的出处视图，不会被复制到对话或情境里。
                </p>
              </div>

              {/* 验证行动：采纳为草稿 → 核对 → 确认创建行动 */}
              <div style={{ marginTop: 'var(--spacing-md)' }}>
                <p style={{ margin: 0, fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
                  从思辨里选一个小验证（先存草稿，核对后再确认成行动）
                </p>
                <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginTop: 6, flexWrap: 'wrap' }}>
                  <input
                    id="gp-q-adopt-input"
                    value={adoptTitle}
                    onChange={(e) => setAdoptTitle(e.target.value)}
                    placeholder="例如：先用两组样例检验这个参数的影响"
                    style={{ flex: '1 1 260px', padding: '6px 8px', borderRadius: 'var(--radius-tag)', border: 'var(--stroke-main) solid var(--color-divider)', background: 'transparent', color: 'var(--color-text)' }}
                  />
                  <button
                    id="gp-q-adopt-draft"
                    onClick={handleAdoptDraft}
                    disabled={!adoptTitle.trim() || adopting || !!heldDraft}
                    style={{ padding: '6px 10px', cursor: 'pointer', borderRadius: 'var(--radius-tag)', border: 'var(--stroke-main) solid var(--color-divider)', background: 'transparent', color: 'var(--color-text)' }}
                  >
                    {adopting ? '保存中…' : '采纳为草稿'}
                  </button>
                </div>
                {heldDraft && (
                  <div id="gp-q-draft-note" role="status" style={{ marginTop: 6, fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
                    草稿已保存（还不是行动）：{adoptTitle.trim()}
                    <button
                      id="gp-q-adopt-confirm"
                      onClick={handleConfirmAction}
                      disabled={confirming}
                      style={{ marginLeft: 'var(--spacing-sm)', padding: '4px 8px', cursor: 'pointer', borderRadius: 'var(--radius-tag)', border: 'var(--stroke-main) solid var(--color-accent)', background: 'transparent', color: 'var(--color-accent)' }}
                    >
                      {confirming ? '创建中…' : '确认创建行动'}
                    </button>
                  </div>
                )}
                {verificationActions.map((a) => {
                  const st = String(asRecord(a).action_status ?? 'pending');
                  return (
                    <div key={String(a.id)} id="gp-q-action" style={{ marginTop: 6, fontSize: 'var(--font-size-aux)', display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
                      <span>验证行动：{objectTitle(asRecord(a)) ?? '（未命名）'}</span>
                      <span style={{ color: 'var(--color-text-muted)' }}>[{st}]</span>
                      {st === 'pending' && (
                        <button
                          id="gp-q-complete"
                          onClick={() => onRequestComplete(a)}
                          style={{ background: 'none', border: 'none', color: 'var(--color-accent)', cursor: 'pointer', padding: 0, fontSize: 'var(--font-size-aux)' }}
                        >
                          完成这个验证
                        </button>
                      )}
                      {st === 'done' && (
                        <button
                          id="gp-q-linkback"
                          onClick={() => handleLinkBack([String(a.id)], 'exploring')}
                          disabled={linking}
                          style={{ background: 'none', border: 'none', color: 'var(--color-accent)', cursor: 'pointer', padding: 0, fontSize: 'var(--font-size-aux)' }}
                        >
                          {linking ? '记录中…' : '把这个验证记回问题'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* 回看：原先的理解 / 实验结果 / 现在的判断 —— 三段分开，逐项可读回 */}
              <div id="gp-q-review" style={{ marginTop: 'var(--spacing-md)', borderTop: '1px dashed var(--color-divider)', paddingTop: 'var(--spacing-md)' }}>
                <p style={{ margin: 0, fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>回看这条枝条</p>
                <p style={{ margin: '6px 0 0', fontSize: 'var(--font-size-aux)' }}>
                  {/* 只有问题原文、还没有任何验证行动时，标题说明「原问题」而不是「原先的理解」 */}
                  <strong>{verificationActions.length === 0 ? '原问题：' : '原先的理解：'}</strong>
                  <span id="gp-q-review-before">{String(asRecord(activeQuestion).content ?? '')}</span>
                </p>
                {verificationActions.map((a) => {
                  const aid = String(asRecord(a).id ?? '');
                  const { resultNote, judgment, judgmentLinked, pendingJudgment } = reviewOf(aid);
                  // 实验结果：**只**取完成时记录的那一条（completion-note / brief）。
                  // 不读 Action.result_note —— 该展示字段可能由任意复盘正文派生。
                  const resultText = resultNote || '（尚未记录结果）';
                  const canJudge = String(asRecord(a).action_status ?? '') === 'done';
                  const shownJudgment = judgmentLinked ? judgment : null;
                  return (
                    <div key={aid} style={{ marginTop: 8, fontSize: 'var(--font-size-aux)' }}>
                      <p style={{ margin: 0 }}>
                        <strong>实验结果：</strong>
                        <span id="gp-q-review-result" className="gp-q-review-result">
                          {resultText}
                        </span>
                        {asRecord(a).completed_at ? ` · 完成于 ${timeAgo(String(asRecord(a).completed_at))}` : ''}
                      </p>
                      <p style={{ margin: '4px 0 0' }}>
                        <strong>现在的判断：</strong>
                        {shownJudgment ? (
                          <span id="gp-q-review-judgment" className="gp-q-review-judgment">
                            {shownJudgment.content}
                          </span>
                        ) : (
                          <span className="gp-q-review-judgment-empty">（还没有写下你现在的判断）</span>
                        )}
                      </p>
                      {canJudge && pendingJudgment && !judgmentLinked && (
                        <button
                          id="gp-q-linkback-reflection"
                          onClick={() => handleLinkBack([pendingJudgment.id], 'exploring')}
                          disabled={linking}
                          style={{ background: 'none', border: 'none', color: 'var(--color-accent)', cursor: 'pointer', padding: 0, fontSize: 'var(--font-size-aux)' }}
                        >
                          {linking ? '记录中…' : '把这次复盘记回问题'}
                        </button>
                      )}
                      {canJudge && !pendingJudgment && !judgmentLinked && (
                        <div style={{ marginTop: 4 }}>
                          {judgmentFor === aid ? (
                            <div style={{ display: 'flex', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
                              <input
                                id="gp-q-judgment-input"
                                value={judgmentDraft}
                                onChange={(e) => setJudgmentDraft(e.target.value)}
                                placeholder="看到结果后，你现在怎么判断？可以保留原判断，也可以改。"
                                style={{ flex: '1 1 260px', padding: '6px 8px', borderRadius: 'var(--radius-tag)', border: 'var(--stroke-main) solid var(--color-divider)', background: 'transparent', color: 'var(--color-text)' }}
                              />
                              <button
                                id="gp-q-judgment-save"
                                onClick={() => handleWriteJudgment(aid)}
                                disabled={!judgmentDraft.trim() || judgmentBusy}
                                style={{ padding: '6px 10px', cursor: 'pointer', borderRadius: 'var(--radius-tag)', border: 'var(--stroke-main) solid var(--color-accent)', background: 'transparent', color: 'var(--color-accent)' }}
                              >
                                {judgmentBusy ? '记录中…' : '记下判断'}
                              </button>
                            </div>
                          ) : (
                            <button
                              id="gp-q-judgment-start"
                              onClick={() => { setJudgmentFor(aid); setJudgmentDraft(''); }}
                              style={{ background: 'none', border: 'none', color: 'var(--color-accent)', cursor: 'pointer', padding: 0, fontSize: 'var(--font-size-aux)' }}
                            >
                              写下我现在的判断
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
                {verificationActions.length === 0 && (
                  <p style={{ margin: '6px 0 0', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
                    还没有验证行动；完成一个验证后，这里会对照原先的理解与实际结果。
                  </p>
                )}
                <p style={{ margin: '6px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                  可以保留原判断，也可以改判断；这里只记录变化，不催促。
                </p>
              </div>

              {(branchMsg || branchError) && (
                <p role={branchError ? 'alert' : 'status'} style={{ marginTop: 'var(--spacing-sm)', fontSize: 'var(--font-size-aux)', color: branchError ? 'var(--color-danger, #c0392b)' : 'var(--color-text-muted)' }}>
                  {branchError || branchMsg}
                </p>
              )}

              {pendingLinkRefIds && pendingLinkRefIds.length > 0 && (
                <button
                  id="gp-q-retry-link"
                  onClick={handleRetryLink}
                  disabled={retryingLink}
                  style={{ background: 'none', border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-tag)', padding: '5px 10px', cursor: 'pointer', fontSize: 'var(--font-size-aux)', color: 'var(--color-text)' }}
                >
                  {retryingLink ? '重试中…' : '重试挂回问题'}
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <div style={{
          border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-tag)',
          padding: 'var(--spacing-sm) var(--spacing-md)',
        }}>
          <label htmlFor="gp-question-input" style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
            把当前想不清的问题立起来（资料、旧经验、思辨和结果都会围着它累积）
          </label>
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginTop: 6, flexWrap: 'wrap' }}>
            <input
              id="gp-question-input"
              value={questionInput}
              onChange={(e) => setQuestionInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleCreateQuestion(); }}
              placeholder="例如：这个参数真的影响模型结果吗？"
              style={{ flex: '1 1 260px', padding: '6px 8px', borderRadius: 'var(--radius-tag)', border: 'var(--stroke-main) solid var(--color-divider)', background: 'transparent', color: 'var(--color-text)' }}
            />
            <select
              id="gp-question-kind"
              value={questionKind}
              onChange={(e) => setQuestionKind(e.target.value)}
              style={{ padding: '6px 8px', borderRadius: 'var(--radius-tag)', border: 'var(--stroke-main) solid var(--color-divider)', background: 'transparent', color: 'var(--color-text)' }}
            >
              {QUESTION_KINDS.map((k) => (
                <option key={k.value} value={k.value}>{k.label}</option>
              ))}
            </select>
            <button
              id="gp-question-create"
              onClick={handleCreateQuestion}
              disabled={!questionInput.trim() || creating}
              style={{ padding: '6px 10px', cursor: 'pointer', borderRadius: 'var(--radius-tag)', border: 'var(--stroke-main) solid var(--color-accent)', background: 'transparent', color: 'var(--color-accent)' }}
            >
              {creating ? '创建中…' : '立这个问题'}
            </button>
          </div>
          {createError && (
            <p role="alert" style={{ margin: '6px 0 0', fontSize: 'var(--font-size-aux)', color: 'var(--color-danger, #c0392b)' }}>{createError}</p>
          )}
        </div>
      )}
    </div>
  );
}
