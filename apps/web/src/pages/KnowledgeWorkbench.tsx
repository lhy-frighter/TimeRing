// @persistence-group: browser_storage
// M4 步 4A：知识工作台——「一根完整知识枝条」K0 资料 → K1 候选 → K2 分组 → K3 确认知识 → K4 实践证据。
// 纪律（卡片 §3.1/§3.3/§C）：AI 只提候选不代确认；K1 确认前绝不进对象桶；
// 事件与 K4 不复制知识正文/原文摘录/实践结果；措辞不夸大（候选/你的确认/在这个情境中有效）。

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  DataCommandError,
  knowledgePreview,
  proposeKnowledgeUnit,
  confirmKnowledgeUnit,
  rejectKnowledgeUnit,
  createKnowledgeCollection,
  addKnowledgeUnitToCollection,
  removeKnowledgeUnitFromCollection,
  recordKnowledgePractice,
  addKnowledgeCounterEvidence,
  getKnowledgeInsights,
  getKnowledgeContextPackagePreview,
  getKnowledgeWorkbenchSnapshot,
  agentRunRunStatus,
  agentRunCancel,
  type AgentRunSummaryView,
  type AgentProjectionCommitmentView,
  type KnowledgeInsights,
  type KnowledgePreviewPoint,
  type KnowledgeWorkbenchSnapshot,
} from '../lib/data-command';
import type { ContextPackagePreview } from '@growth-partner/kernel';
import { useKernel } from '../lib/kernel-context';
import { openArchiveSettings } from '../lib/open-archive';
import { isStorageGate, storageGateCopy } from '../lib/storage-gate-copy';
import { saveActionDraft } from '../lib/action-drafts';
import { enqueueAgentRun, scheduleQueuePump, waitForQueueRun } from '../lib/agent-run-queue';
import { QuestionBranchWorkbench } from '../components/QuestionBranchWorkbench';
import '../styles/knowledge-v6.css';

type Rec = Record<string, unknown>;

const KIND_LABEL: Record<string, string> = {
  fact: '事实',
  concept: '概念',
  method: '方法',
  viewpoint: '观点',
  question: '问题',
  term: '术语',
};

const PRACTICE_LABEL: Record<string, string> = {
  tried: '尝试过',
  contextually_effective: '在这个情境中有效',
  revised_by_evidence: '被新证据修正',
};

function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}
function asNum(v: unknown): number | null {
  return typeof v === 'number' ? v : null;
}
function asArr(v: unknown): Rec[] {
  return Array.isArray(v) ? (v as Rec[]) : [];
}

function documentRecency(document: Rec): number {
  const metadata = document.metadata && typeof document.metadata === 'object' ? document.metadata as Rec : {};
  const candidates = [document.last_used_at, document.last_opened_at, document.updated_at, document.created_at, metadata.imported_at];
  for (const candidate of candidates) {
    const timestamp = typeof candidate === 'number' ? candidate : typeof candidate === 'string' ? Date.parse(candidate) : 0;
    if (Number.isFinite(timestamp) && timestamp > 0) return timestamp;
  }
  return 0;
}

export function KnowledgeWorkbench({ onOpenChat, onOpenImport, onOpenLibrary, onOpenSyllabus }: { onOpenChat?: (mode: 'reflect', seedText: string) => void; onOpenImport?: () => void; onOpenLibrary?: () => void; onOpenSyllabus?: () => void } = {}) {
  const { version, desktop, experimentalFileStorage } = useKernel();
  const [snap, setSnap] = useState<KnowledgeWorkbenchSnapshot | null>(null);
  const [needsArchive, setNeedsArchive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** P1：机会按钮的非错误反馈（放入草稿、打开记录等），与 error 分开以免误报 */
  const [notice, setNotice] = useState<string | null>(null);
  const [drafting, setDrafting] = useState(false);

  // 左栏选择
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [documentQuery, setDocumentQuery] = useState('');
  const [selectedCollectionId, setSelectedCollectionId] = useState<string | null>(null);
  // K1 预览（零写入）
  const [preview, setPreview] = useState<KnowledgePreviewPoint[] | null>(null);
  const [previewDigest, setPreviewDigest] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  // K2 分组创建
  const [newCollectionTitle, setNewCollectionTitle] = useState('');
  // 右栏详情
  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(null);
  /** 从已收录知识回到同源、同偏移的原句；只定位既有零写入预览，不额外下发原文。 */
  const [sourceReturn, setSourceReturn] = useState<{ documentId: string; lineNumber: number | null; charPosition: number | null } | null>(null);
  // K4 表单（实践证据挂在当前选中的已确认知识上）
  const [practiceActionId, setPracticeActionId] = useState<string | null>(null);
  const [practiceReflectionId, setPracticeReflectionId] = useState<string | null>(null);
  const [practiceResult, setPracticeResult] = useState('');
  const [practiceStatus, setPracticeStatus] = useState<'tried' | 'contextually_effective' | 'revised_by_evidence'>('tried');

  // M4 Step 4B：关系 / 机会 / 情境草案一律由主进程调 kernel 权威纯函数产出，
  // renderer 只消费 DTO（不再本地复算，避免候选 ID 与内核分叉）。
  const [insights, setInsights] = useState<KnowledgeInsights | null>(null);

  const loadSnapshot = useCallback(async () => {
    try {
      const s = await getKnowledgeWorkbenchSnapshot();
      setSnap(s);
      setNeedsArchive(false);
      setError(null);
    } catch (e) {
      const code = e instanceof DataCommandError ? e.code : 'ERR_UNKNOWN';
      setNeedsArchive(isStorageGate(code));
      setError(isStorageGate(code) ? null : '暂时无法读取资料，请稍后重试。');
    }
  }, []);

  // 桌面旧档案与网页都能使用资料库，但没有文件档案时不能请求知识整理数据。
  useEffect(() => {
    if (experimentalFileStorage) void loadSnapshot();
  }, [experimentalFileStorage, loadSnapshot, version]);

  // 选中来源后加载 K1 候选预览（只读，零写入）
  useEffect(() => {
    setPreview(null);
    setPreviewDigest(null);
    if (!selectedDocId) return;
    let cancelled = false;
    setPreviewLoading(true);
    knowledgePreview(selectedDocId)
      .then((res) => {
        if (cancelled) return;
        if (res.ok) {
          setPreview(res.points ?? []);
          setPreviewDigest(res.source_digest ?? null);
        } else {
          setPreview([]);
          setError(res.message ?? '提取知识候选失败。');
        }
      })
      .catch((e) => {
        if (cancelled) return;
        setPreview([]);
        const code = e instanceof DataCommandError ? e.code : 'ERR_UNKNOWN';
        setError(`提取知识候选失败。（${code}）`);
      })
      .finally(() => { if (!cancelled) setPreviewLoading(false); });
    return () => { cancelled = true; };
  }, [selectedDocId]);

  useEffect(() => {
    if (!sourceReturn || sourceReturn.documentId !== selectedDocId || previewLoading || !preview) return;
    const point = preview.find((candidate) => candidate.lineNumber === sourceReturn.lineNumber
      && candidate.charPosition === sourceReturn.charPosition);
    if (!point) {
      setNotice('已回到来源资料，没找到原来的段落。可展开「来源校验」核对。');
      return;
    }
    setNotice('已定位到原文摘录。');
    const frame = requestAnimationFrame(() => {
      const element = document.getElementById(`gp-knowledge-origin-${point.knowledgeId}`);
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      element?.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
      element?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [preview, previewLoading, selectedDocId, sourceReturn]);

  const documents = useMemo(() => asArr(snap?.documents), [snap]);
  const visibleDocuments = useMemo(() => {
    const query = documentQuery.trim().toLocaleLowerCase();
    return documents
      .slice()
      .sort((a, b) => documentRecency(b) - documentRecency(a))
      .filter((document) => !query || `${asStr(document.title)} ${asStr(document.filename)}`.toLocaleLowerCase().includes(query));
  }, [documents, documentQuery]);
  const collections = useMemo(() => asArr(snap?.collections), [snap]);
  const units = useMemo(() => asArr(snap?.units), [snap]);
  const practices = useMemo(() => asArr(snap?.practices), [snap]);
  const proposals = useMemo(() => asArr(snap?.proposals), [snap]);
  const actions = useMemo(() => asArr(snap?.actions), [snap]);
  const reflections = useMemo(() => asArr(snap?.reflections), [snap]);

  /** K1：候选只来自本来源的 ProposalRecord（model_used 以 knowledge- 开头） */
  const pendingProposalsForDoc = useMemo(() => {
    if (!selectedDocId) return [];
    return proposals.filter((p) => {
      const po = (p.proposed_object ?? {}) as Rec;
      const locs = asArr(po.source_locations);
      const docId = asStr(locs[0]?.source_document_id);
      return asStr(p.proposal_status) === 'pending' && docId === selectedDocId;
    });
  }, [proposals, selectedDocId]);

  /** 已确认知识（K3）：按当前选择过滤（分组视图展示全部已确认知识以便挑选入集，来源视图按来源过滤） */
  const visibleUnits = useMemo(() => {
    // 分组视图：展示全部已确认知识，逐条「加入分组 / 移出分组」——否则空分组永远看不到可加入的第一条。
    if (selectedCollectionId) return units;
    if (selectedDocId) {
      return units.filter((u) => asArr(u.source_document_ids).map((x) => asStr(x)).includes(selectedDocId));
    }
    return units;
  }, [units, collections, selectedCollectionId, selectedDocId]);

  const selectedUnit = useMemo(
    () => units.find((u) => u.id === selectedUnitId) ?? null,
    [units, selectedUnitId],
  );

  /** K4：已完成行动（done 且 active） */
  const doneActions = useMemo(
    () => actions.filter((a) => asStr(a.action_status) === 'done' && asStr(a.status) === 'active'),
    [actions],
  );
  const reflectionsForAction = useCallback(
    (actionId: string) => reflections.filter(
      (r) => asStr(r.action_ref_id) === actionId && asStr(r.status) === 'active',
    ),
    [reflections],
  );
  /** 某知识的实践证据（K4 投影视图，不复制正文） */
  const practicesForUnit = useCallback(
    (unitId: string) => practices.filter((p) => asStr(p.knowledge_unit_id) === unitId),
    [practices],
  );

  /* ────── M4 Step 4B：关系候选 / 机会视图 / 情境草案（读时视图，零写入） ────── */

  /** B1：用户明确选择的 anchor 知识（关系候选与情境草案的焦点）；未选保持安静 */
  const [anchorUnitId, setAnchorUnitId] = useState<string>('');
  /** B3：用户显式选入本次参考范围的对象 ID（默认只含 anchor，其余必须逐条显式选择） */
  const [contextSelectedIds, setContextSelectedIds] = useState<string[]>([]);

  /**
   * B1/B2/B3：关系候选、机会视图、情境草案一律由主进程调 kernel 三个权威纯函数产出。
   * renderer 只消费 DTO —— 保证 UI 与内核（以及将来 4C Harness）看到同一份 candidate/opportunity ID。
   */
  const loadInsights = useCallback(async () => {
    try {
      const res = await getKnowledgeInsights({
        ...(anchorUnitId ? { anchor_unit_id: anchorUnitId } : {}),
        context_selected_ids: contextSelectedIds,
      });
      setInsights(res);
    } catch {
      // 读不到时保持安静（不伪造候选/机会/草案），也不把原始异常带到界面
      setInsights(null);
    }
  }, [anchorUnitId, contextSelectedIds]);

  useEffect(() => {
    if (experimentalFileStorage) void loadInsights();
  }, [experimentalFileStorage, loadInsights, version]);

  const relationCandidates = insights?.relations ?? [];
  const opportunities = insights?.opportunities ?? [];
  const contextDraft = insights?.context_draft ?? null;

  /**
   * 4C：Context Package 交接边界——「本次将提供的参考范围」预览。
   * renderer 不构造 package：主进程活体核验后调 kernel 唯一编译器重算，这里只消费严格 DTO。
   * 停在交接点：只显示将提供哪些材料，不发送给 AI、不运行 Agent。
   */
  const [contextPackage, setContextPackage] = useState<ContextPackagePreview | null>(null);
  // A2 closeout P0-1：预览时主进程给出的活体投影承诺（renderer 不见正文，只持有承诺做 CAS）。
  const [agentProjection, setAgentProjection] = useState<AgentProjectionCommitmentView | null>(null);
  const loadContextPackage = useCallback(async () => {
    if (!anchorUnitId) {
      setContextPackage(null);
      setAgentProjection(null);
      return;
    }
    try {
      const res = await getKnowledgeContextPackagePreview({
        // 与 run 同 purpose（selection_commitment 绑定 purpose，预览与运行必须同口径，否则 CAS 必失配）。
        purpose: 'deliberation',
        anchor: { type: 'knowledge_unit', id: anchorUnitId },
        selected_ids: contextSelectedIds,
      });
      setContextPackage(res.context_package);
      setAgentProjection(res.agent_projection ?? null);
    } catch {
      // 锚点失效等 fail-closed 情形：不伪造预览，保持安静
      setContextPackage(null);
      setAgentProjection(null);
    }
  }, [anchorUnitId, contextSelectedIds]);
  useEffect(() => { void loadContextPackage(); }, [loadContextPackage, version]);

  /**
   * M6A A2：受控思辨（实验）——Trusted AgentRun Broker 最小产品入口。
   * renderer 只提交「选择意图 + 预览 CAS 四元组（commitment/投影承诺/代次/送达 ID）」；
   * 票据/白名单/模型路由/投影正文留在主进程。产出仅为候选（pending），本页不提供任何晋升/写入入口。
   * P0-2：Start 立即返回 running，UI 轮询单运行状态至终态再展示候选/回执；运行期可立即取消。
   */
  const [agentRun, setAgentRun] = useState<AgentRunSummaryView | null>(null);
  const [agentRunBusy, setAgentRunBusy] = useState(false);
  const [agentRunError, setAgentRunError] = useState<string | null>(null);
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const pollAgentRunToTerminal = useCallback(async (runId: string) => {
    const terminal = new Set(['completed', 'stopped', 'cancelled', 'failed', 'termination_pending']);
    for (let i = 0; i < 600; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      try {
        const snapshot = await agentRunRunStatus(runId);
        setAgentRun(snapshot);
        if (terminal.has(snapshot.status)) return;
      } catch (e) {
        setAgentRunError(e instanceof DataCommandError ? e.code : 'ERR_UNKNOWN');
        return;
      }
    }
    setAgentRunError('ERR_AGENT_RUN_POLL_TIMEOUT');
  }, []);
  const handleAgentRun = useCallback(async () => {
    if (!anchorUnitId || !contextPackage || !agentProjection || agentRunBusy) return;
    setAgentRunBusy(true);
    setAgentRunError(null);
    setQueueNotice(null);
    try {
      // 统一运行队列：与运行中心、场景运行共用同一条串行队列。
      // 不保存票据：派发时会用锚点 + 选择集重新预览并重算四元组，预览变了就停在
      // 「需要重新确认」，绝不拿这里看到的旧承诺去启动。
      const entry = enqueueAgentRun({
        kind: 'deliberation',
        label: `知识工作台：${anchorUnitId.slice(0, 8)} 的思辨`,
        request_text: '',
        expected_output: 'deliberation_note',
        plain: {
          purpose: 'deliberation',
          anchor_id: anchorUnitId,
          anchor_type: 'knowledge_unit',
          selected_ids: contextSelectedIds,
        },
        // 冻结你此刻在页面上看到的范围（代次 + 两份承诺 + 实际送达集合）。
        confirmed_scope: {
          anchor_id: anchorUnitId,
          selection_commitment: contextPackage.selection_commitment ?? '',
          projection_commitment: agentProjection.projection_commitment,
          generation: contextPackage.generation,
          delivered_ids: agentProjection.requested_ids,
        },
      });
      if (!entry) {
        setAgentRunError('ERR_QUEUE_WRITE_FAILED');
        return;
      }
      scheduleQueuePump(0);
      const settled = await waitForQueueRun(entry.id, 8000);
      if (!settled?.run_id) {
        if (settled?.status === 'needs_confirm') {
          setAgentRunError(settled.error_code ?? 'ERR_AGENT_PROJECTION_STALE');
        } else {
          setQueueNotice('这次思辨已排进队列；轮到时会自动开始，可在运行中心看状态。');
        }
        return;
      }
      const summary = await agentRunRunStatus(settled.run_id);
      setAgentRun(summary);
      if (summary.status === 'running') await pollAgentRunToTerminal(summary.run_id);
    } catch (e) {
      // 只显示稳定码（卡片 K7）：不把 broker 内部异常带回界面
      setAgentRunError(e instanceof DataCommandError ? e.code : 'ERR_UNKNOWN');
      setAgentRun(null);
    } finally {
      setAgentRunBusy(false);
    }
  }, [anchorUnitId, contextPackage, agentProjection, contextSelectedIds, agentRunBusy, pollAgentRunToTerminal]);
  const handleAgentRunCancel = useCallback(async () => {
    if (!agentRun || agentRun.status !== 'running') return;
    try {
      await agentRunCancel(agentRun.run_id);
      const snapshot = await agentRunRunStatus(agentRun.run_id);
      setAgentRun(snapshot);
    } catch (e) {
      setAgentRunError(e instanceof DataCommandError ? e.code : 'ERR_UNKNOWN');
    }
  }, [agentRun]);

  /** B3：显式选入 / 移出本次参考范围 */
  const toggleContextItem = useCallback((objectId: string) => {
    setContextSelectedIds((prev) => (prev.includes(objectId) ? prev.filter((x) => x !== objectId) : [...prev, objectId]));
  }, []);

  const run = useCallback(async (fn: () => Promise<unknown>, okMsg?: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await loadSnapshot();
      if (okMsg) setError(null);
    } catch (e) {
      const code = e instanceof DataCommandError ? e.code : 'ERR_UNKNOWN';
      const msg = e instanceof Error ? e.message : '操作失败';
      // 只显示稳定码 + 固定文案，不回传原始异常/路径/正文（卡片 K7）
      setError(`${msg}（${code}）`);
    } finally {
      setBusy(false);
    }
  }, [loadSnapshot]);

  /** B1：把关系候选登记为反证（真实落点之二；幂等） */
  const handleAddCounterEvidence = useCallback((targetUnitId: string) => {
    if (!anchorUnitId) return;
    void run(() => addKnowledgeCounterEvidence({ anchor_unit_id: anchorUnitId, target_unit_id: targetUnitId }));
  }, [anchorUnitId, run]);

  /** B1：把关系候选整理进当前选中的分组（真实落点之一；须先在左栏选中分组） */
  const handleCollectRelation = useCallback((targetUnitId: string) => {
    if (!selectedCollectionId) {
      setError('请先展开「整理分组」，选择要放入的分组。');
      return;
    }
    void run(() => addKnowledgeUnitToCollection({ collection_id: selectedCollectionId, knowledge_unit_id: targetUnitId }));
  }, [selectedCollectionId, run]);

  /* ── P1：机会视图的可行动接线（全部复用既有能力，不新增对象、不自动写入） ── */

  /** add_to_collection → 既有分组命令（须先选分组） */
  const handleOpportunityCollect = useCallback((unitId: string) => {
    if (!selectedCollectionId) {
      setError('请先展开「整理分组」，选择要放入的分组。');
      return;
    }
    void run(() => addKnowledgeUnitToCollection({ collection_id: selectedCollectionId, knowledge_unit_id: unitId }));
  }, [selectedCollectionId, run]);

  /** create_practice_draft → 既有行动草稿（只落草稿，确认后才建行动） */
  const handleOpportunityPracticeDraft = useCallback((unit: Rec) => {
    setDrafting(true);
    const title = `在这条知识上做一次真实尝试：${asStr(unit.content).slice(0, 40) || '知识'}`;
    saveActionDraft({ title })
      .then(() => { setNotice(`已放入行动草稿（还不是行动）：${title}`); })
      .catch(() => { setError('放入草稿失败，请重试。（ERR_ACTION_DRAFT_FAILED）'); })
      .finally(() => { setDrafting(false); });
  }, []);

  /** review_practice / review_counter_evidence → 打开对应记录（定位到该知识，不新建页面） */
  const handleOpportunityReview = useCallback((unitId: string) => {
    setSelectedUnitId(unitId);
    setNotice('已在右栏打开这条知识的记录与出处。');
  }, []);

  /** enter_deliberation → 只预填问题，不自动携带正文、不新建 context_input */
  const handleOpportunityDeliberate = useCallback((unit: Rec) => {
    const seed = `关于「${asStr(unit.content).slice(0, 40) || '这条知识'}」：它在什么情况下不成立？`;
    if (onOpenChat) onOpenChat('reflect', seed);
    else setNotice('当前页面没有对话入口，请从「此刻」带着问题聊聊。');
  }, [onOpenChat]);

  /** K1：把一条预览候选登记为 ProposalRecord（幂等键 = 候选稳定身份，重复点击不产生第二条） */
  const handlePropose = useCallback((pt: KnowledgePreviewPoint) => {
    if (!selectedDocId || !previewDigest) return;
    void run(() => proposeKnowledgeUnit({
      source_document_id: selectedDocId,
      source_digest: previewDigest,
      content: pt.content,
      knowledge_kind: pt.kind,
      line_number: pt.lineNumber,
      paragraph_index: pt.paragraphIndex,
      char_position: pt.charPosition,
      excerpt: pt.excerpt,
    }, { idempotencyKey: `knowledge-propose:${pt.knowledgeId}` }));
  }, [selectedDocId, previewDigest, run]);

  const handleConfirm = useCallback((proposalId: string) => {
    void run(() => confirmKnowledgeUnit({ proposal_id: proposalId }, { idempotencyKey: `knowledge-confirm:${proposalId}` }));
  }, [run]);

  const handleReject = useCallback((proposalId: string) => {
    void run(() => rejectKnowledgeUnit({ proposal_id: proposalId, reason: '用户选择不采纳该知识候选' }, { idempotencyKey: `knowledge-reject:${proposalId}` }));
  }, [run]);

  const handleCreateCollection = useCallback(() => {
    const title = newCollectionTitle.trim();
    if (!title) return;
    void run(async () => {
      const r = await createKnowledgeCollection({ title });
      setNewCollectionTitle('');
      const col = (r as unknown as { collection?: { id?: string } }).collection;
      if (col?.id) setSelectedCollectionId(col.id);
    });
  }, [newCollectionTitle, run]);

  const handleAddToCollection = useCallback((unitId: string) => {
    if (!selectedCollectionId) return;
    void run(() => addKnowledgeUnitToCollection({ collection_id: selectedCollectionId, knowledge_unit_id: unitId }, { idempotencyKey: `knowledge-add:${selectedCollectionId}:${unitId}` }));
  }, [selectedCollectionId, run]);

  const handleRemoveFromCollection = useCallback((unitId: string) => {
    if (!selectedCollectionId) return;
    void run(() => removeKnowledgeUnitFromCollection({ collection_id: selectedCollectionId, knowledge_unit_id: unitId }));
  }, [selectedCollectionId, run]);

  /** K4：记录实践证据（只接受 active 已确认知识 + done 行动 + 属于该行动的 active 复盘） */
  const handleRecordPractice = useCallback(() => {
    const unitId = selectedUnitId;
    if (!unitId || !practiceActionId || !practiceReflectionId || !practiceResult.trim()) return;
    void run(() => recordKnowledgePractice({
      knowledge_unit_id: unitId,
      action_id: practiceActionId,
      reflection_id: practiceReflectionId,
      practice_result: practiceResult.trim(),
      applicable_context: '',
      practice_status: practiceStatus,
    }, { idempotencyKey: `kb-practice:${unitId}:${practiceActionId}:${practiceReflectionId}` }));
  }, [selectedUnitId, practiceActionId, practiceReflectionId, practiceResult, practiceStatus, run]);

  const selectedDoc = documents.find((d) => d.id === selectedDocId) ?? null;
  const libraryOnly = !experimentalFileStorage || needsArchive;
  const sourceLinks = (
    <nav className="gp-v6-knowledge-source-links" aria-label="知识来源工具">
      {libraryOnly && onOpenImport && <button type="button" className={desktop ? 'gp-text-link' : 'gp-btn gp-btn-primary'} onClick={onOpenImport}>导入文档</button>}
      {onOpenLibrary && <button type="button" className="gp-text-link" onClick={onOpenLibrary}>资料库</button>}
      {desktop && onOpenSyllabus && <button type="button" className="gp-text-link" onClick={onOpenSyllabus}>打开安排表</button>}
    </nav>
  );

  // 读取前不显示「0 份资料」，也不挂载需要本机档案的分组、建议与验证工具。
  if (libraryOnly) {
    return (
      <div id="gp-knowledge-workbench" className="gp-v6-knowledge">
        <section className="gp-v6-knowledge-empty" data-testid={desktop ? 'gp-kw-needs-archive' : 'gp-kw-browser'}>
          <div className="gp-v6-knowledge-empty-copy gp-focus-copy">
            <h1>整理你的资料</h1>
            <p>{desktop
              ? '现在可以导入和查看资料。把档案存到本机后，还能摘录知识、整理分组和记录实践。'
              : '在这里导入和查看资料。摘录知识、整理分组和记录实践请使用桌面应用。'}</p>
            {desktop && (
              <button type="button" className="gp-btn gp-btn-primary" data-testid="gp-kw-needs-archive-open-archive" onClick={openArchiveSettings}>
                {storageGateCopy('知识工作台').action}
              </button>
            )}
            {sourceLinks}
          </div>
          <div className="gp-v6-knowledge-sediment" data-sand-anchor="knowledge" data-sand-kind="sediment" data-sand-active="true" aria-hidden="true" />
        </section>
      </div>
    );
  }

  if (!snap) {
    return (
      <div id="gp-knowledge-workbench" className="gp-v6-knowledge">
        <div className="gp-focus-copy" role={error ? 'alert' : 'status'}>
          {error || '正在读取资料…'}
          {error && <button type="button" className="gp-text-link" onClick={() => { setError(null); void loadSnapshot(); }}>重新读取</button>}
        </div>
      </div>
    );
  }

  // 没有资料时只保留第一步；分组、整理工具和空详情在导入后再出现。
  if (!documents.length && !units.length && !collections.length) {
    return (
      <div id="gp-knowledge-workbench" className="gp-v6-knowledge">
        {error && (
          <div role="alert" className="gp-card" style={{ padding: '10px 14px', borderColor: 'var(--color-accent)' }}>
            {error}
          </div>
        )}
        {notice && (
          <div role="status" className="gp-card" style={{ padding: '10px 14px' }}>
            {notice}
          </div>
        )}
        <section className="gp-v6-knowledge-empty" data-testid="gp-knowledge-empty">
          <div className="gp-v6-knowledge-empty-copy gp-focus-copy">
            <h1>留下第一份资料</h1>
            <p>导入后，选出你想留下的段落。</p>
            <button
              type="button"
              className="gp-btn gp-btn-primary"
              data-testid="gp-knowledge-first-import"
              onClick={onOpenImport}
            >
              选择文件
            </button>
            {sourceLinks}
            <details className="gp-v6-knowledge-format">
              <summary>支持的格式</summary>
              <p>Word（.docx）、PDF（.pdf）、Excel（.xlsx / .xls）、Markdown（.md）、文本（.txt）、HTML（.html）、RTF（.rtf）。</p>
            </details>
          </div>
          {/* 沉积带：宽而不规则的墨沙薄层，中下部，延伸到视口边缘；文案区留白。 */}
          <div
            className="gp-v6-knowledge-sediment"
            data-sand-anchor="knowledge"
            data-sand-kind="sediment"
            data-sand-active="true"
            aria-hidden="true"
          />
        </section>
        {!!snap.questions?.length && <QuestionBranchWorkbench version={version} />}
      </div>
    );
  }

  const showReading = selectedCollectionId || selectedDocId || visibleUnits.length > 0;
  const showRun = anchorUnitId || agentRun || agentRunBusy || agentRunError || queueNotice;
  return (
    <div id="gp-knowledge-workbench" className="gp-v6-knowledge">
      {/* 有资料时也保留时间沉积；选中真实出处后由 excerpt 锚点接管。 */}
      <div
        className="gp-v6-knowledge-sediment gp-v6-knowledge-sediment--library"
        data-sand-anchor="knowledge"
        data-sand-kind="sediment"
        data-sand-active="true"
        aria-hidden="true"
      />
      <section className="gp-v6-knowledge-library" aria-labelledby="gp-knowledge-library-title">
        <div className="gp-v6-knowledge-library-head">
          <div>
            <h2 id="gp-knowledge-library-title">来源资料</h2>
            <p className="gp-v6-knowledge-library-count">{documents.length} 份资料 · 按最近使用排列</p>
          </div>
          <div className="gp-v6-knowledge-library-actions">
            <label className="gp-v6-knowledge-search">
              <input
                type="search"
                className="gp-input"
                aria-label="搜索来源资料"
                placeholder="搜索资料标题或文件名"
                value={documentQuery}
                onChange={(event) => setDocumentQuery(event.target.value)}
              />
            </label>
            <button type="button" className="gp-btn gp-btn-primary" onClick={onOpenImport}>导入文档</button>
          </div>
        </div>
        {visibleDocuments.length > 0 ? (
          <ul className="gp-v6-knowledge-document-list" aria-label="真实来源文档列表">
            {visibleDocuments.map((document) => {
              const id = asStr(document.id);
              const active = id === selectedDocId;
              return (
                <li key={id}>
                  <button
                    type="button"
                    data-knowledge-doc={id}
                    className={active ? 'gp-v6-knowledge-document is-active' : 'gp-v6-knowledge-document'}
                    aria-pressed={active}
                    onClick={() => { setSelectedDocId(id); setSelectedCollectionId(null); setSelectedUnitId(null); setSourceReturn(null); }}
                    disabled={busy}
                  >
                    <span>
                      <strong>{asStr(document.title) || asStr(document.filename) || '未命名来源'}</strong>
                      <small>{active ? '正在查看' : '来源资料'}</small>
                    </span>
                    <span aria-hidden="true">→</span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : documentQuery.trim() ? (
          <p className="gp-v6-knowledge-search-empty" role="status">没有匹配“{documentQuery.trim()}”的资料。</p>
        ) : null}
        {sourceLinks}
      </section>

      {error && (
        <div role="alert" className="gp-card" style={{ padding: '10px 14px', borderColor: 'var(--color-accent)' }}>
          {error}
        </div>
      )}

      {notice && (
        <div role="status" className="gp-card" style={{ padding: '10px 14px' }}>
          {notice}
        </div>
      )}

      <div className={selectedUnit ? 'gp-v6-knowledge-columns has-detail' : 'gp-v6-knowledge-columns'}>
        {/* ── 左栏：知识分组；来源选择已提升到页首 ── */}
        <details className="gp-v6-knowledge-column gp-knowledge-groups" aria-label="资料与分组"><summary>整理分组</summary>

          <div>
            <div className="gp-muted" style={{ fontSize: 12, marginBottom: 6 }}>知识分组</div>
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
              {collections.map((c) => {
                const active = c.id === selectedCollectionId;
                const count = asArr(c.member_unit_ids).length;
                return (
                  <li key={asStr(c.id)}>
                    <button
                      type="button"
                      data-knowledge-collection={asStr(c.id)}
                      className={active ? 'gp-btn gp-btn-primary' : 'gp-btn'}
                      style={{ width: '100%', textAlign: 'left', justifyContent: 'flex-start' }}
                      onClick={() => { setSelectedCollectionId(asStr(c.id)); setSelectedDocId(null); setSelectedUnitId(null); }}
                      disabled={busy}
                    >
                      {asStr(c.title)}（{count}）
                    </button>
                  </li>
                );
              })}
            </ul>
            <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
              <input
                className="gp-input"
                placeholder="新分组名称"
                value={newCollectionTitle}
                onChange={(e) => setNewCollectionTitle(e.target.value)}
                style={{ flex: 1 }}
              />
              <button
                type="button"
                id="gp-knowledge-collection-create"
                className="gp-btn"
                onClick={handleCreateCollection}
                disabled={busy || !newCollectionTitle.trim()}
              >
                创建
              </button>
            </div>
            <p className="gp-muted" style={{ fontSize: 12, marginTop: 6 }}>
              分组只用来整理知识；删除分组不会删除知识本身。
            </p>
          </div>
        </details>

        {/* ── 中栏：知识候选与已确认知识 ── */}
        {showReading && (
        <section className="gp-v6-knowledge-column" aria-label="从资料里挑知识">
          <h3 style={{ margin: '0 0 10px', fontSize: 14 }}>
            {selectedCollectionId ? '分组里的知识' : selectedDocId ? '摘录与知识' : '已收录的知识'}
          </h3>

          {selectedDocId && (
            <p className="gp-muted" style={{ fontSize: 12, marginTop: -4, marginBottom: 10 }}>
              {previewLoading
                ? '正在从资料里挑知识…'
                : `挑出 ${preview?.length ?? 0} 条 · 待你确认 ${pendingProposalsForDoc.length} 条。`}
            </p>
          )}

          {/* K1：原文候选（预览，零写入） */}
          {selectedDocId && !previewLoading && (preview?.length ?? 0) > 0 && (
            <div style={{ marginBottom: 16 }}>
              <div className="gp-muted" style={{ fontSize: 12, marginBottom: 6 }}>从资料里挑知识</div>
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
                {preview!.map((pt) => (
                  <li
                    key={pt.knowledgeId}
                    id={`gp-knowledge-origin-${pt.knowledgeId}`}
                    className={`gp-card ${sourceReturn?.documentId === selectedDocId && sourceReturn.lineNumber === pt.lineNumber && sourceReturn.charPosition === pt.charPosition ? 'gp-knowledge-origin-active' : ''}`}
                    style={{ padding: 10 }}
                    data-knowledge-point={pt.knowledgeId}
                    tabIndex={-1}
                  >
                    <div style={{ fontSize: 13 }}>{pt.content}</div>
                    <div className="gp-muted" style={{ fontSize: 11, marginTop: 4 }}>
                      第 {pt.lineNumber} 行 · 字符 {pt.charPosition} · {pt.sourceFileName}
                    </div>
                    <button
                      type="button"
                      className="gp-btn"
                      style={{ marginTop: 8 }}
                      onClick={() => handlePropose(pt)}
                      disabled={busy}
                    >
                      挑出来，待我确认
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* K1：已登记待确认候选（ProposalRecord） */}
          {selectedDocId && pendingProposalsForDoc.length > 0 && (
            <div style={{ marginBottom: 16 }}>
              <div className="gp-muted" style={{ fontSize: 12, marginBottom: 6 }}>待你确认</div>
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
                {pendingProposalsForDoc.map((p) => {
                  const po = (p.proposed_object ?? {}) as Rec;
                  const pid = asStr(p.id);
                  return (
                    <li key={pid} className="gp-card" style={{ padding: 10 }} data-knowledge-proposal={pid}>
                      <div style={{ fontSize: 13 }}>{asStr(po.content)}</div>
                      <div className="gp-muted" style={{ fontSize: 11, marginTop: 4 }}>
                        {KIND_LABEL[asStr(po.knowledge_kind)] ?? '知识'} · 待确认
                      </div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                        <button
                          type="button"
                          className="gp-btn gp-btn-primary"
                          data-knowledge-confirm={pid}
                          onClick={() => handleConfirm(pid)}
                          disabled={busy}
                        >
                          确认这条
                        </button>
                        <button
                          type="button"
                          className="gp-btn"
                          data-knowledge-reject={pid}
                          onClick={() => handleReject(pid)}
                          disabled={busy}
                        >
                          不采纳
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {/* K3：已确认知识 */}
          <div>
            {(selectedCollectionId || selectedDocId) && <div className="gp-muted" style={{ fontSize: 12, marginBottom: 6 }}>
              已收录（{visibleUnits.length}）
            </div>}
            {visibleUnits.length === 0 ? (
              <p className="gp-muted" style={{ fontSize: 13 }}>
                这里还没有已收录的知识。
              </p>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
                {visibleUnits.map((u) => {
                  const active = u.id === selectedUnitId;
                  const inCol = selectedCollectionId
                    && asArr(collections.find((c) => c.id === selectedCollectionId)?.member_unit_ids)
                      .map((x) => asStr(x)).includes(asStr(u.id));
                  const prs = practicesForUnit(asStr(u.id));
                  return (
                    <li key={asStr(u.id)}>
                      <button
                        type="button"
                        data-knowledge-unit={asStr(u.id)}
                        className={active ? 'gp-btn gp-btn-primary' : 'gp-btn'}
                        style={{ width: '100%', textAlign: 'left', justifyContent: 'flex-start', display: 'block' }}
                        onClick={() => { setSelectedUnitId(asStr(u.id)); setSourceReturn(null); }}
                        disabled={busy}
                      >
                        <span style={{ display: 'block', fontSize: 13 }}>{asStr(u.content)}</span>
                        <span className="gp-muted" style={{ display: 'block', fontSize: 11, marginTop: 3 }}>
                          {KIND_LABEL[asStr(u.knowledge_kind)] ?? '知识'}
                          {` · v${asNum(u.version) ?? 1}`}
                          {prs.length > 0 ? ` · ${PRACTICE_LABEL[asStr(prs[0].practice_status)] ?? '有实践记录'}` : ' · 尚未在现实行动中验证'}
                        </span>
                      </button>
                      {selectedCollectionId && (
                        <div style={{ marginTop: 4 }}>
                          {inCol ? (
                            <button
                              type="button"
                              className="gp-btn"
                              onClick={() => handleRemoveFromCollection(asStr(u.id))}
                              disabled={busy}
                            >
                              移出分组
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="gp-btn"
                              onClick={() => handleAddToCollection(asStr(u.id))}
                              disabled={busy}
                            >
                              加入分组
                            </button>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>
        )}

        {/* ── 右栏：只有选中已收录知识时才出现详情与实践记录 ── */}
        {selectedUnit && (
        <section className="gp-v6-knowledge-column gp-v6-knowledge-detail" aria-label="资料详情与实践记录">
          <h3 style={{ margin: '0 0 10px', fontSize: 14 }}>知识与出处</h3>
          {!selectedUnit && <p className="gp-muted" style={{ fontSize: 13 }}>选择一条已收录知识，查看出处与实践记录。</p>}
          {selectedUnit && (() => {
            const locs = asArr(selectedUnit.source_locations);
            const loc = locs[0] ?? null;
            const prs = practicesForUnit(asStr(selectedUnit.id));
            const srcDoc = documents.find((d) => d.id === asStr(loc?.source_document_id)) ?? null;
            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div>
                  <div className="gp-muted" style={{ fontSize: 12 }}>内容</div>
                  <div className="gp-knowledge-reading-text">{asStr(selectedUnit.content)}</div>
                </div>
                <div>
                  <div className="gp-muted" style={{ fontSize: 12 }}>类型与版本</div>
                  <div style={{ fontSize: 13, marginTop: 4 }}>
                    {KIND_LABEL[asStr(selectedUnit.knowledge_kind)] ?? '知识'} · v{asNum(selectedUnit.version) ?? 1}
                    {asStr(selectedUnit.knowledge_status) === 'superseded' ? ' · 已被新版本取代' : ''}
                  </div>
                </div>
                <div>
                  <div className="gp-muted" style={{ fontSize: 12 }}>来源资料</div>
                  {loc ? (
                    <div style={{ fontSize: 12, marginTop: 4 }}>
                      <div>{srcDoc ? asStr(srcDoc.title) || asStr(srcDoc.filename) : '来源资料'}</div>
                      <div className="gp-muted">
                        第 {asNum(loc.line_number) ?? '—'} 行 · 段 {asNum(loc.paragraph_index) ?? '—'} · 字符 {asNum(loc.char_position) ?? '—'}
                      </div>
                      {asStr(loc.excerpt).trim() && (
                        <blockquote className="gp-v6-knowledge-source-excerpt">
                          <span>出处摘录</span>
                          <mark
                            data-sand-anchor="knowledge"
                            data-sand-kind="excerpt"
                            data-sand-active="true"
                          >
                            {asStr(loc.excerpt)}
                          </mark>
                        </blockquote>
                      )}
                      {srcDoc && (
                        <button
                          type="button"
                          className="gp-btn-ghost gp-knowledge-return-source"
                          data-testid="gp-knowledge-return-source"
                          onClick={() => {
                            setSourceReturn({
                              documentId: asStr(srcDoc.id),
                              lineNumber: asNum(loc.line_number),
                              charPosition: asNum(loc.char_position),
                            });
                            setSelectedDocId(asStr(srcDoc.id));
                            setSelectedCollectionId(null);
                            setSelectedUnitId(null);
                            setNotice('正在定位原文摘录…');
                          }}
                        >
                          回到原文摘录 ↑
                        </button>
                      )}
                      <details className="gp-muted" style={{ marginTop: 4 }}>
                        <summary>来源校验</summary>
                        <div style={{ wordBreak: 'break-all', marginTop: 4 }}>digest：{asStr(loc.source_digest)}</div>
                      </details>
                    </div>
                  ) : (
                    <div className="gp-muted" style={{ fontSize: 12, marginTop: 4 }}>无出处记录。</div>
                  )}
                </div>
                <div>
                  <div className="gp-muted" style={{ fontSize: 12 }}>实践记录</div>
                  {prs.length === 0 ? (
                    <div className="gp-muted" style={{ fontSize: 12, marginTop: 4 }}>尚未在现实行动中验证。</div>
                  ) : (
                    <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                      {prs.map((p) => (
                        <li key={asStr(p.id)} className="gp-card" style={{ padding: 8 }} data-knowledge-practice={asStr(p.id)}>
                          <div style={{ fontSize: 12 }}>{PRACTICE_LABEL[asStr(p.practice_status)] ?? asStr(p.practice_status)}</div>
                          <div className="gp-muted" style={{ fontSize: 11, marginTop: 3 }}>
                            实践记录与复盘不复制知识正文；行动/复盘可回到原条目查看。
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            );
          })()}

          {/* K4：登记实践证据 */}
          <div style={{ marginTop: 18, borderTop: '1px solid var(--border-subtle, rgba(0,0,0,0.08))', paddingTop: 12 }}>
            <div className="gp-muted" style={{ fontSize: 12, marginBottom: 6 }}>记录一次实践</div>
            {!selectedUnit ? (
              <p className="gp-muted" style={{ fontSize: 12 }}>先在中间栏选中一条已收录知识。</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <select
                  id="gp-knowledge-practice-action"
                  className="gp-select"
                  value={practiceActionId ?? ''}
                  onChange={(e) => { setPracticeActionId(e.target.value || null); setPracticeReflectionId(null); }}
                >
                  <option value="">选择一条已完成的行动…</option>
                  {doneActions.map((a) => (
                    <option key={asStr(a.id)} value={asStr(a.id)}>{asStr(a.title)}</option>
                  ))}
                </select>
                {practiceActionId && (
                  <select
                    id="gp-knowledge-practice-reflection"
                    className="gp-select"
                    value={practiceReflectionId ?? ''}
                    onChange={(e) => setPracticeReflectionId(e.target.value || null)}
                  >
                    <option value="">选择这次行动的复盘…</option>
                    {reflectionsForAction(practiceActionId).map((r) => (
                      <option key={asStr(r.id)} value={asStr(r.id)}>
                        {(asStr(r.content).slice(0, 24)) || '复盘'}…
                      </option>
                    ))}
                  </select>
                )}
                <select
                  id="gp-knowledge-practice-status"
                  className="gp-select"
                  value={practiceStatus}
                  onChange={(e) => setPracticeStatus(e.target.value as typeof practiceStatus)}
                >
                  <option value="tried">尝试过</option>
                  <option value="contextually_effective">在这个情境中有效</option>
                  <option value="revised_by_evidence">被新证据修正</option>
                </select>
                <textarea
                  id="gp-knowledge-practice-result"
                  className="gp-textarea"
                  placeholder="这次实践发生了什么？和这条知识对得上吗？"
                  value={practiceResult}
                  onChange={(e) => setPracticeResult(e.target.value)}
                  rows={3}
                />
                <button
                  type="button"
                  id="gp-knowledge-practice-save"
                  className="gp-btn gp-btn-primary"
                  onClick={handleRecordPractice}
                  disabled={busy || !practiceActionId || !practiceReflectionId || !practiceResult.trim()}
                >
                  记录这次实践
                </button>
                <p className="gp-muted" style={{ fontSize: 11 }}>
                  这里只记录「在这个情境中有效」之类的实践结论，不据此自动改写你的个人模型或方向。
                </p>
              </div>
            )}
          </div>
        </section>
        )}
      </div>

      {/* ── M4 Step 4B：关系候选 / 机会视图 / 情境草案（读时视图，零写入） ── */}
      {units.length > 0 && (
      <section className="gp-card" style={{ padding: 14 }} aria-label="知识关系与整理建议">
        <h3 style={{ margin: '0 0 10px', fontSize: 14 }}>关联与建议</h3>

        <div style={{ marginBottom: 14 }}>
          <label htmlFor="gp-kb-anchor-select" className="gp-muted" style={{ display: 'block', fontSize: 12, marginBottom: 6 }}>想整理哪条知识？</label>
          <select
            id="gp-kb-anchor-select"
            className="gp-select"
            value={anchorUnitId}
            onChange={(e) => { setAnchorUnitId(e.target.value); setContextSelectedIds([]); }}
          >
            <option value="">暂不选择</option>
            {units.map((u) => (
              <option key={asStr(u.id)} value={asStr(u.id)}>
                {(asStr(u.content).slice(0, 36)) || '知识'}
              </option>
            ))}
          </select>
        </div>

        {anchorUnitId && (
          <div data-kb-relations style={{ marginBottom: 16 }}>
            <div className="gp-muted" style={{ fontSize: 12, marginBottom: 6 }}>
              可能有关的知识候选（{relationCandidates.length}）——只是整理建议，不代表关系已成立
            </div>
            {relationCandidates.length === 0 && (
              <p className="gp-muted" style={{ fontSize: 13 }}>
                暂时没有足够依据推荐其他知识；这通常说明当前知识还比较独立。
              </p>
            )}
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {relationCandidates.map((c) => {
                const target = units.find((u) => asStr(u.id) === c.target_unit_id);
                return (
                  <li key={c.candidate_id} className="gp-card" style={{ padding: 10 }} data-kb-relation={c.candidate_id}>
                    <div style={{ fontSize: 13 }}>{asStr(target?.content).slice(0, 70) || '知识'}</div>
                    <div className="gp-muted" style={{ fontSize: 11, marginTop: 4 }}>
                      依据：{c.basis.join('、')}
                    </div>
                    <div className="gp-muted" style={{ fontSize: 11 }}>{c.explanation}</div>
                    <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="gp-btn"
                        data-kb-relation-collect={c.target_unit_id}
                        onClick={() => handleCollectRelation(c.target_unit_id)}
                        disabled={busy}
                        title={selectedCollectionId ? '加入当前选中的分组' : '请先展开「整理分组」选择分组'}
                      >
                        整理进分组
                      </button>
                      <button
                        type="button"
                        className="gp-btn"
                        data-kb-relation-counter={c.target_unit_id}
                        onClick={() => handleAddCounterEvidence(c.target_unit_id)}
                        disabled={busy}
                      >
                        登记为反证
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <div data-kb-opportunities style={{ marginBottom: 16 }}>
          <div className="gp-muted" style={{ fontSize: 12, marginBottom: 6 }}>
            可以推进的事（{opportunities.length}）——只是观察，不打分、不催促
          </div>
          {opportunities.length === 0 && (
            <p className="gp-muted" style={{ fontSize: 13 }}>目前没有需要特别推进的知识。</p>
          )}
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {opportunities.map((o) => {
              const ou = units.find((u) => asStr(u.id) === o.knowledge_unit_id) ?? {};
              return (
                <li key={o.opportunity_id} className="gp-card" style={{ padding: 8 }} data-kb-opportunity={o.kind} data-kb-opportunity-id={o.opportunity_id} data-kb-opportunity-unit={o.knowledge_unit_id}>
                  <div style={{ fontSize: 13 }}>{asStr(ou.content).slice(0, 60) || '知识'}</div>
                  <div className="gp-muted" style={{ fontSize: 11 }}>{o.reason}</div>
                  {/* P1：机会必须是可行动视图——按钮一律复用既有能力，不新增对象、不自动写入 */}
                  <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                    {o.available_actions.includes('add_to_collection') && (
                      <button
                        type="button"
                        className="gp-btn"
                        data-kb-opportunity-action="add_to_collection"
                        data-kb-opportunity-unit={o.knowledge_unit_id}
                        onClick={() => handleOpportunityCollect(o.knowledge_unit_id)}
                        disabled={busy}
                        title={selectedCollectionId ? '加入当前选中的分组' : '请先展开「整理分组」选择分组'}
                      >
                        整理进分组
                      </button>
                    )}
                    {o.available_actions.includes('create_practice_draft') && (
                      <button
                        type="button"
                        className="gp-btn"
                        data-kb-opportunity-action="create_practice_draft"
                        data-kb-opportunity-unit={o.knowledge_unit_id}
                        onClick={() => handleOpportunityPracticeDraft(ou)}
                        disabled={busy || drafting}
                      >
                        {drafting ? '放入草稿中…' : '创建实践草稿'}
                      </button>
                    )}
                    {(o.available_actions.includes('review_practice') || o.available_actions.includes('review_counter_evidence')) && (
                      <button
                        type="button"
                        className="gp-btn"
                        data-kb-opportunity-action="review"
                        data-kb-opportunity-unit={o.knowledge_unit_id}
                        onClick={() => handleOpportunityReview(o.knowledge_unit_id)}
                        disabled={busy}
                      >
                        打开对应记录
                      </button>
                    )}
                    {o.available_actions.includes('enter_deliberation') && (
                      <button
                        type="button"
                        className="gp-btn"
                        data-kb-opportunity-action="enter_deliberation"
                        data-kb-opportunity-unit={o.knowledge_unit_id}
                        onClick={() => handleOpportunityDeliberate(ou)}
                        disabled={busy}
                        title="只预填问题，不自动携带正文"
                      >
                        带着问题聊聊
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>

        {contextDraft && (
          <div data-kb-context-draft>
            <div className="gp-muted" style={{ fontSize: 12, marginBottom: 6 }}>
              本次候选范围 · 由你逐条选择
            </div>
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
              {contextDraft.selected_items.map((it) => (
                <li key={it.object_id} style={{ fontSize: 12 }} data-kb-context-item={it.object_id}>
                  ✓ {it.object_type === 'knowledge_practice' ? '实践记录' : '知识'}：{it.reason}
                </li>
              ))}
              {contextDraft.blocked_items.map((it) => (
                <li key={it.object_id} style={{ fontSize: 12 }} className="gp-muted" data-kb-context-blocked={it.object_id}>
                  ✕ 不可用（{it.reason_code}）
                </li>
              ))}
            </ul>
            <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
              {units.filter((u) => asStr(u.id) !== anchorUnitId).slice(0, 6).map((u) => (
                <button
                  key={asStr(u.id)}
                  type="button"
                  className={contextSelectedIds.includes(asStr(u.id)) ? 'gp-btn gp-btn-primary' : 'gp-btn'}
                  data-kb-context-toggle={asStr(u.id)}
                  onClick={() => toggleContextItem(asStr(u.id))}
                  disabled={busy}
                >
                  {contextSelectedIds.includes(asStr(u.id)) ? '移出候选范围' : '选入候选范围'}
                </button>
              ))}
            </div>
            <p className="gp-muted" style={{ fontSize: 11, marginTop: 8 }}>
              这里只列出你想参考的资料，其他条目默认不选。
            </p>
            <details className="gp-muted" style={{ fontSize: 11, marginTop: 6 }}>
              <summary>资料详情</summary>
              <div style={{ marginTop: 4 }}>范围代次：{contextDraft.generation}</div>
            </details>
          </div>
        )}
      </section>
      )}

      {/* ── M4 Step 4C：本次候选范围；先预览，运行入口在下方 ── */}
      {anchorUnitId && (
      <section className="gp-card" style={{ padding: 14 }} aria-label="本次候选范围">
        <h3 style={{ margin: '0 0 10px', fontSize: 14 }}>本次候选范围</h3>
        {!contextPackage ? (
          <p className="gp-muted" style={{ fontSize: 13 }}>
            先在上方选择想整理的知识，这里会列出本次候选范围；其他资料默认不选。
          </p>
        ) : (
          <div data-kb-context-package>
            <div className="gp-muted" style={{ fontSize: 12, marginBottom: 6 }}>
              已选 {contextPackage.budget.selected_count}/{contextPackage.budget.max_items} 条
            </div>
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
              {contextPackage.selected_items.map((it) => (
                <li key={it.object_id} style={{ fontSize: 12 }} data-kb-package-item={it.object_id}>
                  ✓ {it.object_type === 'knowledge_practice' ? '实践记录' : '知识'}：{it.reason}（出处 {it.provenance_ids.length} 条）
                </li>
              ))}
              {contextPackage.blocked_items.map((it) => (
                <li key={it.object_id} style={{ fontSize: 12 }} className="gp-muted" data-kb-package-blocked={it.object_id}>
                  ✕ 不可用（{it.reason_code}）
                </li>
              ))}
            </ul>
            <details className="gp-muted" style={{ fontSize: 11, marginTop: 6 }}>
              <summary>资料详情</summary>
              <div style={{ marginTop: 4 }}>范围代次：{contextPackage.generation}</div>
              <div style={{ marginTop: 4 }} data-kb-package-commitment={contextPackage.selection_commitment}>
                选择校验：{contextPackage.selection_commitment.slice(0, 19)}…
              </div>
            </details>
            <p className="gp-muted" style={{ fontSize: 11, marginTop: 8 }} data-kb-package-status="not_sent">
              {agentRunBusy || agentRun
                ? '已按本次候选范围发起整理，进展见下方运行详情。'
                : agentRunError
                  ? '上次整理未完成；这些材料尚未发送给 AI，下面是本次候选范围。'
                  : '这些材料尚未发送给 AI；只有你之后明确发起时才会交接，本页不运行任何 Agent。下面是本次候选范围。'}
            </p>
          </div>
        )}
      </section>
      )}

      {/* ── M6A A2：运行详情——复用既有 AgentRun 能力，产出仅为待确认候选 ── */}
      {showRun && (
      <section className="gp-card" style={{ padding: 14 }} aria-label="运行详情">
        <h3 style={{ margin: '0 0 10px', fontSize: 14 }}>运行详情</h3>
        <p className="gp-muted" style={{ fontSize: 11, marginTop: 0 }}>
          可以带着这些资料聊聊；整理结果是待确认草稿，确认后才会保存。
        </p>
        {!contextPackage ? (
          <p className="gp-muted" style={{ fontSize: 12 }}>先选择想整理的知识和本次候选范围。</p>
        ) : (
          <div data-agent-run-panel>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <button
                type="button"
                className="gp-btn"
                disabled={busy || agentRunBusy}
                onClick={() => { void handleAgentRun(); }}
                data-agent-run-start
              >
                {agentRunBusy ? '正在整理…' : '带着这些资料聊聊'}
              </button>
              {agentRun?.status === 'running' && (
                <button
                  type="button"
                  className="gp-btn"
                  onClick={() => { void handleAgentRunCancel(); }}
                  data-agent-run-cancel
                >
                  立即取消
                </button>
              )}
            </div>
            {queueNotice && (
              <p style={{ fontSize: 12, color: 'var(--color-ink-soft)', marginTop: 8 }} role="status" data-testid="gp-kw-queue">
                {queueNotice}
              </p>
            )}            {agentRunError && (
              <p style={{ fontSize: 12, color: '#b45309', marginTop: 8 }} data-agent-run-error={agentRunError}>
                运行未完成（{agentRunError}）
              </p>
            )}
            {agentRun && (
              <div style={{ marginTop: 10 }} data-agent-run-result={agentRun.run_id}>
                <div className="gp-muted" style={{ fontSize: 12 }} data-agent-run-status={agentRun.status}>
                  {agentRun.status === 'running'
                    ? `正在整理… · 模型轮次 ${agentRun.steps.provider_requests} · 可随时取消`
                    : `状态：${agentRun.status} · 模型轮次 ${agentRun.steps.provider_requests} · 工具调用 ${agentRun.steps.tool_calls} · 草稿 ${agentRun.candidates.length}（被拦 ${agentRun.rejected_candidate_count}）`}
                </div>
                {agentRun.status !== 'running' && (
                  <ul style={{ listStyle: 'none', margin: '6px 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {agentRun.candidates.map((c) => (
                      <li key={c.candidate_id} style={{ fontSize: 12 }} data-agent-candidate={c.candidate_id}>
                        ◈ {c.title}（{c.type === 'deliberation_note' ? '笔记草稿' : '行动步骤草稿'} · {c.statement_kind} · 待确认）
                      </li>
                    ))}
                  </ul>
                )}
                {agentRun.status !== 'running' && agentRun.candidates.length === 0 && agentRun.status === 'completed' && (
                  <p className="gp-muted" style={{ fontSize: 11, marginTop: 4 }}>本次没有生成草稿。</p>
                )}
                <p className="gp-muted" style={{ fontSize: 11, marginTop: 6 }}>
                  这里只展示草稿，确认后才会保存；本页不直接收录。
                </p>
              </div>
            )}
          </div>
        )}
      </section>
      )}

      {/* ── P4/P10「一个问题，两次验证」：打开同一个问题，两次验证后按记录顺序回看 ── */}
      {!!snap.questions?.length && <QuestionBranchWorkbench version={version} />}

      {selectedDoc && (
        <p className="gp-muted" style={{ fontSize: 12 }}>
          当前资料：{asStr(selectedDoc.title) || asStr(selectedDoc.filename)}
        </p>
      )}
    </div>
  );
}
