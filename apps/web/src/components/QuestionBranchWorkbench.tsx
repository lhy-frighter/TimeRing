/**
 * QuestionBranchWorkbench — P4/P10「一个问题，两次验证」（知识工作台内的正式入口）。
 *
 * 目标：让用户从工作台**打开同一个问题**（不是永远取最新一条），把两份有出处的材料、
 * 初始判断、两次验证行动、以及每轮的实际结果/反证/修订后的判断，全部记回原问题，
 * 冷重启后仍能按记录顺序回看「原先怎么想 → 两次验证发生了什么 → 现在怎么看」。
 *
 * 复用而非新造：
 * - 顺序与出处 = `question.answer_ref_ids`（既有保序字段），材料用 document / knowledge_unit，
 *   验证行动用 action，结果/反证用 reflection（`completion-note` / `gap_reason`），
 *   判断用 insight（`insight_status='candidate'`，修订版带 `previous_version_id`）；
 * - 所有写入走既有领域命令（CreateAction / CompleteAction / AddReflectionToCompletedAction /
 *   LinkQuestionAnswer / RecordQuestionJudgment），主进程单写者 + 回执后才算已保存；
 * - 回看只读主进程算出的 `GetQuestionBranch` DTO，renderer 不本地复算角色与失效。
 *
 * 铁律：材料、结果、反证都是**用户自己写/自己选**的；本组件不生成结论、不替用户判断
 * （宪法 #3/#7）。个人认识更新仍走 P13 的独立确认门，这里不产生 model。
 */
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { useKernel } from '../lib/kernel-context';
import {
  DataCommandError,
  createAction,
  completeAction,
  addReflectionToCompletedAction,
  linkQuestionAnswer,
  recordQuestionJudgment,
  getQuestionBranch,
  getQuestionBranchEntry,
  getKnowledgeWorkbenchSnapshot,
  type QuestionBranchView,
  type QuestionBranchEntryView,
  type QuestionBranchEntryDetail,
} from '../lib/data-command';

type Rec = Record<string, unknown>;

const ROLE_LABEL: Record<QuestionBranchEntryView['role'], string> = {
  material: '材料',
  verification: '验证行动',
  result: '实际结果',
  counter: '反证',
  judgment: '判断',
  note: '其他',
};

const INVALID_LABEL: Record<string, string> = {
  ERR_QUESTION_BRANCH_REF_REMOVED: '这条证据已被撤销，枝条上保留原位以便看清原先依据过什么',
  ERR_QUESTION_BRANCH_REF_MISSING: '这条引用已不可用（对象被归档或失效）',
  ERR_QUESTION_BRANCH_OWNER_INVALID: '它所属的验证行动已不可用',
  ERR_KNOWLEDGE_UNIT_UNAVAILABLE: '这条知识已不是已确认状态',
  ERR_KNOWLEDGE_SOURCE_MISSING: '这条知识失去了原文出处',
};

const CARD: CSSProperties = { padding: 14 };
const MUTED: CSSProperties = { fontSize: 12, color: 'var(--text-muted, rgba(0,0,0,0.55))' };

function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}
function asArr(v: unknown): Rec[] {
  return Array.isArray(v) ? (v as Rec[]) : [];
}
/** FNV-1a 32 位：仅用于派生幂等键，区分两条同长度的不同正文（非安全用途） */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export interface QuestionBranchWorkbenchProps {
  /** 全局数据变化时重读（冷重启后自然回到同一问题） */
  version: number;
}

export function QuestionBranchWorkbench({ version }: QuestionBranchWorkbenchProps) {
  const { experimentalFileStorage, applyRemoteCommit } = useKernel();

  const [questions, setQuestions] = useState<Rec[]>([]);
  const [documents, setDocuments] = useState<Rec[]>([]);
  const [units, setUnits] = useState<Rec[]>([]);
  /** 用户明确打开的那一个问题（不按「最新一条」猜） */
  const [openQuestionId, setOpenQuestionId] = useState<string>('');
  const [branch, setBranch] = useState<QuestionBranchView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>('');
  const [notice, setNotice] = useState<string>('');

  // 输入区
  const [materialIds, setMaterialIds] = useState<string[]>([]);
  const [judgmentDraft, setJudgmentDraft] = useState('');
  const [reviseOf, setReviseOf] = useState<string>('');
  const [actionTitle, setActionTitle] = useState('');
  const [resultFor, setResultFor] = useState<string>('');
  const [resultText, setResultText] = useState('');
  const [counterFor, setCounterFor] = useState<string>('');
  const [counterText, setCounterText] = useState('');
  /** 修订判断时可勾选的依据：材料 / 验证结果 / 反证（都必须是枝条上仍有效的条目） */
  const [evidenceIds, setEvidenceIds] = useState<string[]>([]);
  /** 已打开的那条记录（点「打开」后从主进程读回，不本地拼） */
  const [openDetail, setOpenDetail] = useState<QuestionBranchEntryDetail | null>(null);
  const [openRefId, setOpenRefId] = useState<string>('');

  const loadSources = useCallback(async () => {
    try {
      const s = await getKnowledgeWorkbenchSnapshot();
      const qs = asArr(s.questions);
      setQuestions(qs);
      setDocuments(asArr(s.documents).filter((d) => asStr(d.status) === 'active'));
      setUnits(asArr(s.units).filter((u) => asStr(u.status) === 'active' && asStr(u.knowledge_status) === 'confirmed'));
      setError('');
      // 没有显式选择时，默认打开最新一个问题（只是默认视图，不替用户改选择）
      setOpenQuestionId((cur) => {
        if (cur && qs.some((q) => asStr(q.id) === cur)) return cur;
        return qs.length ? asStr(qs[qs.length - 1].id) : '';
      });
    } catch (e) {
      const code = e instanceof DataCommandError ? e.code : 'ERR_UNKNOWN';
      setError(`读取问题与材料失败。（${code}）`);
    }
  }, []);

  const loadBranch = useCallback(async (questionId: string) => {
    if (!questionId) {
      setBranch(null);
      return;
    }
    try {
      const b = await getQuestionBranch(questionId);
      setBranch(b);
    } catch (e) {
      const code = e instanceof DataCommandError ? e.code : 'ERR_UNKNOWN';
      setBranch(null);
      if (code !== 'ERR_NOT_FOUND') setError(`读取问题枝条失败。（${code}）`);
    }
  }, []);

  useEffect(() => { void loadSources(); }, [loadSources, version]);
  useEffect(() => { void loadBranch(openQuestionId); }, [loadBranch, openQuestionId, version]);

  const openQuestion = useMemo(
    () => questions.find((q) => asStr(q.id) === openQuestionId) ?? null,
    [questions, openQuestionId],
  );

  /** 枝条上已挂的验证行动（用于「记结果」「记反证」的选择器） */
  const verificationActions = useMemo(
    () => (branch?.entries ?? []).filter((e) => e.role === 'verification' && e.state === 'live'),
    [branch],
  );
  /** 枝条上已有的判断（用于「修订」时选上一版） */
  const judgmentEntries = useMemo(
    () => (branch?.entries ?? []).filter((e) => e.role === 'judgment' && e.state === 'live'),
    [branch],
  );
  /** 已挂过的材料（避免重复挂） */
  const linkedMaterialIds = useMemo(
    () => new Set((branch?.entries ?? []).filter((e) => e.role === 'material').map((e) => e.ref_id)),
    [branch],
  );
  /**
   * 可作为判断依据的枝条条目：仍有效的材料、实际结果、反证。
   *
   * 为什么不给「验证行动」和「上一版判断」：行动本身不是证据（证据是它完成后的结果与反证），
   * 上一版判断已经在 `previous_judgment_id` 里单独表达，混进依据会让「依据了什么」变糊。
   */
  const evidenceCandidates = useMemo(
    () => (branch?.entries ?? []).filter(
      (e) => e.state === 'live' && (e.role === 'material' || e.role === 'result' || e.role === 'counter'),
    ),
    [branch],
  );

  const run = useCallback(async (fn: () => Promise<string>) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const msg = await fn();
      setNotice(msg);
    } catch (e) {
      const code = e instanceof DataCommandError ? e.code : 'ERR_WRITE_FAILED';
      const detail = e instanceof Error ? e.message : '';
      setError(`${detail || '操作失败'}（${code}）`);
    } finally {
      setBusy(false);
    }
  }, []);

  /* ---------- 材料：把用户勾选的两份有出处的材料挂到这个问题上 ---------- */
  const handleLinkMaterials = useCallback(() => {
    const qid = openQuestionId;
    const ids = materialIds.filter((id) => !linkedMaterialIds.has(id));
    if (!qid || ids.length === 0) return;
    void run(async () => {
      const r = await linkQuestionAnswer(
        { question_id: qid, answer_ref_ids: ids },
        { idempotencyKey: `q-branch-materials:${qid}:${ids.slice().sort().join(',')}` },
      );
      if (r.receipt) applyRemoteCommit({ receipt: r.receipt, objects: r.objects ?? [], events: r.events ?? [] });
      setMaterialIds([]);
      await loadBranch(qid);
      return `已把 ${ids.length} 份材料挂到这个问题上。`;
    });
  }, [openQuestionId, materialIds, linkedMaterialIds, run, applyRemoteCommit, loadBranch]);

  /* ---------- 验证行动：创建并把行动挂回原问题 ---------- */
  const handleCreateVerification = useCallback(() => {
    const title = actionTitle.trim();
    const qid = openQuestionId;
    if (!title || !qid) return;
    void run(async () => {
      const created = await createAction(
        { title, action_kind: 'experiment' },
        { idempotencyKey: `q-branch-verify:${qid}:${fnv1a(title)}` },
      );
      applyRemoteCommit({ receipt: created.receipt, objects: [created.object], events: [created.event] });
      const createdId = asStr((created.object as Rec).id);
      if (!createdId) throw new DataCommandError('ERR_WRITE_FAILED', '行动已创建，但没有返回记录编号');
      const lr = await linkQuestionAnswer(
        { question_id: qid, answer_ref_ids: [createdId] },
        { idempotencyKey: `q-branch-link:${qid}:${createdId}` },
      );
      if (lr.receipt) applyRemoteCommit({ receipt: lr.receipt, objects: lr.objects ?? [], events: lr.events ?? [] });
      setActionTitle('');
      await loadBranch(qid);
      return '已创建一条验证行动并挂回这个问题。';
    });
  }, [actionTitle, openQuestionId, run, applyRemoteCommit, loadBranch]);

  /* ---------- 实际结果：完成行动时写下发生了什么，并把结果复盘挂回问题 ---------- */
  const handleRecordResult = useCallback(() => {
    const actionId = resultFor;
    const text = resultText.trim();
    const qid = openQuestionId;
    if (!actionId || !text || !qid) return;
    void run(async () => {
      const done = await completeAction(
        { action_id: actionId, completion_mode: 'brief', result_note: text },
        { idempotencyKey: `q-branch-result:${actionId}:${fnv1a(text)}` },
      );
      applyRemoteCommit({ receipt: done.receipt, objects: done.objects, events: done.events });
      const note = done.objects.find((o) => asStr((o as Rec).type) === 'reflection');
      const noteId = note ? asStr((note as Rec).id) : '';
      if (noteId) {
        const lr = await linkQuestionAnswer(
          { question_id: qid, answer_ref_ids: [noteId] },
          { idempotencyKey: `q-branch-link:${qid}:${noteId}` },
        );
        if (lr.receipt) applyRemoteCommit({ receipt: lr.receipt, objects: lr.objects ?? [], events: lr.events ?? [] });
      }
      setResultText('');
      await loadBranch(qid);
      return '已记下这次实际发生了什么，并挂回这个问题。';
    });
  }, [resultFor, resultText, openQuestionId, run, applyRemoteCommit, loadBranch]);

  /* ---------- 反证：给已完成的行动补一条「哪里没按预期」，挂回问题 ---------- */
  const handleRecordCounter = useCallback(() => {
    const actionId = counterFor;
    const text = counterText.trim();
    const qid = openQuestionId;
    if (!actionId || !text || !qid) return;
    void run(async () => {
      const r = await addReflectionToCompletedAction(
        // gap_reason 是知行差距分类的枚举 id（services/gap-taxonomy.ts 的 GAP_REASONS），
        // 不是自由文本——写中文短语会被 Schema 拒成 ERR_PAYLOAD。
        { action_id: actionId, content: text, gap_reason: 'hypothesis-disconfirmed', next_resolution: 'adjust-method', reflection_source: 'freeform' },
        { idempotencyKey: `q-branch-counter:${actionId}:${fnv1a(text)}` },
      );
      if (r.receipt) applyRemoteCommit({ receipt: r.receipt, objects: r.objects ?? [], events: r.events ?? [] });
      const refl = r.reflection ? asStr((r.reflection as Rec).id) : '';
      if (refl) {
        const lr = await linkQuestionAnswer(
          { question_id: qid, answer_ref_ids: [refl] },
          { idempotencyKey: `q-branch-link:${qid}:${refl}` },
        );
        if (lr.receipt) applyRemoteCommit({ receipt: lr.receipt, objects: lr.objects ?? [], events: lr.events ?? [] });
      }
      setCounterText('');
      await loadBranch(qid);
      return '已记下这条反证，并挂回这个问题。';
    });
  }, [counterFor, counterText, openQuestionId, run, applyRemoteCommit, loadBranch]);

  /* ---------- 判断：首版或修订版，记回原问题（产出 insight 候选） ---------- */
  const handleRecordJudgment = useCallback(() => {
    const content = judgmentDraft.trim();
    const qid = openQuestionId;
    if (!content || !qid) return;
    void run(async () => {
      // 依据的优先级：用户显式勾选 > 本次新挂的材料 > 枝条上已有的活材料。
      // 「勾选」是这一版新增的能力——修订判断时把刚记录的实际结果和反证一并选上，
      // 否则新判断落盘只引用了原材料，用户刚做完的两次验证在依据里看不到。
      const support = evidenceIds.length
        ? evidenceIds
        : materialIds.length
          ? materialIds
          : (branch?.entries ?? []).filter((e) => e.role === 'material' && e.state === 'live').map((e) => e.ref_id);
      const r = await recordQuestionJudgment(
        {
          question_id: qid,
          content,
          supporting_evidence_ids: support,
          ...(reviseOf ? { previous_judgment_id: reviseOf } : {}),
        },
        { idempotencyKey: `q-branch-judgment:${qid}:${reviseOf || 'first'}:${fnv1a(content)}` },
      );
      if (r.receipt) applyRemoteCommit({ receipt: r.receipt, objects: r.objects ?? [], events: r.events ?? [] });
      setJudgmentDraft('');
      setReviseOf('');
      setEvidenceIds([]);
      await loadBranch(qid);
      return reviseOf ? '已记下修订后的判断，旧版本保留在枝条上。' : '已记下初始判断，挂在原问题上。';
    });
  }, [judgmentDraft, openQuestionId, materialIds, evidenceIds, branch, reviseOf, run, applyRemoteCommit, loadBranch]);

  /* ---------- 打开出处：从主进程读回这条记录的实际内容 ---------- */
  const handleOpenEntry = useCallback((refId: string) => {
    if (!refId || !openQuestionId) return;
    if (openRefId === refId) { setOpenRefId(''); setOpenDetail(null); return; }
    void run(async () => {
      // 必须带上问题身份：主进程要核验这条记录确实属于这条枝条。
      // 只按记录 ID 打开，等于把「归属」交给调用方自己保证。
      const d = await getQuestionBranchEntry(openQuestionId, refId);
      setOpenDetail(d);
      setOpenRefId(refId);
      return '';
    });
  }, [openQuestionId, openRefId, run]);

  if (!experimentalFileStorage) {
    return null;
  }

  const materialCandidates = [...documents, ...units];
  const titleOf = (o: Rec) => asStr(o.title) || asStr(o.content).slice(0, 40) || asStr(o.id);

  return (
    <section className="gp-card" style={CARD} aria-label="一个问题，两次验证" data-testid="gp-question-branch-workbench">
      <h3 style={{ margin: '0 0 6px', fontSize: 14 }}>一个问题，两次验证</h3>
      <p style={{ ...MUTED, marginTop: 0 }} data-testid="gp-qb-intro">
        打开同一个问题，挂两份有出处的材料，写下初始判断，做两次验证，再把实际结果、反证和修订后的判断记回原问题。
        这里不替你下结论；个人认识更新仍走成长页的确认门。
      </p>

      {error && (
        <p style={{ fontSize: 12, color: '#b45309' }} data-testid="gp-qb-error">{error}</p>
      )}
      {notice && (
        <p style={{ fontSize: 12 }} data-testid="gp-qb-notice">{notice}</p>
      )}

      {/* ── 打开同一个问题 ── */}
      <div style={{ marginTop: 10 }}>
        <label htmlFor="gp-qb-question" style={MUTED}>打开哪个问题</label>
        <select
          id="gp-qb-question"
          data-testid="gp-qb-question"
          value={openQuestionId}
          onChange={(e) => { setOpenQuestionId(e.target.value); setMaterialIds([]); }}
          disabled={busy || questions.length === 0}
          style={{ display: 'block', width: '100%', marginTop: 4 }}
        >
          {questions.length === 0 && <option value="">还没有问题（先在「此刻」记下一个）</option>}
          {questions.map((q) => (
            <option key={asStr(q.id)} value={asStr(q.id)}>
              {asStr(q.content).slice(0, 60) || asStr(q.id)}
            </option>
          ))}
        </select>
        {openQuestion && (
          <p style={{ ...MUTED, marginTop: 6 }} data-testid="gp-qb-question-status">
            状态：{asStr(openQuestion.question_status, 'open')} · 已记录 {branch?.entries.length ?? 0} 项 · 材料 {branch?.live_material_count ?? 0} 份有效
          </p>
        )}
      </div>

      {/* ── 枝条回看（按记录顺序） ── */}
      {branch && (
        <div style={{ marginTop: 14 }} data-testid="gp-qb-branch">
          <div style={{ ...MUTED, marginBottom: 6 }}>
            按记录顺序回看（{branch.entries.length} 项{branch.has_invalid ? ' · 含已失效引用' : ''}）
          </div>
          <ol style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {branch.entries.map((e) => (
              <li
                key={`${e.ref_id}:${e.position}`}
                data-testid="gp-qb-entry"
                data-role={e.role}
                data-state={e.state}
                data-ref-id={e.ref_id}
              >
                <div style={{ fontSize: 12 }}>
                  <strong>{ROLE_LABEL[e.role]}</strong>
                  {e.counter_evidence ? '（反证）' : ''}
                  {e.revises ? '（修订上一版判断）' : ''}
                  {e.state === 'invalid' && (
                    <span style={{ color: '#b45309' }} data-testid="gp-qb-entry-invalid">
                      {' '}— {INVALID_LABEL[e.invalid_reason ?? ''] ?? '这条引用已失效'}
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 12 }} data-testid="gp-qb-entry-title">{e.title || '（无标题）'}</div>
                {e.excerpt && (
                  <div style={{ ...MUTED }} data-testid="gp-qb-entry-excerpt">{e.excerpt}</div>
                )}
                <details data-testid="gp-qb-entry-source">
                  <summary style={{ ...MUTED, cursor: 'pointer' }}>出处</summary>
                  <div style={{ ...MUTED, marginTop: 4 }} data-testid="gp-qb-entry-provenance">
                    对象：{e.type} · {e.ref_id}
                    {e.provenance.location_count > 0 ? ` · 原文定位 ${e.provenance.location_count} 处` : ''}
                    {e.provenance.source_document_ids.length > 0
                      ? ` · 来源文档 ${e.provenance.source_document_ids.join('、')}`
                      : ''}
                  </div>
                  {e.provenance.excerpts.length > 0 && (
                    <ul style={{ ...MUTED, margin: '4px 0 0', paddingLeft: 16 }} data-testid="gp-qb-entry-excerpts">
                      {e.provenance.excerpts.map((x, i) => (
                        <li key={`${e.ref_id}:ex:${i}`}>{x}</li>
                      ))}
                    </ul>
                  )}
                  <button
                    type="button"
                    className="gp-btn"
                    style={{ marginTop: 6 }}
                    data-testid="gp-qb-entry-open"
                    data-open-ref-id={e.ref_id}
                    disabled={busy}
                    onClick={() => handleOpenEntry(e.ref_id)}
                  >
                    {openRefId === e.ref_id ? '收起记录' : '打开这条记录'}
                  </button>
                  {openRefId === e.ref_id && openDetail && (
                    <div
                      data-testid="gp-qb-entry-detail"
                      data-open-kind={openDetail.open_kind}
                      style={{
                        marginTop: 6,
                        padding: 8,
                        borderRadius: 8,
                        border: '1px solid var(--border-subtle, rgba(0,0,0,0.08))',
                        background: 'var(--surface-sunken, rgba(0,0,0,0.02))',
                        fontSize: 12,
                      }}
                    >
                      <div data-testid="gp-qb-detail-title" style={{ fontWeight: 600 }}>
                        {openDetail.title || '（无标题）'}
                      </div>
                      {openDetail.unavailable_reason && (
                        <div style={{ color: '#b45309' }} data-testid="gp-qb-detail-unavailable">
                          这条记录现在读不全：{INVALID_LABEL[openDetail.unavailable_reason] ?? '这条引用已失效'}
                          <span style={MUTED}>（{openDetail.unavailable_reason}）</span>
                        </div>
                      )}
                      {openDetail.body && (
                        <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }} data-testid="gp-qb-detail-body">
                          {openDetail.body}
                        </div>
                      )}
                      {openDetail.source_excerpts.length > 0 && (
                        <ul style={{ margin: '4px 0 0', paddingLeft: 16 }} data-testid="gp-qb-detail-excerpts">
                          {openDetail.source_excerpts.map((x, i) => (
                            <li key={`d:${openDetail.ref_id}:${i}`}>{x}</li>
                          ))}
                        </ul>
                      )}
                      <div style={{ ...MUTED, marginTop: 4 }} data-testid="gp-qb-detail-meta">
                        {openDetail.type}
                        {openDetail.owner_action_id ? ` · 来自行动 ${openDetail.owner_action_id}` : ''}
                        {openDetail.gap_reason ? ` · 差距 ${openDetail.gap_reason}` : ''}
                        {openDetail.next_resolution ? ` · 下一步 ${openDetail.next_resolution}` : ''}
                      </div>
                      {openDetail.supports_detail.length > 0 && (
                        <div style={{ ...MUTED, marginTop: 4 }} data-testid="gp-qb-detail-supports">
                          依据：
                          {openDetail.supports_detail.map((s, i) => (
                            <span
                              key={`ds:${openDetail.ref_id}:${s.ref_id}`}
                              data-testid={
                                s.state === 'invalid' ? 'gp-qb-detail-supports-invalid' : 'gp-qb-detail-supports-live'
                              }
                              data-support-ref-id={s.ref_id}
                              style={s.state === 'invalid' ? { color: '#b45309' } : undefined}
                            >
                              {i > 0 ? '、' : ''}
                              {ROLE_LABEL[s.role] ?? '记录'}
                              {s.title ? `「${s.title.slice(0, 20)}」` : ''}
                              {s.state === 'invalid'
                                ? `（已失效：${INVALID_LABEL[s.invalid_reason ?? ''] ?? '这条引用已失效'}）`
                                : ''}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </details>
                {(e.supports_detail.length > 0 || e.supports.length > 0) && (
                  <div style={{ ...MUTED, marginTop: 2 }} data-testid="gp-qb-entry-supports">
                    依据：
                    {(e.supports_detail.length > 0
                      ? e.supports_detail
                      : e.supports.map((id) => ({
                          ref_id: id,
                          state: 'invalid' as const,
                          invalid_reason: 'ERR_QUESTION_BRANCH_REF_REMOVED',
                          role: 'note' as const,
                          title: '',
                        }))
                    ).map((s, i) => {
                      const target = (branch?.entries ?? []).find((x) => x.ref_id === s.ref_id);
                      const name = s.title || target?.title || '';
                      const label = `${ROLE_LABEL[s.role] ?? '记录'}${name ? `「${name.slice(0, 20)}」` : ''}`;
                      // 失效项保留原位、只说明原因：这条依据确实被引用过，
                      // 只是现在读不到正文了。静默去掉会让「依据」条数对不上。
                      if (s.state === 'invalid') {
                        return (
                          <span
                            key={`s:${e.ref_id}:${s.ref_id}`}
                            data-testid="gp-qb-entry-supports-invalid"
                            data-support-ref-id={s.ref_id}
                            style={{ color: '#b45309', marginRight: 8 }}
                          >
                            {i > 0 ? '、' : ''}
                            {label}（已失效：{INVALID_LABEL[s.invalid_reason ?? ''] ?? '这条引用已失效'}）
                          </span>
                        );
                      }
                      return (
                        <span key={`s:${e.ref_id}:${s.ref_id}`} data-testid="gp-qb-entry-supports-live" data-support-ref-id={s.ref_id}>
                          {i > 0 ? '、' : ''}
                          {label}
                        </span>
                      );
                    })}
                  </div>
                )}
              </li>
            ))}
            {branch.entries.length === 0 && (
              <li style={MUTED} data-testid="gp-qb-empty">这条问题还没有记录任何东西。</li>
            )}
          </ol>
        </div>
      )}

      {/* ── 材料 ── */}
      {openQuestionId && (
        <div style={{ marginTop: 14 }} data-testid="gp-qb-materials">
          <div style={{ ...MUTED, marginBottom: 6 }}>挂两份有出处的材料（原稿或已确认知识）</div>
          <div style={{ maxHeight: 140, overflowY: 'auto', border: '1px solid var(--border-subtle, rgba(0,0,0,0.08))', borderRadius: 8, padding: 8 }}>
            {materialCandidates.map((o) => {
              const id = asStr(o.id);
              const linked = linkedMaterialIds.has(id);
              return (
                <label key={id} style={{ display: 'block', fontSize: 12, opacity: linked ? 0.5 : 1 }}>
                  <input
                    type="checkbox"
                    data-testid="gp-qb-material-option"
                    data-material-id={id}
                    checked={materialIds.includes(id) || linked}
                    disabled={busy || linked}
                    onChange={(e) => {
                      setMaterialIds((cur) => (e.target.checked ? [...cur, id] : cur.filter((x) => x !== id)));
                    }}
                  />{' '}
                  {titleOf(o)}{linked ? '（已挂上）' : ''}
                </label>
              );
            })}
            {materialCandidates.length === 0 && <span style={MUTED}>还没有可用的原稿或已确认知识。</span>}
          </div>
          <button
            type="button"
            className="gp-btn"
            style={{ marginTop: 8 }}
            data-testid="gp-qb-link-materials"
            disabled={busy || materialIds.filter((id) => !linkedMaterialIds.has(id)).length === 0}
            onClick={handleLinkMaterials}
          >
            挂到这个问题
          </button>
        </div>
      )}

      {/* ── 初始判断 / 修订判断 ── */}
      {openQuestionId && (
        <div style={{ marginTop: 14 }} data-testid="gp-qb-judgment">
          <div style={{ ...MUTED, marginBottom: 6 }}>你的判断（先记下原先怎么想，之后可修订）</div>
          <textarea
            data-testid="gp-qb-judgment-input"
            value={judgmentDraft}
            onChange={(e) => setJudgmentDraft(e.target.value)}
            placeholder="比如：我认为先画变量关系图再开始检验，会比直接上手更快。"
            rows={3}
            style={{ width: '100%', boxSizing: 'border-box' }}
          />
          {judgmentEntries.length > 0 && (
            <label style={{ ...MUTED, display: 'block', marginTop: 6 }}>
              修订哪一版（留空 = 记为新的初始判断）
              <select
                data-testid="gp-qb-judgment-revise"
                value={reviseOf}
                onChange={(e) => setReviseOf(e.target.value)}
                style={{ display: 'block', width: '100%', marginTop: 4 }}
              >
                <option value="">不修订，记为新判断</option>
                {judgmentEntries.map((e) => (
                  <option key={e.ref_id} value={e.ref_id}>{e.title.slice(0, 50)}</option>
                ))}
              </select>
            </label>
          )}
          {evidenceCandidates.length > 0 && (
            <div style={{ marginTop: 8 }} data-testid="gp-qb-evidence-picker">
              <div style={{ ...MUTED, marginBottom: 4 }}>
                这条判断依据了什么（可多选：材料、实际结果、反证）
              </div>
              <div
                style={{
                  maxHeight: 120,
                  overflowY: 'auto',
                  border: '1px solid var(--border-subtle, rgba(0,0,0,0.08))',
                  borderRadius: 8,
                  padding: 8,
                }}
              >
                {evidenceCandidates.map((e) => (
                  <label key={`ev:${e.ref_id}`} style={{ display: 'block', fontSize: 12 }}>
                    <input
                      type="checkbox"
                      data-testid="gp-qb-evidence-option"
                      data-evidence-id={e.ref_id}
                      data-evidence-role={e.role}
                      checked={evidenceIds.includes(e.ref_id)}
                      disabled={busy}
                      onChange={(ev) => {
                        const on = ev.target.checked;
                        setEvidenceIds((cur) => (on ? [...cur, e.ref_id] : cur.filter((x) => x !== e.ref_id)));
                      }}
                    />{' '}
                    {ROLE_LABEL[e.role]}：{e.title.slice(0, 46) || '（无标题）'}
                  </label>
                ))}
              </div>
              <div style={{ ...MUTED, marginTop: 4 }} data-testid="gp-qb-evidence-summary">
                {evidenceIds.length === 0
                  ? '没有勾选时，默认引用这条枝条上已有的材料。'
                  : `已选 ${evidenceIds.length} 条依据。`}
              </div>
            </div>
          )}
          <button
            type="button"
            className="gp-btn gp-btn-primary"
            style={{ marginTop: 8 }}
            data-testid="gp-qb-judgment-save"
            disabled={busy || !judgmentDraft.trim()}
            onClick={handleRecordJudgment}
          >
            {reviseOf ? '记下修订后的判断' : '记下判断'}
          </button>
        </div>
      )}

      {/* ── 验证行动 ── */}
      {openQuestionId && (
        <div style={{ marginTop: 14 }} data-testid="gp-qb-verification">
          <div style={{ ...MUTED, marginBottom: 6 }}>加一次验证行动（做完后回到这里记结果）</div>
          <input
            data-testid="gp-qb-action-input"
            value={actionTitle}
            onChange={(e) => setActionTitle(e.target.value)}
            placeholder="比如：做一次灵敏度分析练习"
            style={{ width: '100%', boxSizing: 'border-box' }}
          />
          <button
            type="button"
            className="gp-btn"
            style={{ marginTop: 8 }}
            data-testid="gp-qb-action-create"
            disabled={busy || !actionTitle.trim()}
            onClick={handleCreateVerification}
          >
            创建并挂回这个问题
          </button>

          {verificationActions.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <label style={{ ...MUTED, display: 'block' }}>
                记这次实际发生了什么
                <select
                  data-testid="gp-qb-result-action"
                  value={resultFor}
                  onChange={(e) => setResultFor(e.target.value)}
                  style={{ display: 'block', width: '100%', marginTop: 4 }}
                >
                  <option value="">选择一条验证行动</option>
                  {verificationActions.map((e) => (
                    <option key={e.ref_id} value={e.ref_id}>{e.title.slice(0, 50)}</option>
                  ))}
                </select>
              </label>
              <textarea
                data-testid="gp-qb-result-input"
                value={resultText}
                onChange={(e) => setResultText(e.target.value)}
                placeholder="比如：把三个关键因子的清单整理出来了，但没覆盖交互影响。"
                rows={2}
                style={{ width: '100%', boxSizing: 'border-box', marginTop: 6 }}
              />
              <button
                type="button"
                className="gp-btn"
                style={{ marginTop: 8 }}
                data-testid="gp-qb-result-save"
                disabled={busy || !resultFor || !resultText.trim()}
                onClick={handleRecordResult}
              >
                完成并记下结果
              </button>

              <label style={{ ...MUTED, display: 'block', marginTop: 12 }}>
                补一条反证（哪里没按预期）
                <select
                  data-testid="gp-qb-counter-action"
                  value={counterFor}
                  onChange={(e) => setCounterFor(e.target.value)}
                  style={{ display: 'block', width: '100%', marginTop: 4 }}
                >
                  <option value="">选择一条已完成行动</option>
                  {verificationActions.map((e) => (
                    <option key={e.ref_id} value={e.ref_id}>{e.title.slice(0, 50)}</option>
                  ))}
                </select>
              </label>
              <textarea
                data-testid="gp-qb-counter-input"
                value={counterText}
                onChange={(e) => setCounterText(e.target.value)}
                placeholder="比如：第二次只改了一个因子，还是没排除交互影响。"
                rows={2}
                style={{ width: '100%', boxSizing: 'border-box', marginTop: 6 }}
              />
              <button
                type="button"
                className="gp-btn"
                style={{ marginTop: 8 }}
                data-testid="gp-qb-counter-save"
                disabled={busy || !counterFor || !counterText.trim()}
                onClick={handleRecordCounter}
              >
                记下反证
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
