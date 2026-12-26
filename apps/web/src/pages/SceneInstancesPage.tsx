/**
 * SceneInstancesPage — P2-2 长期场景实例（P3）+ 运行观察面（P6）。
 *
 * 与 M4E 静态原型的分工：本页是「长期对象」——实例有稳定 ID，保存目标、资料授权
 * （只存 ID + 授权时刻 + 当时摘要）、已登记工具及其版本引用、周期设置、成果引用；
 * 进入/暂停/重开/关闭各自是一次受控状态转换，运行归属由主进程登记。
 * 原型页（M4E）保留在同一页下方，作为固定脚本的可视化演示，两者互不影响。
 *
 * 授权边界（不在界面上「假装」）：
 *   - 进入（Enter）与启动（AgentRunStart）都由主进程做运行前复核（工具版本 vs 注册中心、
 *     资料摘要 vs 来源活体），界面只展示复核结论，不能替代授权；
 *   - 运行归属只按主进程台账结算：另一实例不能冒认、不能取消本实例的运行；
 *   - 关闭后资料授权即被清空（临时权限收敛），已产出的行动/复盘按既有保留规则留在正式档案。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  agentRunCancel,
  agentRunRunStatus,
  getKnowledgeContextPackagePreview,
  getKnowledgeWorkbenchSnapshot,
} from '../lib/data-command';
import { enqueueAgentRun, scheduleQueuePump, waitForQueueRun } from '../lib/agent-run-queue';
import type { AgentRunSummaryView } from '../lib/data-command';
import type { ContextPackagePurpose } from '@growth-partner/kernel';
import {
  DEFAULT_REMINDER_TIME,
  getSceneReminderPref,
  setSceneReminderCadence,
  setSceneReminderPaused,
  setSceneReminderTime,
  type SceneReminderCadenceOverride,
} from '../lib/scene-reminders';
import {
  closeSceneInstance,
  createSceneInstance,
  describeCadence,
  describeSceneInstancePhase,
  describeScenePurpose,
  describeSceneRunStatus,
  discardScenePreview,
  enterSceneInstance,
  formatMoment,
  getSceneInstance,
  getSceneRunSummary,
  isSceneInstanceTerminal,
  isSceneInstanceUsable,
  listSceneCapabilities,
  listSceneInstances,
  pauseSceneInstance,
  resumeSceneInstance,
  sceneInstanceCreateKey,
  sceneInstanceErrorText,
  updateSceneInstance,
} from '../lib/scene-instances';
import { isStorageGate } from '../lib/storage-gate-copy';
import { StorageGateNotice } from '../components/StorageGateNotice';
import type {
  SceneCapabilityCatalogEntry,
  SceneCadence,
  SceneCapabilityBinding,
  SceneInstance,
  SceneInstancePurpose,
  SceneMaterialAuthorization,
  SceneModelAuthorization,
  SceneModelContextEntry,
  SceneModelSuggestionView,
  SceneSourceAuthorization,
  SceneSourceContextEntry,
  SceneRunReceiptView,
  SceneRunSummary,
  SceneScopeCheck,
} from '../lib/scene-instances';
import { ScenePrototypePage } from './ScenePrototypePage';

const cardStyle: React.CSSProperties = {
  border: '1px solid var(--hairline-color)',
  borderRadius: 'var(--radius-card)',
  padding: 'var(--spacing-lg)',
  background: 'var(--surface-card)',
  boxShadow: 'inset 0 1px 0 var(--card-edge-highlight)',
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-md)',
};

const sectionTitleStyle: React.CSSProperties = {
  margin: 0,
  fontSize: 'var(--font-size-section-title)',
  fontWeight: 500,
  letterSpacing: '0.01em',
};

const mutedStyle: React.CSSProperties = {
  margin: 0,
  fontSize: 'var(--font-size-micro)',
  color: 'var(--color-text-muted)',
  lineHeight: 1.7,
};

const rowStyle: React.CSSProperties = {
  display: 'flex',
  gap: 'var(--spacing-sm)',
  flexWrap: 'wrap',
  alignItems: 'center',
};

const chipStyle: React.CSSProperties = {
  fontSize: 'var(--font-size-micro)',
  padding: '1px 8px',
  borderRadius: 'var(--radius-tag)',
  border: '1px solid var(--color-divider)',
  color: 'var(--color-text-muted)',
  whiteSpace: 'nowrap',
};

const listStyle: React.CSSProperties = {
  margin: 0,
  paddingLeft: 18,
  fontSize: 'var(--font-size-aux)',
  lineHeight: 1.9,
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
};

const disclosureStyle: React.CSSProperties = {
  borderTop: '1px solid var(--color-divider)',
  paddingTop: 'var(--spacing-sm)',
};

const disclosureSummaryStyle: React.CSSProperties = {
  cursor: 'pointer',
  fontSize: 'var(--font-size-aux)',
  fontWeight: 500,
  color: 'var(--color-ink)',
};

const disclosureBodyStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-sm)',
  paddingTop: 'var(--spacing-sm)',
};

/** 稳定码 → 用户下一步动作（与主进程文案互补，不覆盖主进程给的实际原因）。 */
const ERROR_HINTS: Record<string, string> = {
  ERR_SCENE_CAPABILITY_UNAVAILABLE: '这个工具目前不可用，请在授权设置里移除后重试。',
  ERR_SCENE_CAPABILITY_DISABLED: '这个工具已停用，请恢复后再试，或在授权设置里移除。',
  ERR_SCENE_CAPABILITY_VERSION_DRIFT: '工具有更新，请重新确认后再继续。',
  ERR_KNOWLEDGE_SOURCE_UNAVAILABLE: '资料有变化或暂时读不到，请重新选择这份资料。',
  ERR_KNOWLEDGE_SOURCE_DRIFT: '资料内容有变化，请重新选择这份资料。',
  ERR_SCENE_INSTANCE_PHASE: '当前状态不允许这一步，请按页面提示操作。',
  ERR_SCENE_INSTANCE_CLOSED: '这个场景已关闭，历史记录仍可查看。',
  ERR_SCENE_INSTANCE_REVISION_CONFLICT: '场景刚刚有更新，已重新读取，请再试一次。',
  ERR_SCENE_INSTANCE_NOT_FOUND: '当前档案里找不到这个场景，可能已被擦除或维护收敛。',
  ERR_SCENE_SCOPE_VIOLATION: '这次发送超出了已选范围，请调整资料、工具或选择范围。',
  ERR_SCENE_RUN_MISMATCH: '这条运行不属于当前场景，操作未执行。',
  ERR_SCENE_INSTANCE_RUNNING: '场景还有未结束的运行，请先取消，再关闭场景。',
  ERR_SCENE_RUN_SUMMARY_NOT_FOUND: '当前档案里找不到这条运行摘要，可能已被擦除或维护收敛。',
  ERR_PAYLOAD: '提交的内容不完整，请检查标题、目标长度与必填项。',
  ERR_NOT_MIGRATED: '把档案存到本机之后，长期场景就能用了。',
};

function errorText(err: unknown, fallback: string): string {
  const e = err as { message?: string; code?: string } | null;
  const hint = e && e.code ? ERROR_HINTS[e.code] : undefined;
  const base = e?.code === 'ERR_NOT_MIGRATED'
    ? '本地档案还没准备好，请用“本地档案”启动后再试。'
    : sceneInstanceErrorText(err, fallback);
  return e?.code === 'ERR_NOT_MIGRATED' ? base : hint ? `${base}｜${hint}` : base;
}

type DocRow = { id: string; title: string; digest: string | null };
type UnitRow = { id: string; title: string; sourceIds: string[] };

/**
 * P13：可授权的个人认识（只读行）。
 * 只给身份/版本/维度/范围/状态——正文与证据在成长页展示，场景页不复制认识内容。
 * superseded 的旧版本不进候选：绑定一条已被取代的认识只会让运行在启动前被拒。
 */
type ModelRow = {
  id: string;
  version: number;
  dimension: string;
  scope: string | null;
  status: 'hypothesis' | 'accepted' | 'challenged' | 'superseded';
  /**
   * 授权时冻结的支持证据集合。擦除闭包会把被擦对象从 model.supporting_evidence_ids
   * 里按成员移除，「证据被擦掉」在模型对象上不留痕——所以授权那一刻必须把证据集合
   * 一起存进实例，启动前才能比对出「依据已经少了一条」。
   */
  evidenceIds: string[];
};

function collectModels(rows: Record<string, unknown>[]): ModelRow[] {
  return rows
    .map((r) => {
      const id = readString(r, 'id');
      const rawStatus = readString(r, 'model_status');
      const status = (['hypothesis', 'accepted', 'challenged', 'superseded'] as const)
        .find((s) => s === rawStatus) ?? 'hypothesis';
      const rawScope = r.scope;
      const rawEvidence = Array.isArray(r.supporting_evidence_ids) ? r.supporting_evidence_ids : [];
      return {
        id,
        version: typeof r.version === 'number' ? r.version : 1,
        dimension: readString(r, 'dimension'),
        scope: rawScope === null || rawScope === undefined || String(rawScope).trim() === ''
          ? null
          : String(rawScope),
        status,
        evidenceIds: rawEvidence.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, 50),
      };
    })
    .filter((m) => Boolean(m.id) && m.status !== 'superseded');
}

/** P12 / 2A：主进程来源只读清单（身份/范围/版本/三态/用途，不含正文）。 */
type SourceListRow = {
  sourceId: string;
  displayName: string;
  version: string;
  scopes: string[];
  status: 'active' | 'disabled' | 'revoked';
  purpose: string;
};

async function readSourceList(): Promise<SourceListRow[]> {
  const gp = (window as unknown as { electronAPI?: { gpData?: { sourceList?: () => Promise<{ ok: boolean; sources?: Array<Record<string, unknown>> }> } } }).electronAPI?.gpData;
  if (!gp || typeof gp.sourceList !== 'function') return [];
  try {
    const res = await gp.sourceList();
    if (!res || !res.ok || !Array.isArray(res.sources)) return [];
    return res.sources.map((s) => ({
      sourceId: String(s.sourceId || ''),
      displayName: String(s.displayName || s.sourceId || ''),
      version: String(s.version || ''),
      scopes: Array.isArray(s.scopes) ? (s.scopes as string[]) : [],
      status: (s.status === 'disabled' || s.status === 'revoked' ? s.status : 'active'),
      purpose: String(s.purpose || ''),
    }));
  } catch { return []; }
}

/**
 * 三次收口（第 2 项）：一次「查看实际范围」的结果。
 * 用户在启动前必须看到「保留哪些、剔除哪些、为什么」——这份快照就是确认启动的凭据：
 * 承诺、代次、有效集合都来自同一次预览，确认时原样使用。
 */
type ScopePreview = {
  instanceId: string;
  instanceRevision: number;
  purpose: ContextPackagePurpose;
  anchorId: string;
  anchorTitle: string;
  effectiveSelectedIds: string[];
  filteredOut: { object_id: string; title: string; reason: string }[];
  invokedCapabilityIds: string[];
  capabilityIds: string[];
  selectionCommitment: string;
  projectionCommitment: string;
  generation: number;
  requestedIds: string[];
  deliveredCount: number;
  configuredCount: number;
  requestedCount: number;
  previewedAt: string;
  /** 主进程签发的预览依据 id（四次收口）：确认启动必须带它，一次只能用一次。 */
  previewId: string;
  previewExpiresAt: string;
  /** P12 / 2A：本次预览的来源授权摘要（版本/范围/计数/digest，与启动回执逐字一致）。 */
  sourceContext: SceneSourceContextEntry[];
  /** P13：本次预览的个人认识授权摘要（版本/范围/证据计数/digest，与启动回执逐字一致）。 */
  modelContext: SceneModelContextEntry[];
  /**
   * P13 收口卡 2：一条由已授权且适用的认识实际推导的本地建议（给用户看）。
   * 与 modelContext 不同：它是「这次照这条认识做」的具体内容，不是元数据。
   */
  modelSuggestion: SceneModelSuggestionView | null;
};

function readString(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === 'string' ? v : '';
}

function collectDocuments(rows: Record<string, unknown>[]): DocRow[] {
  return rows
    .map((r) => {
      const id = readString(r, 'id');
      const metadata = r.metadata && typeof r.metadata === 'object'
        ? (r.metadata as Record<string, unknown>)
        : {};
      const digest = typeof metadata.source_digest === 'string' ? metadata.source_digest : null;
      const title = readString(r, 'title') || readString(r, 'content').slice(0, 40) || id.slice(0, 8);
      return { id, title, digest };
    })
    .filter((d) => Boolean(d.id));
}

function collectUnits(rows: Record<string, unknown>[]): UnitRow[] {
  return rows
    .map((r) => {
      const id = readString(r, 'id');
      const sourceIds = Array.isArray(r.source_document_ids)
        ? (r.source_document_ids as unknown[]).filter((x): x is string => typeof x === 'string')
        : [];
      const content = readString(r, 'content');
      return { id, title: content.slice(0, 40) || id.slice(0, 8), sourceIds };
    })
    .filter((u) => Boolean(u.id));
}

/** 用途 → AgentRunStart 可用的 context package 用途（world_exploration 不走 Agent 运行）。 */
function runnablePurpose(purpose: SceneInstancePurpose): ContextPackagePurpose | null {
  if (purpose === 'knowledge_review') return 'knowledge_review';
  return null;
}

/** 列表里的「上次进入」只要月日，不显示全年份。 */
function formatShortDate(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}
export function SceneInstancesPage({ initialInstanceId = null, onStartCrossScene }: { initialInstanceId?: string | null; onStartCrossScene?: (seedText: string) => void } = {}) {
  const [instances, setInstances] = useState<SceneInstance[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(initialInstanceId);
  // 固定脚本示例默认收起：首屏只留真实场景。
  const [showPrototype, setShowPrototype] = useState(false);
  const selectedIdRef = useRef<string | null>(initialInstanceId);
  selectedIdRef.current = selectedId;
  const [detail, setDetail] = useState<{ instance: SceneInstance; runs: SceneRunSummary[] } | null>(null);
  const [scopeCheck, setScopeCheck] = useState<SceneScopeCheck | null>(null);
  const [documents, setDocuments] = useState<DocRow[]>([]);
  const [units, setUnits] = useState<UnitRow[]>([]);
  const [capabilities, setCapabilities] = useState<SceneCapabilityCatalogEntry[]>([]);
  // P12 / 2A：可授权的生活来源（只读清单，来自主进程）。
  const [sources, setSources] = useState<SourceListRow[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  /** 档案没存到本机（存储模式门）：整页改为「先说条件」，不甩错误码。 */
  const [gateBlocked, setGateBlocked] = useState(false);
  const [busy, setBusy] = useState(false);

  // 新建表单
  const [formOpen, setFormOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [purpose, setPurpose] = useState<SceneInstancePurpose>('knowledge_review');
  const [goalText, setGoalText] = useState('');
  const [pickedDocs, setPickedDocs] = useState<string[]>([]);
  const [pickedCaps, setPickedCaps] = useState<string[]>([]);
  // P12 / 2A：创建时勾选的来源（只绑身份与当时版本/范围）。
  const [pickedSources, setPickedSources] = useState<string[]>([]);
  // P13：创建时勾选的个人认识（默认全不选——「我确认这条认识」不等于「我允许这场景使用」）。
  const [pickedModels, setPickedModels] = useState<string[]>([]);
  const [models, setModels] = useState<ModelRow[]>([]);
  const [cadenceEnabled, setCadenceEnabled] = useState(false);
  const [cadenceKind, setCadenceKind] = useState<SceneCadence['kind']>('weekly');
  const [cadenceWeekday, setCadenceWeekday] = useState(1);
  const createKeyRef = useRef<string>('');
  // T2 / A1：提醒偏好只在本机（时刻、稍后、暂停），不改场景的正式 cadence。
  const [reminderTick, setReminderTick] = useState(0);
  const [reminderNotice, setReminderNotice] = useState<string | null>(null);

  // 运行观察
  const [runView, setRunView] = useState<AgentRunSummaryView | null>(null);
  const pollRef = useRef<number | null>(null);
  // 三次收口（第 2 项）：先看实际范围再确认启动——预览结果暂存在这里，确认前不建运行。
  const [scopePreview, setScopePreview] = useState<ScopePreview | null>(null);
  // 锚点选择：锚点被过滤时用户可以改选另一条，而不是被唯一候选卡住。
  const [anchorChoice, setAnchorChoice] = useState<string | null>(null);
  // 「已请求取消」与「已终止」分开显示：请求发出即记时间，终态仍以运行状态为准。
  const [cancelRequestedAt, setCancelRequestedAt] = useState<string | null>(null);
  // 运行详情（落盘脱敏回执视图）：重启后仍可打开。
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  const [openReceipt, setOpenReceipt] = useState<SceneRunReceiptView | null>(null);
  // 编辑面板：移除资料、解绑工具、重绑版本。
  const [editOpen, setEditOpen] = useState(false);
  const [editRemoveDocs, setEditRemoveDocs] = useState<string[]>([]);
  const [editRemoveCaps, setEditRemoveCaps] = useState<string[]>([]);
  const [editRemoveSources, setEditRemoveSources] = useState<string[]>([]);
  // P13：编辑面板要移除的认识授权。
  const [editRemoveModels, setEditRemoveModels] = useState<string[]>([]);
  const [editRebinds, setEditRebinds] = useState<{ capability_id: string; capability_version: string }[]>([]);

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  /** 所有失败都走这里：存储模式门单独标记，页面换成「先说条件」的块。 */
  const reportError = useCallback((err: unknown, fallback: string) => {
    setGateBlocked(isStorageGate((err as { code?: string } | null)?.code));
    setErrorMsg(errorText(err, fallback));
  }, []);

  const refreshList = useCallback(async () => {
    try {
      const rows = await listSceneInstances();
      setInstances(rows);
      return rows;
    } catch (e) {
      reportError(e, '读取场景实例列表失败');
      return [];
    }
  }, []);

  const refreshDetail = useCallback(async (instanceId: string) => {
    try {
      const { instance, runSummaries } = await getSceneInstance(instanceId);
      if (selectedIdRef.current !== instanceId) return null;
      setDetail({ instance, runs: runSummaries });
      return instance;
    } catch (e) {
      if (selectedIdRef.current !== instanceId) return null;
      setDetail(null);
      reportError(e, '读取场景实例失败');
      return null;
    }
  }, []);

  useEffect(() => {
    selectedIdRef.current = initialInstanceId;
    setSelectedId(initialInstanceId);
    setDetail((current) => current?.instance.instance_id === initialInstanceId ? current : null);
    setScopeCheck(null);
    setNotice(null);
    setErrorMsg(null);
  }, [initialInstanceId]);

  useEffect(() => {
    void refreshList();
    void (async () => {
      try {
        const snapshot = await getKnowledgeWorkbenchSnapshot();
        setDocuments(collectDocuments(snapshot.documents));
        setUnits(collectUnits(snapshot.units));
        setModels(collectModels(snapshot.models ?? []));
      } catch {
        // 资料池读不到不阻断实例管理（进入时会按主进程复核如实报原因）
      }
      try {
        setCapabilities(await listSceneCapabilities());
      } catch {
        // 工具目录读不到时仍可手工填绑定（复核时以注册中心为准）
      }
      // P12：来源清单读不到时安静（没有来源的用户照常使用场景）。
      setSources(await readSourceList());
    })();
    return () => stopPolling();
  }, [refreshList, stopPolling]);

  useEffect(() => {
    // 换实例就丢掉上一次的范围预览：确认启动只认「当前实例这一次」的预览。
    setScopePreview(null);
    setAnchorChoice(null);
    if (!selectedId) {
      setDetail(null);
      setScopeCheck(null);
      setRunView(null);
      return;
    }
    void refreshDetail(selectedId);
  }, [selectedId, refreshDetail]);

  // 详情可能还是上一个实例的（refreshDetail 尚未回来）：只有 instance_id 对得上才采信，
  // 否则退回列表里的那一份。否则会出现「列表选中 A、详情面板却显示 B 的相位与按钮」
  // 的错位——按钮可用性也会跟着算错（例如 B 已关闭，A 的启动按钮就被误判为不可用）。
  const detailMatchesSelection = !!detail && detail.instance.instance_id === selectedId;
  const selected = (detailMatchesSelection ? detail.instance : null)
    ?? instances.find((i) => i.instance_id === selectedId)
    ?? null;
  const runSummaries = detailMatchesSelection ? detail.runs : [];
  const reminderPref = useMemo(() => {
    void reminderTick;
    return selected ? getSceneReminderPref(selected.instance_id) : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.instance_id, reminderTick]);

  const runningSummary = useMemo(
    () => runSummaries.find((r) => r.status === 'running') ?? null,
    [runSummaries],
  );

  /** 由资料授权派生可用锚点：知识单元的 source_document_ids 命中实例已授权文档。 */
  const anchorCandidates = useMemo(() => {
    if (!selected) return [];
    const authorized = new Set(selected.material_authorizations.map((m) => m.document_id));
    return units.filter((u) => u.sourceIds.some((s) => authorized.has(s)));
  }, [selected, units]);

  function toggle(list: string[], id: string, setter: (next: string[]) => void) {
    setter(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  }

  async function handleCreate() {
    if (busy) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setErrorMsg('请先给这个场景起一个名字。');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      if (!createKeyRef.current) createKeyRef.current = sceneInstanceCreateKey(String(Date.now()));
      const now = new Date().toISOString();
      const materialAuthorizations: SceneMaterialAuthorization[] = pickedDocs.map((id) => {
        const doc = documents.find((d) => d.id === id);
        return { document_id: id, authorized_at: now, source_digest: doc?.digest ?? null };
      });
      const capabilityBindings: SceneCapabilityBinding[] = pickedCaps
        .map((id) => capabilities.find((c) => c.capability_id === id))
        .filter((c): c is SceneCapabilityCatalogEntry => Boolean(c))
        .map((c) => ({ capability_id: c.capability_id, capability_version: c.version, bound_at: now }));
      // P12：只绑 active 来源的身份、当时版本与范围；停用/撤销来源不可新绑。
      const sourceAuthorizations: SceneSourceAuthorization[] = pickedSources
        .map((id) => sources.find((s) => s.sourceId === id))
        .filter((s): s is SourceListRow => Boolean(s) && (s as SourceListRow).status === 'active')
        .map((s) => ({
          source_id: s.sourceId,
          content_version: s.version,
          scopes: [...s.scopes],
          authorized_at: now,
        }));
      const cadence: SceneCadence = {
        enabled: cadenceEnabled,
        kind: cadenceKind,
        weekday: cadenceKind === 'weekly' ? cadenceWeekday : null,
        note: '',
      };
      // P13：只绑当前有效版本的身份与版本号；被取代的版本不进候选，正文不入场景。
      const modelAuthorizations: SceneModelAuthorization[] = pickedModels
        .map((id) => models.find((m) => m.id === id))
        .filter((m): m is ModelRow => Boolean(m) && m!.status !== 'superseded')
        .map((m) => ({
          model_id: m.id,
          version: m.version,
          authorized_at: now,
          evidence_ids: [...m.evidenceIds],
        }));
      const { instance, existing } = await createSceneInstance({
        title: trimmed,
        purpose,
        goalText: goalText.trim(),
        materialAuthorizations,
        capabilityBindings,
        sourceAuthorizations,
        modelAuthorizations,
        cadence,
        idempotencyKey: createKeyRef.current,
      });
      createKeyRef.current = '';
      setNotice(existing ? '这个场景已经存在（同一提交重放），已为你选中它。' : '场景已创建。点「继续」，检查这次可以使用的资料和工具。');
      setTitle('');
      setGoalText('');
      setPickedDocs([]);
      setPickedCaps([]);
      setPickedSources([]);
      setPickedModels([]);
      setFormOpen(false);
      await refreshList();
      setSelectedId(instance.instance_id);
    } catch (e) {
      reportError(e, '创建场景实例失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleEnter() {
    if (!selected || busy) return;
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const { instance, scopeCheck: check } = await enterSceneInstance(selected.instance_id, selected.revision);
      setScopeCheck(check);
      setDetail({ instance, runs: runSummaries });
      setNotice('已准备好：运行前复核通过，可以查看本次发送范围。');
      await refreshList();
    } catch (e) {
      setScopeCheck(null);
      reportError(e, '进入场景实例失败');
      await refreshDetail(selected.instance_id);
    } finally {
      setBusy(false);
    }
  }

  async function handlePause() {
    if (!selected || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const instance = await pauseSceneInstance(selected.instance_id, selected.revision);
      setDetail({ instance, runs: runSummaries });
      setNotice('已暂停：暂停期间不能启动新运行。');
      await refreshList();
    } catch (e) {
      reportError(e, '暂停场景实例失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleResume() {
    if (!selected || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const instance = await resumeSceneInstance(selected.instance_id, selected.revision);
      setDetail({ instance, runs: runSummaries });
      setNotice('可以继续了：资料授权不会自动恢复，下次继续时会按当前来源重新检查。');
      await refreshList();
    } catch (e) {
      reportError(e, '重开场景实例失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleClose() {
    if (!selected || busy) return;
    if (runningSummary) {
      setErrorMsg('这个实例还有未结束的运行——请先取消它，再关闭实例（避免临时授权与运行错位）。');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const { instance, existing } = await closeSceneInstance(selected.instance_id, selected.revision, '用户在场景页关闭');
      setDetail({ instance, runs: runSummaries });
      setScopeCheck(null);
      setNotice(existing ? '这个实例已经是关闭状态。' : '已关闭：资料授权与目标正文已清空，标题、工具绑定与成果引用保留可回看。');
      await refreshList();
    } catch (e) {
      reportError(e, '关闭场景实例失败');
    } finally {
      setBusy(false);
    }
  }

  /**
   * 三次收口（第 2 项）第一步：**只看范围，不建运行**。
   * 预览走的是与启动完全相同的授权校验 + 绑定工具过滤 + 投影口径，所以这里显示的
   * 「保留 / 剔除」就是启动后真正会送达的范围；预览阶段运行数不变。
   */
  async function previewRunScope(): Promise<ScopePreview> {
    if (!selected) throw new Error('ERR_SCENE_INSTANCE_NOT_FOUND');
    const cpPurpose = runnablePurpose(selected.purpose);
    if (!cpPurpose) {
      throw Object.assign(new Error('这个实例的用途不走 Agent 运行（世界探索类请在世界舱里执行）。'), { code: 'ERR_SCENE_PURPOSE_UNSUPPORTED' });
    }
    const anchorId = anchorChoice && anchorCandidates.some((u) => u.id === anchorChoice)
      ? anchorChoice
      : (anchorCandidates[0] ? anchorCandidates[0].id : null);
    if (!anchorId) {
      throw Object.assign(new Error('这个实例授权资料下还没有已确认的知识单元——请先在知识页把资料提炼成知识并确认。'), { code: 'ERR_SCENE_ANCHOR_UNAVAILABLE' });
    }
    const selectedIds = anchorCandidates.map((u) => u.id);
    const capabilityIds = selected.capability_bindings.map((b) => b.capability_id).slice(0, 10);
    const preview = await getKnowledgeContextPackagePreview({
      purpose: cpPurpose,
      anchor: { type: 'knowledge_unit', id: anchorId },
      selected_ids: selectedIds,
      scene_instance_id: selected.instance_id,
      capability_ids: capabilityIds,
    });
    const projection = preview.agent_projection;
    if (!projection) {
      throw Object.assign(new Error('预览没有返回可核对的范围说明，这次未调用模型。'), { code: 'ERR_AGENT_PROJECTION_UNAVAILABLE' });
    }
    if (projection.blocked_count > 0) {
      throw Object.assign(
        new Error(`有 ${projection.blocked_count} 项资料被阻断（来源失效/超预算），本次未调用模型——请先重新授权资料。`),
        { code: 'ERR_AGENT_PROJECTION_BLOCKED' },
      );
    }
    const sceneScope = preview.scene_scope ?? null;
    const effectiveSelectedIds = sceneScope && sceneScope.effective_selected_ids.length > 0
      ? sceneScope.effective_selected_ids
      : selectedIds;
    const anchorUnit = anchorCandidates.find((u) => u.id === anchorId);
    // 四次收口：主进程签发预览依据。没有它就启动不了——这正是「普通预览 / 别的实例的
    // 预览 / 旧配置的预览」不能授权本次启动的机制所在。
    const scenePreview = preview.scene_preview ?? null;
    if (!scenePreview) {
      throw Object.assign(
        new Error('程序没有签发场景预览依据（这张预览不能用来启动）——请重试「查看实际范围」。'),
        { code: 'ERR_SCENE_PREVIEW_REQUIRED' },
      );
    }
    return {
      instanceId: selected.instance_id,
      instanceRevision: selected.revision,
      purpose: cpPurpose,
      anchorId,
      anchorTitle: anchorUnit ? anchorUnit.title : anchorId.slice(0, 8),
      effectiveSelectedIds,
      filteredOut: sceneScope ? sceneScope.filtered_out : [],
      invokedCapabilityIds: sceneScope ? sceneScope.invoked_capability_ids : [],
      capabilityIds,
      selectionCommitment: preview.context_package?.selection_commitment ?? '',
      projectionCommitment: projection.projection_commitment,
      generation: preview.generation,
      requestedIds: projection.requested_ids,
      deliveredCount: projection.delivered_ids.length,
      configuredCount: selected.material_authorizations.length,
      requestedCount: selectedIds.length,
      previewedAt: new Date().toISOString(),
      previewId: scenePreview.preview_id,
      previewExpiresAt: scenePreview.expires_at,
      sourceContext: sceneScope && Array.isArray(sceneScope.source_context) ? sceneScope.source_context : [],
      modelContext: sceneScope && Array.isArray(sceneScope.model_context) ? sceneScope.model_context : [],
      modelSuggestion: sceneScope && sceneScope.model_suggestion && typeof sceneScope.model_suggestion === 'object'
        ? (sceneScope.model_suggestion as SceneModelSuggestionView)
        : null,
    };
  }

  /** 两次预览是否指向同一份「实际范围」——不一致就必须重新确认，不能沿用旧承诺。 */
  function samePreview(a: ScopePreview, b: ScopePreview): boolean {
    return a.instanceId === b.instanceId
      && a.instanceRevision === b.instanceRevision
      && a.anchorId === b.anchorId
      && a.selectionCommitment === b.selectionCommitment
      && a.projectionCommitment === b.projectionCommitment
      && a.generation === b.generation
      && a.sourceContext.length === b.sourceContext.length
      && a.sourceContext.every((s) => b.sourceContext.some((t) => s.source_id === t.source_id && s.digest === t.digest))
      && a.modelContext.length === b.modelContext.length
      && a.modelContext.every((m) => b.modelContext.some((t) => m.model_id === t.model_id && m.content_digest === t.content_digest))
      && a.effectiveSelectedIds.length === b.effectiveSelectedIds.length
      && a.effectiveSelectedIds.every((id) => b.effectiveSelectedIds.includes(id))
      && a.filteredOut.length === b.filteredOut.length;
  }

  /** 第一步：查看实际范围（不建运行）。 */
  async function handlePreviewScope() {
    if (!selected || busy) return;
    if (!isSceneInstanceUsable(selected.phase)) {
      setErrorMsg('请先点「继续」，再查看本次发送内容。');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    setScopePreview(null);
    try {
      const snapshot = await previewRunScope();
      setScopePreview(snapshot);
      if (!snapshot.effectiveSelectedIds.includes(snapshot.anchorId)) {
        setErrorMsg('主要资料经工具处理后不能用于本次生成，请另选一份资料，或调整工具后重试。');
      }
    } catch (e) {
      reportError(e, '查看实际范围失败');
    } finally {
      setBusy(false);
    }
  }

  /** 退出预览（不启动）：请主进程按窗口 + 受信会话核验归属后作废这张依据。 */
  async function handleDiscardPreview() {
    const snapshot = scopePreview;
    setScopePreview(null);
    if (!snapshot || !snapshot.previewId) {
      setNotice('已退出这次范围预览——没有创建运行。');
      return;
    }
    try {
      await discardScenePreview(snapshot.previewId);
      setNotice('已退出这次范围预览——没有创建运行（这张预览依据已作废，不能再用它启动）。');
    } catch (e) {
      // 依据已过期或已被替换：退出本身仍然成立，如实说明依据状态，不假装作废成功。
      reportError(e, '作废预览依据失败');
      setNotice('已退出这次范围预览——没有创建运行。');
    }
  }

  /** 第二步：确认启动——原样使用刚才那份预览的集合与承诺；范围变了先要求重新确认。 */
  async function handleConfirmStart() {
    if (!selected || busy) return;
    const snapshot = scopePreview;
    if (!snapshot || snapshot.instanceId !== selected.instance_id) {
      setErrorMsg('请先「查看实际范围」，确认保留与剔除之后再启动。');
      return;
    }
    if (!snapshot.effectiveSelectedIds.includes(snapshot.anchorId)) {
      setErrorMsg('主要资料经工具处理后不能用于本次生成，请另选一份资料后重试。');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      // 确认时再预览一次：配置/来源/实际范围在「查看」之后变了，就不能沿用旧承诺。
      const fresh = await previewRunScope();
      if (!samePreview(snapshot, fresh)) {
        setScopePreview(fresh);
        setNotice('范围在你查看之后发生了变化——已刷新为最新一次预览，请再确认一遍后启动（本次未创建运行）。');
        if (!fresh.effectiveSelectedIds.includes(fresh.anchorId)) {
          setErrorMsg('主要资料经工具处理后不能用于本次生成，请另选一份资料后重试。');
        }
        return;
      }
      // 统一运行队列：场景直跑也排进同一条串行队列；派发时重新预览，范围变了就停在
      // 「需要重新确认」，不会拿这里看到的旧承诺直接外发。
      const entry = enqueueAgentRun({
        kind: 'scene',
        label: `${selected.title}：${(selected.goal_text || selected.title).slice(0, 30)}`,
        instance_id: snapshot.instanceId,
        instance_title: selected.title,
        request_text: (selected.goal_text || selected.title).slice(0, 2000),
        expected_output: 'deliberation_note',
        // 冻结「用户刚刚确认过的实际范围」：主要资料、承诺、代次与送达集合一起进队列。
        confirmed_scope: {
          anchor_id: snapshot.anchorId,
          selection_commitment: snapshot.selectionCommitment,
          projection_commitment: snapshot.projectionCommitment,
          generation: snapshot.generation,
          delivered_ids: snapshot.requestedIds,
        },
      });
      if (!entry) {
        setErrorMsg('没能排进队列（可能是本机存储已满），本次没有启动运行。');
        return;
      }
      scheduleQueuePump(0);
      const settled = await waitForQueueRun(entry.id, 8000);
      if (!settled?.run_id) {
        setNotice(settled?.status === 'needs_confirm'
          ? '范围在排队期间变了，需要重新确认后再启动（本次没有创建运行）。'
          : '这次运行已排进队列；轮到后会自动开始，可在运行中心看状态。');
        return;
      }
      const run = await agentRunRunStatus(settled.run_id, snapshot.instanceId);
      setRunView(run as never);
      setScopePreview(null);
      setNotice(
        snapshot.filteredOut.length > 0
          ? `运行已启动：按你确认的范围送达 ${snapshot.deliveredCount} 条（剔除 ${snapshot.filteredOut.length} 条）。`
          : `运行已启动：按你确认的范围送达 ${snapshot.deliveredCount} 条。`,
      );
      await refreshDetail(selected.instance_id);
      await refreshList();
      stopPolling();
      pollRef.current = window.setInterval(async () => {
        try {
          // 带实例身份读状态：主进程按登记归属核对（别的实例读不到这条运行）。
          const latest = await agentRunRunStatus(run.run_id, selected.instance_id);
          setRunView(latest);
          if (latest.status !== 'running' && latest.status !== 'termination_pending') {
            stopPolling();
            await refreshDetail(selected.instance_id);
          }
        } catch {
          stopPolling();
        }
      }, 1200);
    } catch (e) {
      reportError(e, '启动运行失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleCancelRun() {
    const runId = runView?.run_id ?? runningSummary?.run_id;
    if (!runId) return;
    // 「已请求」与「已终止」分开：这里只表示取消请求已发出，终态由运行状态/历史给出。
    setCancelRequestedAt(new Date().toISOString());
    try {
      // 带实例身份取消：主进程按登记归属核对，归属不符直接拒绝（不终止别人的运行）。
      await agentRunCancel(runId, selected?.instance_id);
      setNotice('已请求取消：终态以运行状态为准（迟到的结果不会改写已取消的运行）。');
      if (selected) await refreshDetail(selected.instance_id);
    } catch (e) {
      setCancelRequestedAt(null);
      reportError(e, '取消运行失败');
    }
  }

  /** 打开一条运行详情：读落盘的脱敏回执视图（重启后仍可开）。 */
  async function handleOpenRun(summaryId: string) {
    if (openRunId === summaryId) {
      setOpenRunId(null);
      setOpenReceipt(null);
      return;
    }
    setOpenRunId(summaryId);
    setOpenReceipt(null);
    try {
      const { receiptView } = await getSceneRunSummary(summaryId);
      setOpenReceipt(receiptView);
    } catch (e) {
      setOpenReceipt(null);
      reportError(e, '读取运行记录失败');
    }
  }

  /** 编辑已保存实例：移除资料授权、解绑工具、重绑工具版本。 */
  async function handleApplyEdit() {
    if (!selected || busy) return;
    const removals = editRemoveDocs;
    const unbinds = editRemoveCaps;
    const sourceRemovals = editRemoveSources;
    const modelRemovals = editRemoveModels;
    const rebinds = editRebinds;
    if (removals.length === 0 && unbinds.length === 0 && sourceRemovals.length === 0 && modelRemovals.length === 0 && rebinds.length === 0) {
      setErrorMsg('没有要应用的变更——先勾选要移除的资料/工具/来源/认识，或改一个工具版本。');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const { instance, changed } = await updateSceneInstance({
        instanceId: selected.instance_id,
        baseRevision: selected.revision,
        removeMaterialDocumentIds: removals,
        removeCapabilityIds: unbinds,
        removeSourceIds: sourceRemovals,
        removeModelIds: modelRemovals,
        rebindCapabilityVersions: rebinds,
        detail: '用户在场景页编辑授权范围',
      });
      setDetail({ instance, runs: runSummaries });
      setScopeCheck(null);
      setEditRemoveDocs([]);
      setEditRemoveCaps([]);
      setEditRemoveSources([]);
      setEditRemoveModels([]);
      setEditRebinds([]);
      setNotice(changed
        ? (instance.phase === 'draft'
          ? '已保存变更：范围变了，实例回到草稿——请重新「继续」完成复核，之后才能运行。'
          : '已保存变更。')
        : '没有实际变化。');
      await refreshList();
    } catch (e) {
      reportError(e, '保存场景变更失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div id="gp-scene-instances" data-testid="gp-scene-instances-page" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-section)' }}>
      <section style={cardStyle}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 'var(--spacing-md)', flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <h2 style={sectionTitleStyle}>长期场景</h2>
            <p style={{ ...mutedStyle, fontSize: 'var(--font-size-aux)', maxWidth: '66ch' }}>
              保存常用资料和设置，下次接着做。
            </p>
          </div>
          <div style={rowStyle}>
            {onStartCrossScene && (
              <button
                type="button"
                className="gp-btn-secondary"
                data-testid="gp-scene-cross-task"
                onClick={() => onStartCrossScene('这几个长期场景各自怎么看这件事？请分别给出判断、依据与下一步，最后汇总共同点与分歧。')}
              >
                发起跨场景任务
              </button>
            )}
            <button
              type="button"
              className="gp-btn-primary"
              data-testid="gp-scene-instance-new"
              onClick={() => { setFormOpen((v) => !v); setErrorMsg(null); }}
            >
              {formOpen ? '收起新建' : '新建场景'}
            </button>
          </div>
        </div>
        {notice && (
          <p data-testid="gp-scene-instance-notice" style={{ ...mutedStyle, color: 'var(--color-ink)' }}>{notice}</p>
        )}
        {errorMsg && !gateBlocked && (
          <p data-testid="gp-scene-instance-error" style={{ ...mutedStyle, color: 'var(--color-accent)' }}>{errorMsg}</p>
        )}
        {gateBlocked && <StorageGateNotice what="长期场景" testId="gp-scene-needs-archive" />}
      </section>

      {formOpen && (
        <section style={cardStyle} data-testid="gp-scene-instance-form">
          <h3 style={sectionTitleStyle}>新建长期场景</h3>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--font-size-aux)' }}>
            叫什么？
            <input
              className="gp-input"
              data-testid="gp-scene-instance-title"
              value={title}
              maxLength={200}
              placeholder="比如：每周数学建模复盘"
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--font-size-aux)' }}>
            想长期关注什么？
            <textarea
              className="gp-input"
              data-testid="gp-scene-instance-goal"
              value={goalText}
              rows={3}
              maxLength={4000}
              placeholder="写下你想持续推进的方向，以及怎样算有进展"
              onChange={(e) => setGoalText(e.target.value)}
            />
          </label>

          <details style={disclosureStyle}>
            <summary style={disclosureSummaryStyle}>添加资料（可选）</summary>
            <div style={disclosureBodyStyle}>
              <p style={mutedStyle}>勾选即允许本次使用这些资料；每次运行前都会展示实际发送范围。</p>
              {documents.length === 0 ? (
                <p style={mutedStyle}>还没有可添加的资料，可以先去「导入文档」。</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 180, overflowY: 'auto' }}>
                  {documents.slice(0, 40).map((d) => (
                    <label key={d.id} data-testid="gp-scene-instance-doc" data-doc-id={d.id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 'var(--font-size-aux)' }}>
                      <input type="checkbox" checked={pickedDocs.includes(d.id)} onChange={() => toggle(pickedDocs, d.id, setPickedDocs)} />
                      <span>{d.title}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          </details>

          <details style={disclosureStyle}>
            <summary style={disclosureSummaryStyle}>添加工具（可选）</summary>
            <div style={disclosureBodyStyle}>
              <p style={mutedStyle}>勾选即允许本次使用这些工具；实际调用情况会随运行结果显示。</p>
              {capabilities.length === 0 ? (
                <p style={mutedStyle}>暂时没有可添加的工具，也可以先创建场景。</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 180, overflowY: 'auto' }}>
                  {capabilities.map((c) => (
                    <label key={c.capability_id} data-testid="gp-scene-instance-cap" data-capability-id={c.capability_id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 'var(--font-size-aux)' }}>
                      <input type="checkbox" checked={pickedCaps.includes(c.capability_id)} onChange={() => toggle(pickedCaps, c.capability_id, setPickedCaps)} />
                      <span>{c.name}</span>
                      <span style={chipStyle}>{c.status === 'disabled' ? '已停用' : '可用'}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          </details>

          <details style={disclosureStyle}>
            <summary style={disclosureSummaryStyle}>添加生活来源（可选）</summary>
            <div style={disclosureBodyStyle} data-testid="gp-scene-instance-sources">
              <p style={mutedStyle}>勾选即允许本次使用来源中下列范围的信息；每次运行前都会展示实际发送范围。</p>
              {sources.length === 0 ? (
                <p style={mutedStyle}>当前没有可添加的生活来源，可以先在「此刻」导入本地日历。</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 180, overflowY: 'auto' }}>
                  {sources.map((s) => (
                    <label key={s.sourceId} data-testid="gp-scene-instance-source" data-source-id={s.sourceId} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 'var(--font-size-aux)' }}>
                      <input
                        type="checkbox"
                        checked={pickedSources.includes(s.sourceId)}
                        disabled={s.status !== 'active'}
                        onChange={() => toggle(pickedSources, s.sourceId, setPickedSources)}
                      />
                      <span>{s.displayName || s.sourceId}</span>
                      <span style={chipStyle}>{s.status === 'active' ? '可用' : s.status === 'disabled' ? '已停用' : '已撤销'}</span>
                      <span style={{ color: 'var(--color-text-muted)' }}>{s.purpose}</span>
                      <span style={{ color: 'var(--color-text-muted)' }}>范围：{s.scopes.join(' / ') || '以来源授权为准'}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          </details>

          <details style={disclosureStyle}>
            <summary style={disclosureSummaryStyle}>添加个人认识（可选）</summary>
            <div style={disclosureBodyStyle} data-testid="gp-scene-instance-models">
              <p style={mutedStyle}>默认全不选。勾选即允许本次使用这些关于自己的认识；确认一条认识不等于允许场景使用它。</p>
              {models.length === 0 ? (
                <p style={mutedStyle}>当前没有可添加的认识，可以先在成长页的周复盘里确认一条。</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 180, overflowY: 'auto' }}>
                  {models.map((m) => (
                    <label key={m.id} data-testid="gp-scene-instance-model" data-model-id={m.id} data-model-version={String(m.version)} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 'var(--font-size-aux)' }}>
                      <input
                        type="checkbox"
                        checked={pickedModels.includes(m.id)}
                        onChange={() => toggle(pickedModels, m.id, setPickedModels)}
                      />
                      <span>{m.dimension}</span>
                      <span style={chipStyle}>{m.scope === null ? '通用' : m.scope}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          </details>

          <details style={disclosureStyle}>
            <summary style={disclosureSummaryStyle}>场景类型与提醒（可选）</summary>
            <div style={disclosureBodyStyle}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--font-size-aux)' }}>
                场景类型
                <select
                  className="gp-input"
                  data-testid="gp-scene-instance-purpose"
                  value={purpose}
                  onChange={(e) => setPurpose(e.target.value as SceneInstancePurpose)}
                >
                  <option value="knowledge_review">知识回顾</option>
                  <option value="world_exploration">世界探索</option>
                  <option value="external_signal_learning">外部信号学习</option>
                </select>
              </label>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 'var(--font-size-aux)' }}>
                  <input type="checkbox" data-testid="gp-scene-instance-cadence" checked={cadenceEnabled} onChange={(e) => setCadenceEnabled(e.target.checked)} />
                  定期提醒我回来（提醒不会自动开始运行）
                </label>
                {cadenceEnabled && (
                  <div style={rowStyle}>
                    <select className="gp-input" style={{ width: 140 }} value={cadenceKind} onChange={(e) => setCadenceKind(e.target.value as SceneCadence['kind'])}>
                      <option value="manual">手动</option>
                      <option value="daily">每天</option>
                      <option value="weekly">每周</option>
                    </select>
                    {cadenceKind === 'weekly' && (
                      <select className="gp-input" style={{ width: 120 }} value={cadenceWeekday} onChange={(e) => setCadenceWeekday(Number(e.target.value))}>
                        {['周一', '周二', '周三', '周四', '周五', '周六', '周日'].map((n, i) => (
                          <option key={n} value={i + 1}>{n}</option>
                        ))}
                      </select>
                    )}
                  </div>
                )}
              </div>
            </div>
          </details>

          <button type="button" className="gp-btn-primary" data-testid="gp-scene-instance-create" onClick={handleCreate} disabled={busy} style={{ alignSelf: 'flex-start' }}>
            创建场景
          </button>
        </section>
      )}

      <section style={cardStyle}>
        <h3 style={sectionTitleStyle}>已有场景</h3>
        {instances.length === 0 ? (
          <p style={mutedStyle}>还没有场景。先创建一个，之后随时回来继续。</p>
        ) : (
          <div data-testid="gp-scene-instance-list" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 'var(--spacing-md)' }}>
            {instances.map((inst) => {
              const active = inst.instance_id === selectedId;
              return (
                <button
                  key={inst.instance_id}
                  type="button"
                  data-testid="gp-scene-instance-card"
                  data-instance-id={inst.instance_id}
                  data-phase={inst.phase}
                  onClick={() => { setSelectedId(inst.instance_id); setNotice(null); setErrorMsg(null); }}
                  style={{
                    textAlign: 'left',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                    padding: 'var(--spacing-md)',
                    borderRadius: 'var(--radius-card)',
                    border: active ? '1px solid var(--color-accent)' : '1px solid var(--hairline-color)',
                    background: 'transparent',
                    cursor: 'pointer',
                  }}
                >
                  <span style={{ fontSize: 'var(--font-size-aux)', fontWeight: 600 }}>{inst.title}</span>
                  <span style={rowStyle}>
                    <span style={chipStyle}>{describeScenePurpose(inst.purpose)}</span>
                    {/* 草稿阶段和「还没开始」是同一件事，不再叠两个胶囊重复说一遍；
                        周期只在真的开了周期时才显示。 */}
                    {inst.phase === 'draft' ? null : <span style={chipStyle}>{describeSceneInstancePhase(inst.phase)}</span>}
                    {inst.cadence && inst.cadence.enabled ? <span style={chipStyle}>{describeCadence(inst.cadence)}</span> : null}
                  </span>
                  <span style={mutedStyle}>
                    {inst.last_entered_at ? `上次进入：${formatShortDate(inst.last_entered_at)}` : '还没开始'}
                    {inst.material_authorizations.length > 0 ? ` · ${inst.material_authorizations.length} 份资料` : ''}
                  </span>
                  <span style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-accent)' }}>
                    {inst.last_entered_at ? '继续 →' : '进入 →'}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {selected && (
        <section style={cardStyle} data-testid="gp-scene-instance-detail" data-instance-id={selected.instance_id}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 'var(--spacing-md)', flexWrap: 'wrap', alignItems: 'center' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <h3 style={sectionTitleStyle}>{selected.title}</h3>
              <span data-testid="gp-scene-instance-phase" style={mutedStyle}>
                状态：{describeSceneInstancePhase(selected.phase)} · 类型：{describeScenePurpose(selected.purpose)} ·
                提醒：{describeCadence(selected.cadence)}
              </span>
            </div>
            <div style={rowStyle}>
              {!isSceneInstanceTerminal(selected.phase) && (
                <button type="button" className="gp-btn-primary" data-testid="gp-scene-instance-enter" onClick={handleEnter} disabled={busy || selected.phase === 'paused'}>
                  继续
                </button>
              )}
              {selected.phase === 'active' && (
                <button type="button" className="gp-btn-secondary" data-testid="gp-scene-instance-pause" onClick={handlePause} disabled={busy}>
                  暂停
                </button>
              )}
              {selected.phase === 'paused' && (
                <button type="button" className="gp-btn-secondary" data-testid="gp-scene-instance-resume" onClick={handleResume} disabled={busy}>
                  继续
                </button>
              )}
              {!isSceneInstanceTerminal(selected.phase) && (
                <button type="button" className="gp-btn-ghost" data-testid="gp-scene-instance-close" onClick={handleClose} disabled={busy}>
                  关闭场景
                </button>
              )}
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 'var(--spacing-md)',
              alignItems: 'center',
              padding: 'var(--spacing-sm) var(--spacing-md)',
              borderRadius: 'var(--radius-card)',
              border: '1px solid var(--hairline-color)',
            }}
            data-testid="gp-scene-reminder-settings"
          >
            <span style={{ fontSize: 'var(--font-size-aux)' }}>
              提醒：{selected.cadence.enabled ? describeCadence(selected.cadence) : '周期提醒未开启'}
              {selected.cadence.enabled && reminderPref ? ` · 本机 ${reminderPref.time}（${reminderPref.paused ? '已暂停' : '生效中'}）` : ''}
            </span>
            {selected.cadence.enabled && reminderPref && (
              <>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--font-size-aux)' }}>
                  提醒节奏
                  <select
                    className="gp-input"
                    style={{ width: 168 }}
                    data-testid="gp-scene-reminder-cadence"
                    value={reminderPref.cadence_override}
                    onChange={(event) => {
                      const next = event.target.value as SceneReminderCadenceOverride;
                      if (setSceneReminderCadence(selected.instance_id, next)) {
                        setReminderNotice(next === 'auto'
                          ? '提醒节奏改回跟随场景本身的周期。'
                          : next === 'monthly' ? '提醒节奏改成每月一次（只影响提醒，不改场景周期）。' : '提醒节奏改成每 N 天一次（只影响提醒，不改场景周期）。');
                        setReminderTick((value) => value + 1);
                      } else {
                        setReminderNotice('本机保存失败，提醒节奏没有改。');
                      }
                    }}
                  >
                    <option value="auto">跟随场景（{describeCadence(selected.cadence)}）</option>
                    <option value="monthly">每月某日（本机）</option>
                    <option value="every_days">每 N 天（本机）</option>
                  </select>
                </label>
                {reminderPref.cadence_override === 'monthly' && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--font-size-aux)' }}>
                    每月第
                    <input
                      type="number"
                      className="gp-input"
                      min={1}
                      max={31}
                      style={{ width: 72 }}
                      data-testid="gp-scene-reminder-monthly-day"
                      value={reminderPref.monthly_day}
                      onChange={(event) => {
                        if (setSceneReminderCadence(selected.instance_id, 'monthly', { monthlyDay: Number(event.target.value) })) {
                          setReminderNotice(`提醒改为每月 ${Number(event.target.value)} 日（短月落在当月最后一天）。`);
                          setReminderTick((value) => value + 1);
                        }
                      }}
                    />
                    日
                  </label>
                )}
                {reminderPref.cadence_override === 'every_days' && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--font-size-aux)' }}>
                    每
                    <input
                      type="number"
                      className="gp-input"
                      min={1}
                      max={365}
                      style={{ width: 72 }}
                      data-testid="gp-scene-reminder-every-days"
                      value={reminderPref.every_days}
                      onChange={(event) => {
                        if (setSceneReminderCadence(selected.instance_id, 'every_days', { everyDays: Number(event.target.value) })) {
                          setReminderNotice(`提醒改为每 ${Number(event.target.value)} 天一次，从今天起算。`);
                          setReminderTick((value) => value + 1);
                        }
                      }}
                    />
                    天（从 {reminderPref.anchor_date} 起算）
                  </label>
                )}
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--font-size-aux)' }}>
                  提醒时刻
                  <input
                    type="time"
                    className="gp-input"
                    style={{ width: 116 }}
                    data-testid="gp-scene-reminder-time"
                    value={reminderPref.time || DEFAULT_REMINDER_TIME}
                    onChange={(event) => {
                      const next = event.target.value;
                      if (!next) return;
                      if (setSceneReminderTime(selected.instance_id, next)) {
                        setReminderNotice(`提醒改到 ${next}（本机时间）。`);
                        setReminderTick((value) => value + 1);
                      } else {
                        setReminderNotice('本机保存失败，提醒时刻没有写下。');
                      }
                    }}
                  />
                </label>
                {reminderPref.paused ? (
                  <button
                    type="button"
                    className="gp-btn-secondary"
                    data-testid="gp-scene-reminder-resume"
                    onClick={() => {
                      if (setSceneReminderPaused(selected.instance_id, false)) {
                        setReminderNotice('提醒已恢复。');
                        setReminderTick((value) => value + 1);
                      } else {
                        setReminderNotice('本机保存失败，提醒没有恢复。');
                      }
                    }}
                  >
                    恢复提醒
                  </button>
                ) : (
                  <button
                    type="button"
                    className="gp-btn-ghost"
                    data-testid="gp-scene-reminder-pause"
                    onClick={() => {
                      if (setSceneReminderPaused(selected.instance_id, true)) {
                        setReminderNotice('提醒已暂停；场景本身不受影响。');
                        setReminderTick((value) => value + 1);
                      } else {
                        setReminderNotice('本机保存失败，提醒没有暂停。');
                      }
                    }}
                  >
                    暂停提醒
                  </button>
                )}
                <span style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
                  同一周期只提醒一次；应用关闭时没有后台提醒，下次打开会汇总补上。
                </span>
              </>
            )}
            {reminderNotice && (
              <span role="status" style={{ fontSize: 'var(--font-size-aux)' }} data-testid="gp-scene-reminder-notice">
                {reminderNotice}
              </span>
            )}
          </div>

          {selected.goal_text && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 'var(--font-size-aux)' }}>长期关注</span>
              <p style={{ ...mutedStyle, color: 'var(--color-ink)' }}>{selected.goal_text}</p>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 'var(--spacing-md)', alignItems: 'start' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 'var(--font-size-aux)' }}>会使用的资料</span>
              {selected.material_authorizations.length === 0 ? (
                <p style={mutedStyle}>没有选择资料{selected.phase === 'closed' ? '（关闭时已清空）' : '，运行时不会读取资料'}。</p>
              ) : (
                <ul style={listStyle} data-testid="gp-scene-instance-materials">
                  {selected.material_authorizations.map((m) => {
                    const doc = documents.find((d) => d.id === m.document_id);
                    return (
                      <li key={m.document_id} data-document-id={m.document_id}>
                        {doc?.title ?? m.document_id} · 已允许使用
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 'var(--font-size-aux)' }}>会使用的工具</span>
              {selected.capability_bindings.length === 0 ? (
                <p style={mutedStyle}>没有选择工具。</p>
              ) : (
                <ul style={listStyle} data-testid="gp-scene-instance-capabilities">
                  {selected.capability_bindings.map((b) => {
                    const capability = capabilities.find((c) => c.capability_id === b.capability_id);
                    return (
                      <li key={b.capability_id} data-capability-id={b.capability_id}>
                        {capability?.name ?? b.capability_id} · 已允许调用
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }} data-testid="gp-scene-instance-source-bindings">
              <span style={{ fontSize: 'var(--font-size-aux)' }}>会使用的生活来源</span>
              {(selected.source_authorizations ?? []).length === 0 ? (
                <p style={mutedStyle}>没有选择生活来源。</p>
              ) : (
                <ul style={listStyle}>
                  {(selected.source_authorizations ?? []).map((s) => {
                    const source = sources.find((row) => row.sourceId === s.source_id);
                    return (
                      <li key={s.source_id} data-source-id={s.source_id}>
                        {source?.displayName || '生活来源'} · {s.source_id} · 范围：{s.scopes.join(' / ') || '以来源授权为准'}
                        {source?.purpose ? ` · ${source.purpose}` : ''}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }} data-testid="gp-scene-instance-model-bindings">
              <span style={{ fontSize: 'var(--font-size-aux)' }}>会使用的个人认识</span>
              {(selected.model_authorizations ?? []).length === 0 ? (
                <p style={mutedStyle}>没有允许这个场景使用的认识。</p>
              ) : (
                <ul style={listStyle}>
                  {(selected.model_authorizations ?? []).map((m) => {
                    const model = models.find((row) => row.id === m.model_id);
                    return (
                      <li key={m.model_id} data-model-id={m.model_id} data-model-version={String(m.version)}>
                        {model?.dimension ?? m.model_id} · {model?.scope === null ? '通用' : model?.scope ?? '按已选范围'}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          <details style={disclosureStyle} data-testid="gp-scene-instance-runtime-details">
            <summary style={disclosureSummaryStyle}>运行详情</summary>
            <div style={disclosureBodyStyle}>
              <p style={mutedStyle}>
                场景 ID：{selected.instance_id} · 配置代次：{selected.revision} · 内部状态：{selected.phase}
              </p>
              <p style={mutedStyle}>
                已准备 {selected.entry_count} 次 · 最近准备：{formatMoment(selected.last_entered_at)}
              </p>
              {selected.material_authorizations.length > 0 && (
                <ul style={listStyle}>
                  {selected.material_authorizations.map((m) => (
                    <li key={`runtime-doc-${m.document_id}`}>
                      资料 {m.document_id} · 版本摘要 {m.source_digest ?? '无'} · 允许于 {formatMoment(m.authorized_at)}
                    </li>
                  ))}
                </ul>
              )}
              {selected.capability_bindings.length > 0 && (
                <ul style={listStyle}>
                  {selected.capability_bindings.map((b) => (
                    <li key={`runtime-cap-${b.capability_id}`}>
                      工具 {b.capability_id} · 版本 {b.capability_version} · 允许于 {formatMoment(b.bound_at)}
                    </li>
                  ))}
                </ul>
              )}
              {(selected.source_authorizations ?? []).length > 0 && (
                <ul style={listStyle}>
                  {(selected.source_authorizations ?? []).map((s) => (
                    <li key={`runtime-source-${s.source_id}`}>
                      来源 {s.source_id} · 内容版本 {s.content_version} · 允许于 {formatMoment(s.authorized_at)}
                    </li>
                  ))}
                </ul>
              )}
              {(selected.model_authorizations ?? []).length > 0 && (
                <ul style={listStyle}>
                  {(selected.model_authorizations ?? []).map((m) => (
                    <li key={`runtime-model-${m.model_id}`}>
                      认识 {m.model_id} · 版本 {m.version} · 允许于 {formatMoment(m.authorized_at)}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </details>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-testid="gp-scene-instance-edit">
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 'var(--spacing-sm)', flexWrap: 'wrap', alignItems: 'center' }}>
              <span style={{ fontSize: 'var(--font-size-aux)' }}>调整使用范围</span>
              {!isSceneInstanceTerminal(selected.phase) && (
                <button
                  type="button"
                  className="gp-btn-ghost"
                  data-testid="gp-scene-instance-edit-toggle"
                  onClick={() => {
                    setEditOpen((v) => !v);
                    setEditRemoveDocs([]);
                    setEditRemoveCaps([]);
                    setEditRemoveSources([]);
                    setEditRemoveModels([]);
                    setEditRebinds([]);
                  }}
                  disabled={busy}
                >
                  {editOpen ? '收起编辑' : '编辑配置'}
                </button>
              )}
            </div>
            {editOpen && !isSceneInstanceTerminal(selected.phase) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-testid="gp-scene-instance-edit-panel">
                <p style={mutedStyle}>
                  范围真的变化时，实例会回到草稿——必须重新「继续」完成复核，旧授权不会被用来跑新配置。
                </p>
                {selected.material_authorizations.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ fontSize: 'var(--font-size-aux)' }}>要移除的资料授权</span>
                    {selected.material_authorizations.map((m) => {
                      const doc = documents.find((d) => d.id === m.document_id);
                      return (
                        <label key={m.document_id} style={{ fontSize: 'var(--font-size-aux)' }}>
                          <input
                            type="checkbox"
                            data-testid="gp-scene-instance-edit-doc"
                            data-document-id={m.document_id}
                            checked={editRemoveDocs.includes(m.document_id)}
                            onChange={() => toggle(editRemoveDocs, m.document_id, setEditRemoveDocs)}
                          />{' '}
                          {doc?.title ?? m.document_id.slice(0, 8)}
                        </label>
                      );
                    })}
                  </div>
                )}
                {(selected.source_authorizations ?? []).length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ fontSize: 'var(--font-size-aux)' }}>要移除的来源授权</span>
                    {(selected.source_authorizations ?? []).map((s) => (
                      <label key={s.source_id} style={{ fontSize: 'var(--font-size-aux)' }}>
                        <input
                          type="checkbox"
                          data-testid="gp-scene-instance-edit-source"
                          data-source-id={s.source_id}
                          checked={editRemoveSources.includes(s.source_id)}
                          onChange={() => toggle(editRemoveSources, s.source_id, setEditRemoveSources)}
                        />{' '}
                        {s.source_id}（v{s.content_version.slice(0, 12)}）
                      </label>
                    ))}
                  </div>
                )}
                {(selected.model_authorizations ?? []).length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ fontSize: 'var(--font-size-aux)' }}>要移除的认识授权</span>
                    {(selected.model_authorizations ?? []).map((m) => (
                      <label key={m.model_id} style={{ fontSize: 'var(--font-size-aux)' }}>
                        <input
                          type="checkbox"
                          data-testid="gp-scene-instance-edit-model"
                          data-model-id={m.model_id}
                          checked={editRemoveModels.includes(m.model_id)}
                          onChange={() => toggle(editRemoveModels, m.model_id, setEditRemoveModels)}
                        />{' '}
                        {m.model_id.slice(0, 8)}（v{m.version}）
                      </label>
                    ))}
                  </div>
                )}
                {selected.capability_bindings.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ fontSize: 'var(--font-size-aux)' }}>要解绑的工具</span>
                    {selected.capability_bindings.map((b) => (
                      <label key={b.capability_id} style={{ fontSize: 'var(--font-size-aux)' }}>
                        <input
                          type="checkbox"
                          data-testid="gp-scene-instance-edit-cap"
                          data-capability-id={b.capability_id}
                          checked={editRemoveCaps.includes(b.capability_id)}
                          onChange={() => toggle(editRemoveCaps, b.capability_id, setEditRemoveCaps)}
                        />{' '}
                        {b.capability_id}（当前 v{b.capability_version}）
                      </label>
                    ))}
                  </div>
                )}
                {capabilities.length > 0 && selected.capability_bindings.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ fontSize: 'var(--font-size-aux)' }}>重绑工具版本（按当前注册中心版本）</span>
                    {selected.capability_bindings.map((b) => {
                      const current = capabilities.find((c) => c.capability_id === b.capability_id);
                      const picked = editRebinds.find((r) => r.capability_id === b.capability_id);
                      return (
                        <label key={`rebind-${b.capability_id}`} style={{ fontSize: 'var(--font-size-aux)' }}>
                          <input
                            type="checkbox"
                            data-testid="gp-scene-instance-edit-rebind"
                            data-capability-id={b.capability_id}
                            checked={Boolean(picked)}
                            onChange={() => {
                              setEditRebinds((rows) => (picked
                                ? rows.filter((r) => r.capability_id !== b.capability_id)
                                : [...rows, {
                                  capability_id: b.capability_id,
                                  capability_version: current ? current.version : b.capability_version,
                                }]));
                            }}
                          />{' '}
                          {b.capability_id}：v{b.capability_version} → v{current ? current.version : b.capability_version}
                        </label>
                      );
                    })}
                  </div>
                )}
                <div style={rowStyle}>
                  <button
                    type="button"
                    className="gp-btn-secondary"
                    data-testid="gp-scene-instance-edit-apply"
                    onClick={handleApplyEdit}
                    disabled={busy}
                  >
                    保存变更
                  </button>
                </div>
              </div>
            )}
          </div>

          {scopeCheck && (
            <div data-testid="gp-scene-instance-scope-check" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 'var(--font-size-aux)' }}>最近一次运行前复核（{formatMoment(scopeCheck.checked_at)}）</span>
              <p style={mutedStyle}>
                工具 {scopeCheck.capabilities.length} 项均可用 · 资料 {scopeCheck.materials.length} 份均可读。
                复核只证明「现在能进」，不等于授权外发——启动仍会按当时的实际范围再核验一次。
              </p>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 'var(--spacing-sm)', flexWrap: 'wrap', alignItems: 'center' }}>
              <span style={{ fontSize: 'var(--font-size-aux)' }}>运行</span>
              <div style={rowStyle}>
                <button
                  type="button"
                  className="gp-btn-primary"
                  data-testid="gp-scene-instance-preview"
                  onClick={handlePreviewScope}
                  disabled={busy || !isSceneInstanceUsable(selected.phase) || Boolean(runningSummary) || Boolean(runView && (runView.status === 'running' || runView.status === 'termination_pending'))}
                >
                  查看实际范围
                </button>
                <button
                  type="button"
                  className="gp-btn-secondary"
                  data-testid="gp-scene-instance-start"
                  onClick={handleConfirmStart}
                  disabled={busy || !scopePreview || scopePreview.instanceId !== selected.instance_id || Boolean(runningSummary) || Boolean(runView && (runView.status === 'running' || runView.status === 'termination_pending'))}
                >
                  确认启动
                </button>
                {(runningSummary || (runView && (runView.status === 'running' || runView.status === 'termination_pending'))) && (
                  <button type="button" className="gp-btn-ghost" data-testid="gp-scene-instance-cancel" onClick={handleCancelRun}>
                    取消运行
                  </button>
                )}
              </div>
            </div>
            {anchorCandidates.length > 1 && (
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--font-size-aux)' }}>
                本次运行的锚点（被过滤时可改选）
                <select
                  className="gp-input"
                  data-testid="gp-scene-instance-anchor"
                  value={anchorChoice ?? anchorCandidates[0].id}
                  onChange={(e) => { setAnchorChoice(e.target.value); setScopePreview(null); }}
                >
                  {anchorCandidates.map((u) => (
                    <option key={u.id} value={u.id}>{u.title}</option>
                  ))}
                </select>
              </label>
            )}
            {scopePreview && (
              <div
                data-testid="gp-scene-instance-scope-preview"
                data-instance-id={scopePreview.instanceId}
                data-preview-id={scopePreview.previewId}
                data-previewed-at={scopePreview.previewedAt}
                style={{ display: 'flex', flexDirection: 'column', gap: 4, border: '1px solid var(--hairline-color)', borderRadius: 'var(--radius-card)', padding: 'var(--spacing-sm)', background: 'var(--surface-card)' }}
              >
                <span style={{ fontSize: 'var(--font-size-aux)' }}>
                  实际范围（{formatMoment(scopePreview.previewedAt)} 预览 · 还没启动）：
                  配置资料 {scopePreview.configuredCount} 份 · 请求 {scopePreview.requestedCount} 条 ·
                  保留 {scopePreview.effectiveSelectedIds.length} 条 · 剔除 {scopePreview.filteredOut.length} 条 ·
                  预计送达 {scopePreview.deliveredCount} 条
                  {scopePreview.invokedCapabilityIds.length > 0
                    ? ` · 本次会调用 ${scopePreview.invokedCapabilityIds.join('、')}`
                    : ''}
                </span>
                <p style={mutedStyle}>锚点：{scopePreview.anchorTitle}</p>
                {scopePreview.sourceContext.length > 0 ? (
                  <ul style={listStyle} data-testid="gp-scene-instance-source-context">
                    {scopePreview.sourceContext.map((s) => (
                      <li key={s.source_id} data-source-id={s.source_id} data-digest={s.digest}>
                        来源 {sources.find((row) => row.sourceId === s.source_id)?.displayName || s.source_id} · {s.source_id} · 范围 {s.scopes.join(' / ')}
                        {' '}· 条目 {s.item_count} · 约束 {s.constraint_count}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {scopePreview.modelContext.length > 0 ? (
                  <ul style={listStyle} data-testid="gp-scene-instance-model-context">
                    {scopePreview.modelContext.map((m) => (
                      <li key={m.model_id} data-model-id={m.model_id} data-digest={m.content_digest} data-version={String(m.version)}>
                        认识 {m.dimension} · 范围 {m.scope === null ? '通用' : m.scope}
                        {' '}· 证据 {m.supporting_evidence_ids.length} 条 · 反证 {m.counter_evidence_count} 条
                      </li>
                    ))}
                  </ul>
                ) : null}
                <details style={disclosureStyle}>
                  <summary style={disclosureSummaryStyle}>运行详情</summary>
                  <div style={disclosureBodyStyle}>
                    <p style={mutedStyle}>预览依据：{scopePreview.previewId} · 预览时间：{formatMoment(scopePreview.previewedAt)}</p>
                    {scopePreview.sourceContext.map((s) => (
                      <p key={`preview-runtime-source-${s.source_id}`} style={mutedStyle}>
                        来源 {s.source_id} · 内容版本 {s.version} · 摘要 {s.digest}
                      </p>
                    ))}
                    {scopePreview.modelContext.map((m) => (
                      <p key={`preview-runtime-model-${m.model_id}`} style={mutedStyle}>
                        认识 {m.model_id} · 版本 {m.version} · 摘要 {m.content_digest}
                      </p>
                    ))}
                  </div>
                </details>
                {scopePreview.modelSuggestion ? (
                  <div
                    data-testid="gp-scene-instance-model-suggestion"
                    data-model-id={scopePreview.modelSuggestion.model_id}
                    data-version={String(scopePreview.modelSuggestion.version)}
                    data-digest={scopePreview.modelSuggestion.content_digest}
                    style={{
                      border: '1px solid var(--hairline-color)',
                      borderRadius: 'var(--radius-card)',
                      padding: 'var(--spacing-md)',
                      marginTop: 'var(--spacing-sm)',
                      background: 'var(--surface-sunken)',
                    }}
                  >
                    <p style={{ ...sectionTitleStyle, marginBottom: 4 }}>
                      这次建议按这条认识来（{scopePreview.modelSuggestion.dimension}）
                    </p>
                    <p data-testid="gp-scene-instance-model-suggestion-text" style={{ margin: '0 0 6px' }}>
                      {scopePreview.modelSuggestion.suggestion}
                    </p>
                    <p data-testid="gp-scene-instance-model-suggestion-why" style={{ ...mutedStyle, margin: '0 0 6px' }}>
                      为什么适用：{scopePreview.modelSuggestion.applicability_reason}
                    </p>
                    <details data-testid="gp-scene-instance-model-suggestion-source">
                      <summary style={{ cursor: 'pointer', ...mutedStyle }}>运行详情（认识来源与依据）</summary>
                      <ul style={listStyle}>
                        <li>认识 ID：{scopePreview.modelSuggestion.model_id}</li>
                        <li>维度：{scopePreview.modelSuggestion.dimension} · 版本 v{scopePreview.modelSuggestion.version}</li>
                        <li>
                          适用范围：
                          {scopePreview.modelSuggestion.scope === null ? '通用（不限条件）' : scopePreview.modelSuggestion.scope}
                        </li>
                        <li>正文摘要：{scopePreview.modelSuggestion.content_digest}</li>
                        <li>
                          支持证据：
                          {scopePreview.modelSuggestion.supporting_evidence_ids.length === 0
                            ? '（没有单独列出的证据）'
                            : scopePreview.modelSuggestion.supporting_evidence_ids.join('、')}
                        </li>
                      </ul>
                      <p style={mutedStyle}>
                        这条建议只在本机按已授权的认识生成，不会作为资料外发给模型；要改认识请去「成长」页。
                      </p>
                    </details>
                  </div>
                ) : null}
                {scopePreview.filteredOut.length > 0 ? (
                  <ul style={listStyle} data-testid="gp-scene-instance-scope-filtered">
                    {scopePreview.filteredOut.map((row) => (
                      <li key={row.object_id} data-object-id={row.object_id} data-reason={row.reason}>
                        剔除「{row.title || row.object_id.slice(0, 8)}」——
                        {row.reason === 'unresolved_placeholder'
                          ? '正文含未完成标记（TODO/待补/占位），不能外发'
                          : row.reason === 'empty_or_too_short'
                            ? '正文为空或过短，不能外发'
                            : row.reason}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p data-testid="gp-scene-instance-scope-kept-all" style={mutedStyle}>
                    这次没有条目被剔除——保留的 {scopePreview.effectiveSelectedIds.length} 条都会参与外发。
                  </p>
                )}
                {!scopePreview.effectiveSelectedIds.includes(scopePreview.anchorId) && (
                  <p data-testid="gp-scene-instance-scope-anchor-filtered" style={{ ...mutedStyle, color: 'var(--color-accent)' }}>
                    锚点「{scopePreview.anchorTitle}」被过滤掉了——先在上面改选另一个锚点（或调整资料/工具），再查看一次范围。
                  </p>
                )}
                <div style={rowStyle}>
                  <button
                    type="button"
                    className="gp-btn-ghost"
                    data-testid="gp-scene-instance-preview-discard"
                    disabled={busy}
                    onClick={() => { void handleDiscardPreview(); }}
                  >
                    退出（不启动）
                  </button>
                </div>
              </div>
            )}
            {runView && (
              <p data-testid="gp-scene-instance-run-live" data-status={runView.status} style={mutedStyle}>
                本次运行 {runView.run_id.slice(0, 8)} · 状态 {runView.status === 'termination_pending' ? '取消处理中' : describeSceneRunStatus(runView.status)}
                {runView.steps ? ` · 模型请求 ${runView.steps.provider_requests} · 工具调用 ${runView.steps.tool_calls}` : ''}
              </p>
            )}
            {cancelRequestedAt && (
              <p data-testid="gp-scene-instance-cancel-requested" data-requested-at={cancelRequestedAt} style={mutedStyle}>
                已请求取消（{formatMoment(cancelRequestedAt)}）——这不等于已终止：终态以运行状态与历史为准。
              </p>
            )}
            {runSummaries.length === 0 ? (
              <p style={mutedStyle}>还没有运行记录。启动一次运行，终态会写进这里（正文与提示不进历史）。</p>
            ) : (
              <ul style={listStyle} data-testid="gp-scene-instance-runs">
                {runSummaries.map((r) => (
                  <li key={r.summary_id} data-testid="gp-scene-instance-run" data-run-id={r.run_id} data-status={r.status} data-summary-id={r.summary_id}>
                    <div style={{ display: 'flex', gap: 'var(--spacing-sm)', flexWrap: 'wrap', alignItems: 'baseline' }}>
                      <span>
                        {formatMoment(r.started_at)} → {formatMoment(r.ended_at)} · {describeSceneRunStatus(r.status)} ·
                        {r.run_kind === 'agent_run' ? ' 确认单运行' : ' 场景运行'} · 步骤 {r.steps} ·
                        配置资料 {r.scope_summary.configured_material_count} 份 · 实际送达 {r.scope_summary.delivered_knowledge_count} 条 ·
                        请求工具 {r.scope_summary.capability_ids.length} 项 · 实际调用 {r.scope_summary.invoked_capability_ids.length} 项
                        {r.error_code ? ` · ${r.error_code}` : ''}
                        {r.note ? ` · ${r.note}` : ''}
                      </span>
                      <button
                        type="button"
                        className="gp-btn-ghost"
                        data-testid="gp-scene-instance-run-open"
                        onClick={() => void handleOpenRun(r.summary_id)}
                      >
                        {openRunId === r.summary_id ? '收起详情' : '查看详情'}
                      </button>
                    </div>
                    {openRunId === r.summary_id && (
                      <div data-testid="gp-scene-instance-run-detail" style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 4 }}>
                        {openReceipt ? (
                          <p data-testid="gp-scene-instance-run-receipt" style={mutedStyle}>
                            运行记录：{describeSceneRunStatus(openReceipt.status)} · 模型 {openReceipt.model_mode} ·
                            引擎核验 {openReceipt.engine_verified ? '已通过' : '未通过'} ·
                            模型请求 {openReceipt.steps.provider_requests} · 工具调用 {openReceipt.steps.tool_calls} ·
                            送达 {openReceipt.context.delivered_count} 条 · 阻断 {openReceipt.context.blocked_count} 项 ·
                            候选 {openReceipt.candidates.emitted} 个（采纳 {openReceipt.candidates.accepted}）·
                            权限请求 {openReceipt.permissions.requested}（拒绝 {openReceipt.permissions.denied}）·
                            临时目录已清 {openReceipt.temp_dir_cleaned ? '是' : '否'} ·
                            用时 {openReceipt.duration_ms} ms
                            {openReceipt.error_code ? ` · ${openReceipt.error_code}` : ''}
                          </p>
                        ) : (
                          <p data-testid="gp-scene-instance-run-receipt-missing" style={mutedStyle}>
                            这条运行没有可用的记录（可能没有产生，或早于记录功能）——按现状显示，不冒充可查。
                          </p>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}

      {/* 开发期的固定脚本演示（M4E 静态原型）：默认收起，点「看示例」才渲染。
          它不是你的真实场景，也不会写入档案；放在这里只是为了需要时能对照流程。 */}
      <section style={cardStyle} data-testid="gp-scene-prototype-prompt">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
          <span style={mutedStyle}>示例不会写入你的档案。</span>
          <button
            type="button"
            className="gp-btn-ghost"
            data-testid="gp-scene-prototype-open"
            onClick={() => setShowPrototype((v) => !v)}
          >
            {showPrototype ? '收起示例' : '看示例'}
          </button>
        </div>
      </section>
      {showPrototype ? <ScenePrototypePage /> : null}
    </div>
  );
}
