/**
 * ScenarioWorkbench — 场景工作台 W1（从一句需求到确认一条行动）。
 *
 * 流程：输入需求 → 推荐材料与能力（ScenarioRecommend，确定性匹配）→ 勾选装配
 *   （ScenarioAssemble）→ 发送范围预览（GetKnowledgeContextPackagePreview，CAS）
 *   → 启动前按已确认选择重算并比对（过期/撤销 → 要求刷新，模型调用为零）
 *   → Pi 受控思辨（既有 AgentRunStart/Status/Cancel 链）→ action_step_draft 候选
 *   → 用户编辑 → 既有行动确认流（runCreateActionFlow → CreateAction，幂等）。
 * 失败/取消：工作台保留，仍可手动继续填写行动草稿。
 */
import { useEffect, useRef, useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { runCreateActionFlow } from '../lib/action-save-flow';
import { ExperienceRecall } from '../components/ExperienceRecall';
import { enqueueAgentRun, scheduleQueuePump } from '../lib/agent-run-queue';
import { ActionBackflowPanel } from '../components/ActionBackflowPanel';
import {
  scenarioRecommend,
  scenarioAssemble,
  scenarioConfirmRun,
  getKnowledgeContextPackagePreview,
  agentRunStart,
  agentRunStatus,
  agentRunRunStatus,
  agentRunCancel,
  type ScenarioRecommendationView,
  type ScenarioWorkbenchView,
  type ScenarioCapabilityEffectView,
  type ScenarioModelRouteView,
  type ExternalCapabilityEvidenceView,
  type AgentRunSummaryView,
} from '../lib/data-command';
import {
  createWorkbenchSession,
  updateWorkbenchSession,
  attachActionToSession,
  archiveWorkbenchSession,
  abandonWorkbenchSession,
  listWorkbenchSessions,
  getWorkbenchSession,
  isSessionRecoverable,
  isSessionTerminal,
  latestChangeSummary,
  workbenchActionIdempotencyKey,
  type WorkbenchSession,
} from '../lib/workbench-session';
import { fileThreadsFromProjection, hasMainConversation, readConversationSession } from '../services/conversation-bridge';
import '../styles/workbench-synthesis-v6.css';

type Phase = 'input' | 'recommended' | 'assembled' | 'confirmed' | 'running' | 'drafted' | 'saved';

function friendlySessionPhase(phase: WorkbenchSession['phase']): string {
  const labels: Partial<Record<WorkbenchSession['phase'], string>> = {
    draft: '尚未发送', awaiting_confirmation: '等你确认', running: '正在生成', action_created: '行动已创建', archived: '已保留', abandoned: '已放弃',
  };
  return labels[phase] ?? '进行中';
}

function friendlySessionNotice(notice: string): string {
  if (notice.startsWith('已创建临时工作台会话')) return '已保留这次工作，确认发送前不会生成内容。';
  if (notice.startsWith('临时工作台会话未创建')) return '这次内容暂时没有保存，仍可以继续。';
  if (notice.startsWith('已找回未归档')) return '已按原 ID 找回上次提交的行动，记录仍是一条。可以接着完成或收尾。';
  if (notice.startsWith('已找回')) return '已找回上次的内容，可以从这里继续。';
  if (notice.startsWith('上次会话')) return '上次生成没有完成，请重新确认后再试。';
  if (notice.startsWith('会话已归档')) return '这次工作已收尾，已创建的行动和复盘都保留。';
  if (notice.startsWith('会话已放弃')) return '这次工作已放弃，已经保存的成果不受影响。';
  if (notice.startsWith('行动已保存')) return '行动已创建，但还没有关联到这次工作，请重试。';
  if (notice.includes('进度记录失败')) return '当前步骤已完成，但进度暂时没有保存，可以继续。';
  return '这次工作有变化，请查看处理详情。';
}

/** 稳定意图指纹（同输入同输出；不含 generation/时间戳）——renderer 内部一致性比对用 */
function stableFp(input: { title: string; due_date?: string | null }): string {
  return JSON.stringify([input.title, input.due_date ?? null]);
}

/** 场景命令失败的用户可读提示：把稳定错误码翻译成下一步动作（评审真机反馈：只显示「scenario command failed」无法定位）。 */
const SCENARIO_ERROR_HINTS: Record<string, string> = {
  ERR_NOT_MIGRATED: '当前是普通模式实例，工作台只在文件模式实例里可用——请用仓库根的「启动成长合伙人-验收.bat」启动后再试',
  ERR_SCENARIO_REQUEST_EMPTY: '需求文本为空——请先填写这次想推进的事情',
  ERR_SCENARIO_REQUEST_TOO_LONG: '需求文本过长——请精简后再试',
  ERR_SCENARIO_MATERIAL_UNKNOWN: '推荐结果已过期或材料不存在——请重新「生成推荐」后再装配',
  ERR_SCENARIO_MATERIAL_DISABLED: '所选材料已停用——请重新「生成推荐」并勾选',
  ERR_SCENARIO_CAPABILITY_UNKNOWN: '能力未登记或已下线——请重新「生成推荐」',
  ERR_SCENARIO_CAPABILITY_DISABLED: '所选能力已停用——请重新「生成推荐」并勾选',
  ERR_SCENARIO_CAPABILITY_NOT_APPLICABLE: '所选能力不能参与这类运行——请重新「生成推荐」并只勾选可参与能力',
  ERR_SCENARIO_ANCHOR_INVALID: '请至少选择一条已整理好的内容作为本次依据；参考文档仅供参考',
  ERR_SCENARIO_ANCHOR_UNAVAILABLE: '请先在「知识」中确认可用内容，再回来选择',
  ERR_SCENARIO_FILTERED_EMPTY: '处理后没有可用于本次生成的内容，请调整选择',
  ERR_SCENARIO_CONFIRMATION_REQUIRED: '请重新查看并确认发送内容',
  ERR_SCENARIO_CONFIRMATION_MISMATCH: '需求或资料已经变化，请重新查看并确认发送内容',
  ERR_SCENARIO_CONFIRMATION_EXPIRED: '确认已过期，请重新查看发送内容',
  ERR_SCENARIO_MATERIAL_UNAVAILABLE: '这份资料已移除，请重新选择。',
  ERR_AGENT_PROJECTION_UNAVAILABLE: '参考资料整理失败——请确认所选知识仍然有效后重试',
};

function scenarioErrorText(e: unknown, fallback: string): string {
  const code = (e as { code?: string } | null)?.code;
  if (typeof code === 'string' && SCENARIO_ERROR_HINTS[code]) {
    return SCENARIO_ERROR_HINTS[code];
  }
  const msg = e instanceof Error ? e.message : '';
  if (msg) return `${msg}${code && msg !== code ? `（${code}）` : ''}`;
  return fallback;
}

/** W4 会话命令失败的用户可读提示（稳定码 → 下一步动作）。 */
const SESSION_ERROR_HINTS: Record<string, string> = {
  ERR_NOT_MIGRATED: '工作台要存在本机档案里。先把档案存到本机，再回来建（刚才写的需求不会丢，可以继续往下走）。',
  ERR_SESSION_NOT_FOUND: '会话不存在或已过期（30 天 TTL）',
  ERR_SESSION_REVISION_CONFLICT: '会话刚被其他窗口更新——本地面板已过期，请刷新后重试',
  ERR_SESSION_PHASE_TRANSITION: '会话阶段不允许该操作（如已归档/已放弃后再修改）',
  ERR_SESSION_ACTION_CONFLICT: '该会话已绑定另一条行动——请勿重复创建',
  ERR_SESSION_ARCHIVE_CONFLICT: '归档信息与已归档记录不一致（保留清单或记录不同）',
  ERR_SESSION_TERMINAL: '会话已封存（归档/放弃），不能再变更',
  ERR_PAYLOAD: '会话参数不合法——请检查标题与需求正文',
};

function sessionErrorText(e: unknown): string {
  const code = (e as { code?: string } | null)?.code;
  if (typeof code === 'string' && SESSION_ERROR_HINTS[code]) {
    return `${SESSION_ERROR_HINTS[code]}（${code}）`;
  }
  const msg = e instanceof Error ? e.message : '';
  return msg || '会话操作失败';
}

/* W3 视觉精修：全部对齐 tokens.css 语义/组件令牌（此前引用了不存在的
   --color-surface/--color-border 等，fallback=transparent 导致卡片透明、
   沙漏背景直透压住正文）。卡片=纸墨卡配方；按钮/输入复用全局类。 */
const cardStyle: React.CSSProperties = {
  border: '1px solid var(--hairline-color)',
  borderRadius: 'var(--radius-card)',
  padding: 'var(--spacing-lg)',
  background: 'var(--surface-card)',
  boxShadow: 'inset 0 1px 0 var(--card-edge-highlight)',
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-sm)',
};

const sectionTitleStyle: React.CSSProperties = {
  fontSize: 'var(--font-size-section-title)',
  fontWeight: 600,
  color: 'var(--color-ink)',
  margin: 0,
};

const mutedStyle: React.CSSProperties = {
  color: 'var(--color-text-muted)',
  fontSize: 'var(--font-size-aux)',
  lineHeight: 1.6,
};

const chipStyle: React.CSSProperties = {
  fontSize: 'var(--font-size-micro)',
  padding: '1px 8px',
  borderRadius: 'var(--radius-tag)',
  border: '1px solid var(--color-divider)',
  color: 'var(--color-text-muted)',
  whiteSpace: 'nowrap',
};

const primaryButtonStyle: React.CSSProperties = {
  alignSelf: 'flex-start',
};

const ghostButtonStyle: React.CSSProperties = {
  alignSelf: 'flex-start',
};

export function ScenarioWorkbench({ onNavigate, initialSessionId, onReturnToChat }: {
  onNavigate?: (page: 'now' | 'knowledge' | 'workspace') => void;
  initialSessionId?: string | null;
  onReturnToChat?: () => void;
} = {}) {
  const { kernel, applyRemoteCommit, rehydrateSession, version } = useKernel();
  const [phase, setPhase] = useState<Phase>('input');
  const [requestText, setRequestText] = useState('');
  const [recommendation, setRecommendation] = useState<ScenarioRecommendationView | null>(null);
  const [selectedMaterials, setSelectedMaterials] = useState<string[]>([]);
  const [selectedCapabilities, setSelectedCapabilities] = useState<string[]>([]);
  const [workbench, setWorkbench] = useState<ScenarioWorkbenchView | null>(null);
  const [preview, setPreview] = useState<{
    generation: number;
    selection_commitment: string;
    projection_commitment: string;
    delivered_ids: string[];
    selected_count: number;
    /** 权威投影：实际送达候选（context_package.selected_items）。 */
    delivered_items: { object_id: string; object_type: string }[];
    /** 权威投影：被阻断条目（来源失效/超预算等）。 */
    blocked_items: { object_id: string; reason_code: string }[];
    /** 锚点正文是否进入模型投影（delivered_ids=实际获得正文投影的 ID 集）。 */
    anchor_in_projection: boolean;
  } | null>(null);
  const [run, setRun] = useState<AgentRunSummaryView | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftDue, setDraftDue] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  /** 模型未产出可用草稿/运行失败/取消时打开手动填写区（评审 1：不能只提示不给出路）。 */
  const [manualOpen, setManualOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [savedActionId, setSavedActionId] = useState<string | null>(null);
  /** 评审 4 轮卡第 3 项：能力实际参与的可观察结果（过滤了哪些材料、保留了哪些）。 */
  const [capabilityEffects, setCapabilityEffects] = useState<ScenarioCapabilityEffectView | null>(null);
  /** P11 第四轮收口（卡 2）：外部能力真执行的九字段证据（版本/摘要/剔除规模）。 */
  const [externalEvidence, setExternalEvidence] = useState<ExternalCapabilityEvidenceView[]>([]);
  /** W1 最后一轮：主进程实际解析的模型路由（确认单回执；不再由渲染端猜测）。 */
  const [modelRoute, setModelRoute] = useState<ScenarioModelRouteView | null>(null);
  /**
   * 评审 8 轮卡：云端发送治理授权的用户确认面——看清发给哪个模型、发哪些材料后，
   * 明确勾选才允许「启动运行」。主进程侧仍由 authorizeConversationSend 在实际
   * 外发前 fail-closed 核验（双保险）。
   */
  const [cloudSendAuthorized, setCloudSendAuthorized] = useState(false);
  const pollRef = useRef<number | null>(null);
  /** W4 收口 2：放弃后运行轮询守卫——迟到的运行状态/候选不再回页、不再触发业务写入。 */
  const abandonRunGuardRef = useRef(false);
  const draftRef = useRef<{ draftId?: string; submissionIdempotencyKey?: string | null; submissionFingerprint?: string | null }>({});
  const saveStateRef = useRef<string>('idle');
  /**
   * 评审 3（三轮）：预览成功即固化的「确认快照」——预览、确认与启动共用同一份
   * 范围（需求文本 + 能力清单 + 参与投影的知识项），启动不得改用其它口径
   * （如把仅供参考的文档混入 CAS）。
   */
  const confirmedSnapshotRef = useRef<{ request_text: string; capability_ids: string[]; knowledge_ids: string[] } | null>(null);
  /**
   * 评审 5 轮卡：过滤前移——「确认发送范围」即完成能力过滤并按最终知识集+
   * 最终锚点生成最终预览；本 ref 固化确认单与最终范围，启动只执行这份确认。
   */
  const confirmedRunRef = useRef<{
    confirmation_id: string;
    request_text: string;
    capability_ids: string[];
    knowledge_ids: string[];
    anchor: { type: 'knowledge_unit' | 'knowledge_collection'; id: string; title?: string };
    /** 四轮卡：确认单签入的工作台会话（运行归属）；启动必须带同一个会话 ID。 */
    workbench_session_id: string;
  } | null>(null);

  /* ── W4：临时工作台会话（短暂实例：创建→装配→完成→归档/放弃→下次找回）── */
  const [session, setSession] = useState<WorkbenchSession | null>(null);
  const [sessionList, setSessionList] = useState<WorkbenchSession[]>([]);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const [arrivalSandActive, setArrivalSandActive] = useState(false);
  const arrivalSandTimerRef = useRef<number | null>(null);
  const chatArrivalRef = useRef(Boolean(initialSessionId && onReturnToChat));
  const [sourceStatus, setSourceStatus] = useState<'none' | 'checking' | 'available' | 'missing' | 'unverified'>('none');
  /** W4 收口 3：归档保留清单——行动固定保留，复盘/知识由用户逐类勾选。 */
  const [archiveState, setArchiveState] = useState<{
    options: { reflections: { id: string; title: string }[]; knowledge: { id: string; title: string }[] };
    checks: { reflections: string[]; knowledge: string[] };
  }>({ options: { reflections: [], knowledge: [] }, checks: { reflections: [], knowledge: [] } });
  // W4 收口 3（二次退回）：归档清单必须等读模型两轮一致（同步稳定）才允许确认，
  // 避免「权威档案已有两条复盘、界面只看到一条」的半程清单。
  // P2-2 修正：稳定性自检不能只依赖 version 变化触发——权威档案追平后若没有新的
  // version 事件，第二轮比对永远等不到，归档按钮就永久 disabled（用户记录的
  // 「归档按钮偶发等待」）。这里在未稳定时自行安排一次有限重试，收敛后自动可用。
  const [archiveListStable, setArchiveListStable] = useState(false);
  const archiveSnapshotRef = useRef('');
  const archiveRetryRef = useRef(0);
  const archiveTimerRef = useRef<number | null>(null);

  async function refreshSessions() {
    try {
      const rows = await listWorkbenchSessions();
      setSessionList(rows);
      return rows;
    } catch {
      return []; // 会话列表读取失败不阻断 W1 主流程（存储门/legacy 模式）
    }
  }

  function applySession(next: WorkbenchSession | null) {
    setSession(next);
    void refreshSessions();
  }

  /** 创建会话（幂等键一次一换；已有活跃会话则复用）。失败返回 null，不阻断 W1 流程。 */
  async function ensureSession(origin: 'chat' | 'workbench'): Promise<WorkbenchSession | null> {
    if (session && isSessionRecoverable(session)) return session;
    const text = requestText.trim();
    try {
      const resp = await createWorkbenchSession({
        title: text.slice(0, 60) || '临时工作台',
        requestText: text,
        origin,
        idempotencyKey: crypto.randomUUID(),
      });
      const created = resp.session ?? null;
      applySession(created);
      setSessionNotice(created ? '工作台已建好，可以继续往下走。' : null);
      return created;
    } catch (e) {
      setSessionNotice(`工作台没能建起来：${sessionErrorText(e)}（这次写的需求还在，可以接着用）`);
      return null;
    }
  }

  /** 恢复一个既有会话到界面（按相位映射；票据/运行态不恢复，如实标示）。 */
  async function restoreSession(s: WorkbenchSession) {
    setErrorMsg(null);
    setSessionNotice(null);
    applySession(s);
    // W4 收口 1：编辑后的需求也要读回（含归档清理后的空串——显示为空即如实）。
    setRequestText(s.request_text || '');
    try {
      // W4 收口 1：崩溃窗口恢复——CreateAction 已提交（幂等键 wb-action:<sid>）、
      // AttachAction 未落定。重放同键同 input 只找回原行动（不新建第二条），再补齐
      // 挂接；正式行动总数仍为一条。
      // W4 补验 2：手动草稿路径的中断会停在 awaiting_confirmation（confirmAction 先补记
      // draft→awaiting 相位与 pending_action，再 CreateAction，最后 attach）——因此
      // awaiting_confirmation 只要带着未消费的 pending_action，就是同一个崩溃窗口，
      // 必须走找回而不是「重新确认发送范围」。
      const crashWindowPhases = ['running', 'action_created', 'awaiting_confirmation'];
      if (crashWindowPhases.includes(s.phase) && s.pending_action) {
        try {
          const recoveredId = await recoverPendingAction(s);
          setSavedActionId(recoveredId);
          setDraftTitle(s.pending_action.title);
          setDraftDue(s.pending_action.due_date ?? '');
          setPhase('saved');
          refreshArchiveOptions(recoveredId, s);
          setSessionNotice('已找回未归档的工作台会话——中断前提交的行动已按原编号找回并写入档案（正式行动仍是一条）。可继续完成/复盘并归档。');
        } catch (recErr) {
          // W4 收口 1（二次退回）：只有主进程确认落盘才算成功；未确认时如实标示并给出路。
          setPhase('input');
          setSessionNotice(`会话已找回，但行动没有确认写进档案：${sessionErrorText(recErr)}——可稍后重试找回（原行动不会重复创建），或直接手动填写行动草稿。`);
        }
        return;
      }
      if (s.phase === 'action_created' && s.saved_action_id) {
        setSavedActionId(s.saved_action_id);
        setPhase('saved');
        refreshArchiveOptions(s.saved_action_id, s);
        setSessionNotice('已找回未归档的工作台会话——行动已创建，可继续完成/复盘并归档。');
        return;
      }
      if (s.phase === 'running') {
        // 中断如实标示：运行态不随存档恢复，外发为零。给出路：按当时范围重开装配
        // （重新确认发送范围=显式重试），或直接手动填写行动草稿（手动继续）。
        if (s.confirmed_snapshot) {
          const snap = s.confirmed_snapshot as { request_text?: unknown; capability_ids?: unknown; knowledge_ids?: unknown };
          setSelectedMaterials(Array.isArray(snap.knowledge_ids) ? (snap.knowledge_ids as string[]) : []);
          setSelectedCapabilities(Array.isArray(snap.capability_ids) ? (snap.capability_ids as string[]) : []);
          const wb = await scenarioAssemble({
            request_text: s.request_text,
            selected_material_ids: Array.isArray(snap.knowledge_ids) ? (snap.knowledge_ids as string[]) : [],
            selected_capability_ids: Array.isArray(snap.capability_ids) ? (snap.capability_ids as string[]) : [],
          });
          setWorkbench(wb);
          setPhase('assembled');
          setManualOpen(true);
          await refreshPreview(wb);
          setSessionNotice('上次会话停在「运行中」——程序重启后不会自动接着跑（重启后不会再向外发送）。已按当时范围重开装配：可重新「确认发送范围」后再跑（显式重试），或直接在下方手动填写行动草稿（手动继续）。');
          return;
        }
        setManualOpen(true);
        setPhase('input');
        setSessionNotice('上次会话停在「运行中」，但程序重启后不会自动接着跑（重启后不会再向外发送）。可重新生成推荐并确认后再跑，或直接手动填写行动草稿。');
        return;
      }
      if (s.phase === 'awaiting_confirmation' && s.confirmed_snapshot) {
        // 恢复装配面：按当前资料权限重算预览；确认单（票据）不恢复，须重新确认。
        const snap = s.confirmed_snapshot as { request_text?: unknown; capability_ids?: unknown; knowledge_ids?: unknown };
        setSelectedMaterials(Array.isArray(snap.knowledge_ids) ? (snap.knowledge_ids as string[]) : []);
        setSelectedCapabilities(Array.isArray(snap.capability_ids) ? (snap.capability_ids as string[]) : []);
        const wb = await scenarioAssemble({
          request_text: s.request_text,
          selected_material_ids: Array.isArray(snap.knowledge_ids) ? (snap.knowledge_ids as string[]) : [],
          selected_capability_ids: Array.isArray(snap.capability_ids) ? (snap.capability_ids as string[]) : [],
        });
        setWorkbench(wb);
        setPhase('assembled');
        await refreshPreview(wb);
        setSessionNotice('已找回等待确认的会话并按当前资料重算预览——原确认单不随存档恢复，请重新「确认发送范围」（或放弃本次运行、手动填写行动草稿）。');
        return;
      }
      setPhase('input');
      setSessionNotice('已找回草稿会话——继续生成推荐即可。');
    } catch (e) {
      setPhase('input');
      setSessionNotice(`会话已找回，但恢复装配失败：${sessionErrorText(e)}——请重新生成推荐。`);
    }
  }

  /**
   * W4 收口 1：崩溃窗口找回——按会话绑定的确定性幂等键（wb-action:<session_id>）
   * 重放行动创建。CreateAction 已提交时同键同 input 返回 existing:true 的原行动
   * （正式行动总数不变）；未提交时按用户已确认的意图真实创建一次。随后补齐挂接，
   * 并以主进程权威读回确认（phase=action_created 且 saved_action_id=原 ID）——
   * 未确认落盘一律向上抛错，绝不让界面假成功。
   */
  async function recoverPendingAction(s: WorkbenchSession): Promise<string> {
    if (!s.pending_action) throw new Error('会话未记录待挂回的行动意图');
    const api = (window as unknown as {
      electronAPI?: { gpData?: { command(c: unknown): Promise<{ ok: boolean; code?: string; message?: string }> } };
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
      { title: s.pending_action.title, due_date: s.pending_action.due_date },
      null,
      workbenchActionIdempotencyKey(s.session_id),
    );
    if (res.kind !== 'saved' || !res.createdObjectId) {
      throw new Error('行动重放未成功（提交键未命中且新建没有返回行动编号）');
    }
    const actionId = res.createdObjectId;
    // 挂接：用最新会话 revision；版本冲突时重读一次再试。
    let sess = s;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const att = await attachActionToSession({
          sessionId: s.session_id,
          baseRevision: sess.revision,
          actionId,
          runStatus: sess.run_status ?? null,
          detail: '崩溃恢复：重放提交键找回行动并补齐关联',
        });
        if (att.session) sess = att.session;
        break;
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === 'ERR_SESSION_REVISION_CONFLICT' && attempt === 0) {
          const fresh = await getWorkbenchSession(s.session_id);
          if (fresh) {
            sess = fresh;
            continue;
          }
        }
        throw e;
      }
    }
    const confirmed = await getWorkbenchSession(s.session_id);
    if (!confirmed || confirmed.phase !== 'action_created' || confirmed.saved_action_id !== actionId) {
      // 技术细节只进控制台：界面只说清「没成功、下一步怎么做」。
      console.warn('[workbench] 关联未达预期', { phase: confirmed?.phase, saved_action_id: confirmed?.saved_action_id, actionId });
      throw new Error('这次关联还没有确认写入档案。请重新找回这次会话，再试一次。');
    }
    applySession(confirmed);
    return actionId;
  }

  /** 保留清单：从读模型收集指定行动下挂的复盘 id（W2 权威判定=Reflection.action_ref_id）。 */
  function collectBackflowReflectionIds(actionId: string | null): string[] {
    if (!actionId || !kernel) return [];
    try {
      const rows = kernel.queryContext({ type: 'reflection', status: 'active' }) as unknown as Array<{
        id: string; action_ref_id?: string | null;
      }>;
      return rows.filter((r) => r && r.action_ref_id === actionId).map((r) => r.id);
    } catch {
      return [];
    }
  }

  /** 读模型取标题（归档面板选项展示；读不到时退回兜底文案）。 */
  function readModelTitle(id: string, fallback: string): string {
    try {
      const obj = (kernel as unknown as { readContext?: (id: string) => { title?: string; content?: string } | null } | null)?.readContext?.(id) ?? null;
      if (obj?.title) return String(obj.title);
      if (obj?.content) return String(obj.content).slice(0, 60);
    } catch {
      // 读模型缺失（legacy/未迁移）时退回兜底文案
    }
    return fallback;
  }

  /** W4 收口 3：归档保留清单选项——行动固定保留；复盘=已挂复盘；知识=确认快照知识∪所选材料中的知识单元。 */
  function refreshArchiveOptions(actionId: string, sess: WorkbenchSession | null) {
    const reflections = collectBackflowReflectionIds(actionId).map((id) => ({ id, title: readModelTitle(id, '复盘记录') }));
    const knowledgeCandidates = Array.from(new Set([
      ...(((sess?.confirmed_snapshot as { knowledge_ids?: string[] } | null)?.knowledge_ids) ?? []),
      ...((sess?.selected_material_ids ?? []) as string[]),
    ]));
    // 只保留真正的知识单元（document/collection 是参考材料，不进「知识」成果类）。
    const unitRows = kernel.queryContext({ type: 'knowledge_unit' }) as unknown as Array<{ id?: string }>;
    const unitSet = new Set(unitRows.map((u) => u.id).filter((x): x is string => typeof x === 'string'));
    const knowledge = knowledgeCandidates
      .filter((id) => unitSet.has(id))
      .map((id) => ({ id, title: readModelTitle(id, '知识') }));
    // 稳定判定：连续两轮读模型给出同一份清单（id 序列一致）才允许确认归档。
    const newKey = JSON.stringify([reflections.map((r) => r.id), knowledge.map((k) => k.id)]);
    const stableNow = newKey === archiveSnapshotRef.current;
    setArchiveListStable(stableNow);
    archiveSnapshotRef.current = newKey;
    // 未稳定：安排一次有限自检重试（读模型通常在同一帧后追平），避免按钮永久 disabled。
    if (!stableNow) {
      archiveRetryRef.current += 1;
      if (archiveRetryRef.current <= 3 && archiveTimerRef.current === null) {
        archiveTimerRef.current = window.setTimeout(() => {
          archiveTimerRef.current = null;
          refreshArchiveOptions(actionId, sess);
        }, 120);
      }
    } else {
      archiveRetryRef.current = 0;
    }
    setArchiveState((prev) => {
      // 保留用户已作的勾选：旧勾选 ∩ 新清单，再并上「新出现条目」（默认保留）；
      // 已被维护收敛掉的条目自然落出清单。
      const prevOptionRefs = new Set(prev.options.reflections.map((r) => r.id));
      const prevOptionKnow = new Set(prev.options.knowledge.map((k) => k.id));
      return {
        options: { reflections, knowledge },
        checks: {
          reflections: reflections
            .filter((r) => prev.checks.reflections.includes(r.id) || !prevOptionRefs.has(r.id))
            .map((r) => r.id),
          knowledge: knowledge
            .filter((k) => prev.checks.knowledge.includes(k.id) || !prevOptionKnow.has(k.id))
            .map((k) => k.id),
        },
      };
    });
  }

  /**
   * W4 收口 3：归档当前会话——用户逐类勾选保留清单（行动固定保留），引用与回执
   * 由主进程核验生成（活体/类型/归属）。归档成功即退出实例：临时态清空，选定成果
   * 留在正式档案现有路径（可按 ID 找回）。幂等：重复归档返回原会话。
   */
  async function archiveActiveSession() {
    if (!session || !savedActionId) return;
    // W4 收口 3（二次退回）：清单未稳定（读模型仍在追权威档案）时不受理归档，
    // 防止按半程清单落 keep_plan。
    if (!archiveListStable) {
      setErrorMsg('保留清单仍在与权威档案同步，请稍候再归档（清单稳定后按钮自动可用）。');
      return;
    }
    setBusy(true);
    try {
      await archiveWorkbenchSession({
        sessionId: session.session_id,
        baseRevision: session.revision,
        keepPlan: {
          action_ids: [savedActionId],
          reflection_ids: archiveState.checks.reflections,
          knowledge_ids: archiveState.checks.knowledge,
        },
        detail: '用户逐类确认保留清单后归档（引用与记录由程序核定）',
      });
      // 归档成功 → 退出实例：会话/草稿/预览/运行态全部清空，回到输入面。
      const archivedId = session.session_id;
      setSession(null);
      setSessionList((rows) => rows.filter((r) => r.session_id !== archivedId));
      setSavedActionId(null);
      setPhase('input');
      setRequestText('');
      setDraftTitle('');
      setDraftDue('');
      setManualOpen(false);
      setRecommendation(null);
      setWorkbench(null);
      setPreview(null);
      setRun(null);
      setCloudSendAuthorized(false);
      setArchiveState({ options: { reflections: [], knowledge: [] }, checks: { reflections: [], knowledge: [] } });
      setArchiveListStable(false);
      archiveSnapshotRef.current = '';
      archiveRetryRef.current = 0;
      if (archiveTimerRef.current !== null) {
        window.clearTimeout(archiveTimerRef.current);
        archiveTimerRef.current = null;
      }
      setSessionNotice('会话已归档：选定的成果保留在「此刻 / 成长 / 知识」现有路径（可按 ID 找回），本工作台已收尾退出。');
    } catch (e) {
      setErrorMsg(`归档失败：${sessionErrorText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  /**
   * W4 收口 2：放弃当前会话——运行中先终止运行（迟到候选不再回页、业务写入为零，
   * 终止未确认时如实显示），再落 abandoned；幂等。
   */
  async function abandonActiveSession() {
    if (!session) return;
    setBusy(true);
    try {
      // 先停轮询并置守卫：迟到的运行状态/候选不再回页。
      if (pollRef.current !== null) {
        window.clearInterval(pollRef.current);
        pollRef.current = null;
      }
      abandonRunGuardRef.current = true;
      const runId = run && run.status === 'running' ? run.run_id : '';
      const resp = await abandonWorkbenchSession({
        sessionId: session.session_id,
        baseRevision: session.revision,
        reason: '用户放弃本次工作台',
        runId: runId || undefined,
      });
      // W4 收口 2（二次退回）：按主进程回执如实展示终止状态——「已请求取消」与
      // 「已确认终止」分开说，不吞异常装成功。
      const outcome = (resp as unknown as { run_outcome?: { requested?: boolean; status_after?: string | null; note?: string } }).run_outcome ?? null;
      applySession(resp.session ?? null);
      setRun(null);
      setSavedActionId(null);
      setPhase('input');
      setRequestText('');
      setManualOpen(false);
      setSessionNotice(`会话已放弃并收敛（保留成果不受影响）。${outcome?.note ? `运行终止状态：${outcome.note}` : ''}`.trim());
    } catch (e) {
      abandonRunGuardRef.current = false; // 放弃失败：恢复轮询与界面
      setErrorMsg(`放弃会话失败：${sessionErrorText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  // 初次挂载：拉会话列表；带 initialSessionId（如从对话发起）时恢复该实例。
  useEffect(() => {
    void refreshSessions();
    if (initialSessionId) {
      getWorkbenchSession(initialSessionId)
        .then((s) => { if (s) void restoreSession(s); })
        .catch(() => setSessionNotice('未能找回指定的工作台会话（可能已过期或不存在）。'));
    }
    // eslint-disable-next-line
  }, [initialSessionId]);

  /* V6：到达真实标题时让既有砂场短暂停驻；任何编辑立即退出。
     从工作空间「继续这件事」过来也要有抵达，所以只要带 initialSessionId 就算一次抵达，
     不再要求同时存在「回到原讨论」。 */
  useEffect(() => {
    if (arrivalSandTimerRef.current !== null) {
      window.clearTimeout(arrivalSandTimerRef.current);
      arrivalSandTimerRef.current = null;
    }
    if (!initialSessionId || session?.session_id !== initialSessionId || !session.title.trim()) {
      setArrivalSandActive(false);
      return;
    }
    setArrivalSandActive(true);
    arrivalSandTimerRef.current = window.setTimeout(() => {
      arrivalSandTimerRef.current = null;
      setArrivalSandActive(false);
    }, 2600);
    return () => {
      if (arrivalSandTimerRef.current !== null) {
        window.clearTimeout(arrivalSandTimerRef.current);
        arrivalSandTimerRef.current = null;
      }
    };
  }, [initialSessionId, session?.session_id, session?.title]);

  function dismissArrivalSand() {
    chatArrivalRef.current = false;
    setArrivalSandActive(false);
    if (arrivalSandTimerRef.current !== null) {
      window.clearTimeout(arrivalSandTimerRef.current);
      arrivalSandTimerRef.current = null;
    }
  }

  // V5：来源失效只改变溯源状态，不删除或回填当前工作台内容。
  useEffect(() => {
    const threadId = session?.source_thread_id;
    const messageId = session?.source_message_id;
    if (!threadId || !messageId) { setSourceStatus('none'); return; }
    if (!hasMainConversation()) { setSourceStatus('unverified'); return; }
    let cancelled = false;
    setSourceStatus('checking');
    void readConversationSession().then((stored) => {
      if (cancelled) return;
      const projectionObjects = stored && 'projection' in stored ? stored.projection?.objects : undefined;
      const threads = fileThreadsFromProjection(projectionObjects);
      const found = threads.threads.some((thread) => thread.id === threadId
        && thread.messages.some((message) => message.id === messageId));
      setSourceStatus(found ? 'available' : 'missing');
    }).catch(() => { if (!cancelled) setSourceStatus('unverified'); });
    return () => { cancelled = true; };
  }, [session?.source_thread_id, session?.source_message_id]);

  // W4 收口 3：归档保留清单选项跟随读模型刷新——复盘/知识可能在「此刻 / 成长」页
  // 完成后才进入权威档案（版本号变化），回到工作台时选项必须如实可见。
  useEffect(() => {
    if (phase === 'saved' && savedActionId && session) {
      refreshArchiveOptions(savedActionId, session);
    }
    // eslint-disable-next-line
  }, [version, phase, savedActionId, session]);


  useEffect(() => () => {
    if (pollRef.current !== null) window.clearInterval(pollRef.current);
    if (archiveTimerRef.current !== null) window.clearTimeout(archiveTimerRef.current);
  }, []);

  function toggle(list: string[], id: string, set: (v: string[]) => void) {
    set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  }

  // 评审 3 补丁（M5 交接边界）：只有知识正文（knowledge_unit/knowledge_practice）
  // 能进入模型投影；document/knowledge_collection 是工作台参考材料，不参与预览与 CAS。
  const materialsPool =
    (workbench?.materials ?? recommendation?.materials ?? []) as Array<{ object_id: string; object_type: string; title: string }>;
  const isKnowledgeMaterial = (objectType: string) =>
    objectType === 'knowledge_unit' || objectType === 'knowledge_practice';
  const referenceMaterials = selectedMaterials.filter((id) => {
    const mat = materialsPool.find((m) => m.object_id === id);
    return !!mat && !isKnowledgeMaterial(mat.object_type);
  });
  const knowledgeSelectedIds = () =>
    selectedMaterials.filter((id) => {
      const mat = materialsPool.find((m) => m.object_id === id);
      return !!mat && isKnowledgeMaterial(mat.object_type);
    });

  async function doRecommend() {
    setErrorMsg(null);
    setBusy(true);
    try {
      const rec = await scenarioRecommend(requestText);
      setRecommendation(rec);
      // 评审 4 轮卡第 1 项：推荐只是建议——外发材料由用户明确勾选（不默认全选）。
      setSelectedMaterials([]);
      setSelectedCapabilities(rec.capabilities.map((c) => c.capability_id));
      setCapabilityEffects(null);
      setExternalEvidence([]);
      setPhase('recommended');
      // W4：第一次推进时创建临时会话（短暂实例的起点；失败不阻断主流程）。
      await ensureSession('workbench');
    } catch (e) {
      setErrorMsg(scenarioErrorText(e, '推荐失败'));
    } finally {
      setBusy(false);
    }
  }

  async function doAssemble() {
    setErrorMsg(null);
    setBusy(true);
    try {
      const wb = await scenarioAssemble({
        request_text: requestText,
        selected_material_ids: selectedMaterials,
        selected_capability_ids: selectedCapabilities,
      });
      setWorkbench(wb);
      setPhase('assembled');
      await refreshPreview(wb);
      // W4：把最终勾选记入会话（追忆附加，幂等去重；留 change_log 溯源）。
      if (session && isSessionRecoverable(session)) {
        try {
          const resp = await updateWorkbenchSession({
            sessionId: session.session_id,
            baseRevision: session.revision,
            appendMaterialIds: selectedMaterials,
            appendCapabilityIds: selectedCapabilities,
            detail: '装配工作台（记录材料与能力勾选）',
          });
          if (resp.session) applySession(resp.session);
        } catch {
          setSessionNotice('会话进度记录失败（装配本身已完成）——可继续操作。');
        }
      }
    } catch (e) {
      setErrorMsg(scenarioErrorText(e, '装配失败'));
    } finally {
      setBusy(false);
    }
  }

  async function refreshPreview(wb: ScenarioWorkbenchView | null = workbench) {
    if (!wb) return;
    setErrorMsg(null);
    setBusy(true);
    try {
      const knowledgeIds = knowledgeSelectedIds();
      const res = await getKnowledgeContextPackagePreview({
        purpose: wb.purpose,
        anchor: { type: wb.anchor.type, id: wb.anchor.id },
        selected_ids: knowledgeIds,
      });
      const nextPreview = previewFromResponse(res, wb.anchor.id);
      if (!nextPreview) {
        setErrorMsg('参考范围预览不可用（锚点或材料失效）');
        setPreview(null);
        return;
      }
      // 评审 3：实际送达以权威投影 delivered_ids 为准；锚点单独展示。
      setPreview(nextPreview);
      // 预览成功 → 固化确认快照（需求 + 能力 + 参与投影的知识项）。
      confirmedSnapshotRef.current = {
        request_text: wb.request_text,
        capability_ids: selectedCapabilities,
        knowledge_ids: knowledgeIds,
      };
      setStale(false);
    } catch (e) {
      setPreview(null);
      setErrorMsg(e instanceof Error ? e.message : '预览失败');
    } finally {
      setBusy(false);
    }
  }

  /** 预览响应 → 展示态（权威投影：实际送达/被阻断/锚点是否送达）；不完整返回 null。 */
  function previewFromResponse(
    res: Awaited<ReturnType<typeof getKnowledgeContextPackagePreview>>,
    anchorId: string,
  ) {
    const pkg = res.context_package;
    const projection = res.agent_projection;
    if (!pkg || !projection) return null;
    const deliveredIds: string[] = Array.isArray(projection.delivered_ids) ? projection.delivered_ids : [];
    const typeById = new Map((pkg.selected_items ?? []).map((s) => [s.object_id, s.object_type]));
    const deliveredItems = deliveredIds
      .filter((id) => id !== anchorId)
      .map((id) => ({ object_id: id, object_type: typeById.get(id) ?? 'knowledge_unit' }));
    const projectionBlocked = (pkg.selected_items ?? [])
      .map((s) => s.object_id)
      .filter((id) => !deliveredIds.includes(id))
      .map((id) => ({ object_id: id, reason_code: 'projection_budget_exceeded' }));
    return {
      generation: res.generation,
      selection_commitment: pkg.selection_commitment,
      projection_commitment: projection.projection_commitment,
      delivered_ids: deliveredIds,
      selected_count: deliveredItems.length,
      delivered_items: deliveredItems,
      blocked_items: [
        ...(pkg.blocked_items ?? []).map((b) => ({ object_id: b.object_id, reason_code: b.reason_code })),
        ...projectionBlocked,
      ],
      anchor_in_projection: deliveredIds.includes(anchorId),
    };
  }

  /**
   * 评审 5 轮卡第 2 项：过滤前移——「确认发送范围」先执行能力过滤，再按
   * 最终知识集 + 最终锚点生成最终预览；用户确认的即最终发送范围。
   */
  async function confirmSendScope() {
    if (!workbench) return;
    const knowledgeIds = knowledgeSelectedIds();
    if (knowledgeIds.length === 0) {
      setErrorMsg('请至少勾选一条知识材料作为本次运行的知识基础（参考材料不进入模型）');
      return;
    }
    setErrorMsg(null);
    setBusy(true);
    try {
      // 四轮卡：确认单必须绑定具体工作台会话（运行归属凭据）——没有会话就先补建一个，
      // 补建失败则不发确认（缺绑定的运行无法被任何会话证明归属，主进程也会拒绝启动）。
      const boundSession = session && isSessionRecoverable(session)
        ? session
        : await ensureSession('workbench');
      if (!boundSession) {
        setErrorMsg('本次运行需要绑定工作台会话，但会话未能创建——请重试「生成推荐」后再确认');
        return;
      }
      const confirmed = await scenarioConfirmRun({
        request_text: workbench.request_text,
        capability_ids: selectedCapabilities,
        knowledge_ids: knowledgeIds,
        anchor: { type: workbench.anchor.type, id: workbench.anchor.id },
        workbench_session_id: boundSession.session_id,
      });
      setCapabilityEffects(confirmed.capability_effects);
      // P11 第四轮收口（卡 2）：接住主进程真执行外部能力的证据，界面可核对
      // 实际版本、制品摘要与剔除规模——不再是「九字段只回到确认接口、页面没接收」。
      setExternalEvidence(Array.isArray(confirmed.external_capability_evidence) ? confirmed.external_capability_evidence : []);
      // W1 最后一轮：授权面板展示主进程实际解析的路由（供应商/模型/端点或回退原因）。
      setModelRoute(confirmed.model_route ?? null);
      // 确认单事实里的锚点是最终锚点（原锚点被过滤时主进程回退为首个保留项）。
      const finalAnchor = {
        type: confirmed.confirmation.facts.anchor.type,
        id: confirmed.confirmation.facts.anchor.id,
      };
      // 过滤之后才生成最终预览：保留项 + 最终锚点 = 用户即将确认的发送范围。
      const res = await getKnowledgeContextPackagePreview({
        purpose: workbench.purpose,
        anchor: finalAnchor,
        selected_ids: confirmed.effective_knowledge_ids,
      });
      const finalPreview = previewFromResponse(res, finalAnchor.id);
      if (!finalPreview) {
        setErrorMsg('最终发送范围预览不可用（锚点或材料失效）');
        setPreview(null);
        return;
      }
      setPreview(finalPreview);
      confirmedRunRef.current = {
        confirmation_id: confirmed.confirmation.confirmation_id,
        request_text: workbench.request_text,
        capability_ids: selectedCapabilities,
        knowledge_ids: confirmed.effective_knowledge_ids,
        anchor: { type: finalAnchor.type, id: finalAnchor.id },
        workbench_session_id: boundSession.session_id,
      };
      setStale(false);
      // 新一次确认 → 需要重新勾选治理授权（不继承上一次的授权状态）。
      setCloudSendAuthorized(false);
      setPhase('confirmed');
      // W4：会话推进到 awaiting_confirmation 并留确认快照（不含 confirmation_id/票据本身）。
      if (session && isSessionRecoverable(session)) {
        try {
          const resp = await updateWorkbenchSession({
            sessionId: session.session_id,
            baseRevision: session.revision,
            advancePhaseTo: 'awaiting_confirmation',
            confirmedSnapshot: {
              request_text: workbench.request_text,
              capability_ids: selectedCapabilities,
              knowledge_ids: confirmed.effective_knowledge_ids,
              anchor: { type: finalAnchor.type, id: finalAnchor.id },
            },
            detail: '确认发送范围（能力过滤与最终预览已确认）',
          });
          if (resp.session) applySession(resp.session);
        } catch (e) {
          setSessionNotice(`会话进度记录失败（确认本身已生效）：${sessionErrorText(e)}`);
        }
      }
    } catch (e) {
      setErrorMsg(scenarioErrorText(e, '确认发送范围失败'));
    } finally {
      setBusy(false);
    }
  }

  async function startRun() {
    const confirmed = confirmedRunRef.current;
    if (!workbench || !confirmed) {
      setErrorMsg('请先确认发送范围（能力过滤与最终预览尚未确认）');
      return;
    }
    setErrorMsg(null);
    // 忙时不再直接吃 ERR_AGENT_BUSY：把这次意图排进统一队列，轮到再请你回来确认。
    try {
      const broker = await agentRunStatus();
      if (Array.isArray(broker.active_runs) && broker.active_runs.length > 0) {
        const entry = enqueueAgentRun({
          kind: 'workbench',
          label: `临时工作台：${confirmed.request_text.slice(0, 30)}`,
          request_text: confirmed.request_text,
          expected_output: 'action_step_draft',
          plain: {
            purpose: workbench.purpose,
            anchor_id: confirmed.anchor.id,
            anchor_type: confirmed.anchor.type as 'knowledge_unit' | 'knowledge_collection',
            selected_ids: confirmed.knowledge_ids,
          },
        });
        if (!entry) {
          setErrorMsg('当前有一件在跑，而且这次没能排进队列（可能是本机存储已满）。');
          return;
        }
        scheduleQueuePump(0);
        setSessionNotice('当前有一件在跑：这次已排进统一队列；轮到你时会请你回来重新确认发送范围（确认单不会保存到本机）。');
        return;
      }
    } catch {
      setErrorMsg('读不到运行状态，先不启动（避免同时跑两件）。');
      return;
    }
    setBusy(true);
    try {
      // 启动前按已确认的最终范围重算比对（同参数必一致；来源撤销/知识库更新
      // → 承诺变化 → 要求刷新，模型调用为零）。
      const fresh = await getKnowledgeContextPackagePreview({
        purpose: workbench.purpose,
        anchor: { type: confirmed.anchor.type, id: confirmed.anchor.id },
        selected_ids: confirmed.knowledge_ids,
      });
      if (
        !fresh.context_package || !fresh.agent_projection
        || fresh.context_package.selection_commitment !== preview?.selection_commitment
        || fresh.generation !== preview?.generation
        || fresh.agent_projection.projection_commitment !== preview?.projection_commitment
      ) {
        setStale(true);
        setErrorMsg('预览已过期（来源撤销或知识库更新）——请重新确认发送范围，本次未调用模型');
        return;
      }
      // 评审 3：被阻断条目存在 → 不启动（模型调用为零）；UI 与实际发送一致。
      if ((fresh.context_package.blocked_items ?? []).length > 0) {
        setErrorMsg('所选材料里有不能用的条目（已失效或超出能送进模型的篇幅）——请取消勾选或刷新预览，这次没有调用模型');
        return;
      }
      const summary = await agentRunStart({
        purpose: workbench.purpose,
        anchor: { type: confirmed.anchor.type, id: confirmed.anchor.id },
        // 评审 6 轮卡：selected_ids 必须与确认单事实的最终知识集完全一致
        // （同项同序，锚点未必在首位——顺序不同会被判 MISMATCH 拦住正常启动）；
        // expected_delivered_ids 继续按 Broker 口径（锚点在前的 requested_ids）
        // 用于 CAS 校验。
        selected_ids: confirmed.knowledge_ids,
        expected_commitment: fresh.context_package.selection_commitment,
        expected_projection_commitment: fresh.agent_projection.projection_commitment,
        expected_generation: fresh.generation,
        expected_delivered_ids: fresh.agent_projection.requested_ids,
        // 评审 1/2：需求文本与所选能力随运行下发给模型（主进程逐项校验能力授权）。
        task_directive: {
          request_text: confirmed.request_text,
          capability_ids: confirmed.capability_ids,
          expected_output: 'action_step_draft',
        },
        // 评审 4/5 轮卡：主进程签发的确认单（绑定窗口/会话/锚点/最终投影承诺，
        // 单次消费；缺失/不符 → 拒绝且外发为零）。
        scenario_confirmation_id: confirmed.confirmation_id,
        // W4 补验 1：把运行绑定到本工作台会话实例——主进程登记 run_id → session_id，
        // 放弃时按该绑定核对归属（同窗口同需求的另一个会话不能误杀本运行）。
        workbench_session_id: session?.session_id ?? null,
      });
      setRun(summary);
      setPhase('running');
      // W4：会话推进到 running（票据不落盘，只记 run 摘要；中断后如实标示）。
      if (session && isSessionRecoverable(session)) {
        try {
          const resp = await updateWorkbenchSession({
            sessionId: session.session_id,
            baseRevision: session.revision,
            advancePhaseTo: 'running',
            detail: `受控运行已启动（run ${summary.run_id.slice(0, 8)}…）`,
          });
          if (resp.session) applySession(resp.session);
        } catch {
          setSessionNotice('会话进度记录失败（运行本身已启动）——完成后可继续保存行动。');
        }
      }
      pollRun(summary.run_id);
    } catch (e) {
      setErrorMsg(scenarioErrorText(e, '启动失败'));
    } finally {
      setBusy(false);
    }
  }

  function pollRun(runId: string) {
    if (pollRef.current !== null) window.clearInterval(pollRef.current);
    abandonRunGuardRef.current = false; // 新一轮运行开始：清除放弃守卫
    pollRef.current = window.setInterval(async () => {
      if (abandonRunGuardRef.current) {
        // W4 收口 2：会话已被放弃——停表，迟到候选/状态不再回页。
        if (pollRef.current !== null) window.clearInterval(pollRef.current);
        pollRef.current = null;
        return;
      }
      try {
        const status = await agentRunRunStatus(runId);
        if (abandonRunGuardRef.current) return;
        setRun(status);
        if (status.status === 'running') return;
        if (pollRef.current !== null) window.clearInterval(pollRef.current);
        pollRef.current = null;
        if (abandonRunGuardRef.current) return;
        if (status.status === 'completed') {
          const draft = (status.candidates ?? []).find(
            (c) => c.type === 'action_step_draft' && c.status === 'pending',
          );
          if (draft) {
            setDraftTitle(draft.title);
            setPhase('drafted');
          } else {
            setErrorMsg('运行完成但没有产出行动草稿候选——可直接在下方手动填写');
            setManualOpen(true);
          }
        } else {
          setErrorMsg(`运行未完成（${status.status}${status.error_code ? ` · ${status.error_code}` : ''}）——工作台已保留，可手动填写行动草稿`);
          setManualOpen(true);
        }
      } catch {
        // 单次轮询失败忽略，下个周期重试
      }
    }, 1000);
  }

  async function cancelRun() {
    if (!run) return;
    setBusy(true);
    try {
      await agentRunCancel(run.run_id);
    } finally {
      setBusy(false);
    }
  }

  async function confirmAction() {
    const title = draftTitle.trim();
    if (!title || saveStateRef.current === 'saving' || saveStateRef.current === 'saved') return;
    saveStateRef.current = 'saving';
    setBusy(true);
    try {
      // W4 收口 1：提交前先把「待挂回行动意图」落进会话（崩溃窗口恢复凭据），
      // 并改用会话绑定的确定性幂等键提交——中断恢复重放同键同 input 只找回原行动。
      let sessionForAttach = session;
      let forcedKey: string | undefined;
      if (session && isSessionRecoverable(session)) {
        forcedKey = workbenchActionIdempotencyKey(session.session_id);
        try {
          const upd = await updateWorkbenchSession({
            sessionId: session.session_id,
            baseRevision: session.revision,
            pendingAction: { title, due_date: draftDue.trim() || null },
            detail: '记录待挂回行动意图（崩溃窗口恢复凭据）',
          });
          if (upd.session) {
            sessionForAttach = upd.session;
            applySession(upd.session);
          }
        } catch (intentErr) {
          // W4 收口 1（二次退回）：意图落盘失败=恢复凭据缺失——先处理失败再提交行动，
          // 绝不「无凭据裸奔」（否则中断后将无法按原 ID 找回）。
          saveStateRef.current = 'idle';
          setErrorMsg(`会话进度记录失败（${sessionErrorText(intentErr)}）：已暂停提交行动。请重试；连续失败时可「放弃本次工作台」后重开。`);
          return;
        }
      }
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
          onState: (s, info) => {
            if (s === 'failed') setErrorMsg(info?.userMessage ?? '保存失败');
          },
        },
        { title, due_date: draftDue.trim() || null },
        draftRef.current,
        forcedKey,
      );
      draftRef.current = {
        draftId: res.draftId,
        submissionIdempotencyKey: res.idempotencyKey,
        submissionFingerprint: stableFp({ title, due_date: draftDue.trim() || null }),
      };
      if (res.kind === 'saved') {
        saveStateRef.current = 'saved';
        const actionId = res.createdObjectId ?? null;
        setSavedActionId(actionId);
        setPhase('saved');
        if (actionId && sessionForAttach) refreshArchiveOptions(actionId, sessionForAttach);
        // W4：行动已真实落盘（真实回执 id）→ 挂回会话（action_created）。
        if (sessionForAttach && isSessionRecoverable(sessionForAttach) && actionId) {
          try {
            let cur = sessionForAttach;
            if (cur.phase === 'draft') {
              // 手动填写路径没经过运行：先补记确认态再挂行动。
              const adv = await updateWorkbenchSession({
                sessionId: cur.session_id,
                baseRevision: cur.revision,
                advancePhaseTo: 'awaiting_confirmation',
                detail: '手动填写路径：行动创建前补记会话确认态',
              });
              if (adv.session) { cur = adv.session; applySession(adv.session); }
            }
            const terminalRun = run && ['completed', 'stopped', 'cancelled', 'failed'].includes(run.status)
              ? {
                  run_id: run.run_id,
                  status: run.status,
                  steps: (run.steps?.provider_requests ?? 0) + (run.steps?.tool_calls ?? 0),
                  ended_at: new Date().toISOString(),
                }
              : null;
            const att = await attachActionToSession({
              sessionId: cur.session_id,
              baseRevision: cur.revision,
              actionId,
              runStatus: terminalRun,
              detail: '已加入「此刻」。',
            });
            if (att.session) applySession(att.session);
          } catch (e) {
            setSessionNotice(`行动已保存，但挂回会话失败：${sessionErrorText(e)}——可在会话面板重试。`);
          }
        }
      } else {
        saveStateRef.current = 'failed';
      }
    } finally {
      setBusy(false);
    }
  }

  const shortCommitment = (c: string | undefined) => (c ? `${c.slice(0, 18)}…` : '—');

  /** 展示用标题解析（装配材料/锚点优先，回退短 ID）。 */
  const titleOf = (objectId: string): string => {
    if (workbench && workbench.anchor.id === objectId) return workbench.anchor.title;
    const mat = workbench ? workbench.materials.find((m) => m.object_id === objectId) : null;
    if (mat) return mat.title;
    const rec = recommendation ? recommendation.materials.find((m) => m.object_id === objectId) : null;
    return rec ? rec.title : objectId.slice(0, 8);
  };
  const reasonLabel = (code: string): string => {
    const map: Record<string, string> = {
      missing: '这份资料已移除，请重新选择',
      erased: '这份资料已移除，请重新选择',
      archived: '这份资料已归档，请先恢复或换一份',
      budget: '这条太长，本次未选入',
      too_large: '这条太长，本次未选入',
    };
    return map[code] ?? '这份资料本次不可用，请重新选择';
  };
  const deliveredItems = preview ? preview.delivered_items : [];
  const blockedItems = preview ? preview.blocked_items : [];
  /* 发送前说「实际送达」是假话：这时只是候选范围。确认之后才有「实际」可言，
     这一处口径同时被下面的材料清单与确认块引用，改文案必须改在一个地方。 */
  const sendCommitted = phase === 'confirmed' || phase === 'running' || phase === 'drafted' || phase === 'saved';
  const deliveryLabel = sendCommitted ? '实际送达材料' : '本次将发送的材料';

  const workbenchTitle = session?.title.trim() || (initialSessionId ? '正在打开这次工作…' : '这次想完成什么？');
  const workbenchError = errorMsg ? (
    <p data-testid="gp-workbench-error" role="alert" className="gp-v6-operation-error">{errorMsg}</p>
  ) : null;

  return (
    <div
      className="gp-workbench-page gp-workbench-v6"
      style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-md, 16px)' }}
      onFocusCapture={dismissArrivalSand}
      onInput={dismissArrivalSand}
    >
      <nav className="gp-workbench-contextbar" aria-label="工作台导航">
        {sourceStatus === 'missing' ? (
          <span className="gp-workbench-source-missing" role="status">原回复已不可用；当前计划和成果仍保留</span>
        ) : onReturnToChat ? (
          <button type="button" className="gp-text-btn" data-testid="gp-workbench-return-chat" aria-label="回到原讨论" onClick={onReturnToChat}>← 回到原讨论</button>
        ) : null}
        {session && <span>{session.source_message_id
          ? sourceStatus === 'checking' ? '正在核对原讨论…'
            : sourceStatus === 'unverified' ? '已记录原讨论位置 · 已保存为本机工作台'
              : '来自原讨论的计划 · 已保存为本机工作台'
          : '已保存为本机工作台'}</span>}
      </nav>
      <header className="gp-workbench-v6-heading">
        <h1
          data-sand-anchor="workbench"
          data-sand-kind="arrive"
          data-sand-active={arrivalSandActive ? 'true' : 'false'}
        >
          {workbenchTitle}
        </h1>
        <p>{session ? '把这次讨论落成一份可确认的行动。' : '写下来，再一步步确认。'}</p>
      </header>
      {phase === 'input' && <section className="gp-workbench-intake" style={cardStyle}>
        <textarea
          value={requestText}
          onChange={(e) => setRequestText(e.target.value)}
          rows={2}
          maxLength={500}
          placeholder="例如，写出小说第一章的初稿"
          className="gp-input"
          style={{ resize: 'vertical' }}
        />
        <button
          type="button"
          className="gp-btn-primary"
          style={primaryButtonStyle}
          disabled={busy || requestText.trim().length === 0}
          onClick={doRecommend}
        >
          找相关资料
        </button>
        {workbenchError}
      </section>}

      {sessionNotice && (
        <section style={{ ...cardStyle, borderColor: 'var(--color-warning, #b08968)' }} data-testid="gp-workbench-session-notice">
          <span style={{ fontSize: '13px' }}>{friendlySessionNotice(sessionNotice)}</span>
          <details className="gp-run-details"><summary>处理详情</summary><p>{sessionNotice}</p></details>
        </section>
      )}

      {session && (
        <section style={cardStyle} data-testid="gp-workbench-session" className="gp-workbench-v6-session">
          <div className="gp-workbench-v6-session-meta">
            <span style={chipStyle}>{friendlySessionPhase(session.phase)}</span>
            <span style={mutedStyle}>进度已保存在本机；30 天未处理会自动归档，已创建的行动和复盘会保留。</span>
          </div>
          {latestChangeSummary(session) && <details className="gp-run-details"><summary>运行详情</summary><p>{latestChangeSummary(session)}</p></details>}
          {!isSessionTerminal(session.phase) && (
            <button type="button" className="gp-btn-ghost" style={ghostButtonStyle} disabled={busy} onClick={abandonActiveSession}>
              放弃这次工作
            </button>
          )}
        </section>
      )}

      {phase === 'input' && sessionList.filter((s) => isSessionRecoverable(s) && s.session_id !== session?.session_id).length > 0 && (
        <section style={cardStyle} data-testid="gp-workbench-session-list">
          <h2 style={sectionTitleStyle}>最近的工作</h2>
          <p style={mutedStyle}>点一条回到当时的进度；不会自动重新发送。</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {sessionList
              .filter((s) => isSessionRecoverable(s) && s.session_id !== session?.session_id)
              .map((s) => (
                <button
                  key={s.session_id}
                  type="button"
                  className="gp-btn-secondary"
                  data-testid="gp-workbench-session-item"
                  onClick={() => void restoreSession(s)}
                >
                  {s.title} · {friendlySessionPhase(s.phase)} · 更新于 {new Date(s.updated_at).toLocaleString()}
                </button>
              ))}
          </div>
        </section>
      )}

      {requestText.trim().length > 0 && (
        <ExperienceRecall taskTitle={requestText} taskId={session?.session_id ? `wb:${session.session_id}` : undefined} />
      )}

      <ActionBackflowPanel savedActionId={savedActionId} />

      {recommendation && phase !== 'input' && (
        <section style={cardStyle}>
          <h2 style={sectionTitleStyle}>这次用哪些资料？</h2>
          <p style={{ margin: 0, lineHeight: 1.65 }}>{workbench?.request_text ?? requestText}</p>
          <p style={mutedStyle}>勾选即允许本次使用；下一步可以查看具体发送内容。</p>
          {recommendation.scan && (
            <details className="gp-run-details"><summary>推荐详情</summary><p style={mutedStyle}>
              找到 {recommendation.scan.total} 份可用资料，其中 {recommendation.scan.matched} 份与这件事相关。
            </p></details>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {recommendation.materials.map((m) => (
              <label key={m.object_id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: '13px' }}>
                <input
                  type="checkbox"
                  checked={selectedMaterials.includes(m.object_id)}
                  onChange={() => toggle(selectedMaterials, m.object_id, setSelectedMaterials)}
                />
                <span>
                  <strong>{m.title}</strong> <span style={chipStyle}>{m.object_type}</span>
                  {!isKnowledgeMaterial(m.object_type) && <span style={chipStyle}>仅在本页参考，不会发送</span>}
                  <br />
                  <span style={mutedStyle}>{m.reason}</span>
                </span>
              </label>
            ))}
            {recommendation.materials.length === 0 && (
              <span style={mutedStyle}>现有资料里没有与这句需求明显相关的材料——可以直接进入下一步，或在知识页补充资料。</span>
            )}
            {recommendation.materials.length === 0 && onNavigate && (
              <button type="button" className="gp-btn-secondary" style={{ alignSelf: 'flex-start' }} onClick={() => onNavigate('knowledge')}>
                去知识库补充资料 →
              </button>
            )}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {recommendation.capabilities.map((c) => (
              <label key={c.capability_id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: '13px' }}>
                <input
                  type="checkbox"
                  checked={selectedCapabilities.includes(c.capability_id)}
                  onChange={() => toggle(selectedCapabilities, c.capability_id, setSelectedCapabilities)}
                />
                <span>
                  <strong>{c.name}</strong> <span style={chipStyle}>{c.category || 'capability'}</span>
                  <br />
                  <span style={mutedStyle}>{c.reason}</span>
                </span>
              </label>
            ))}
          </div>
          <button type="button" className="gp-btn-primary" style={primaryButtonStyle} disabled={busy} onClick={doAssemble}>
            查看发送内容
          </button>
          {phase === 'recommended' && workbenchError}
        </section>
      )}

      {workbench && (phase === 'assembled' || phase === 'confirmed' || phase === 'running' || phase === 'drafted' || phase === 'saved') && (
        <section style={cardStyle} data-testid="gp-workbench-preview">
          <h2 style={sectionTitleStyle}>
            {phase === 'confirmed' ? '发送内容已确认' : '查看发送内容'}
          </h2>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: '14px', lineHeight: 1.65 }}>
            <span><strong>这次要做：</strong>{workbench.request_text}</span>
            <span><strong>主要资料：</strong>{workbench.anchor.title}</span>
            {phase === 'confirmed' && confirmedRunRef.current && (
              <span><strong>实际使用的主要资料：</strong>{titleOf(confirmedRunRef.current.anchor.id)}</span>
            )}
            <span><strong>{deliveryLabel}（{deliveredItems.length}）：</strong>
              {deliveredItems.map((s) => titleOf(s.object_id)).join('、') || '（无）'}
            </span>
            {referenceMaterials.length > 0 && (
              <span style={mutedStyle}>
                <strong>仅作参考 · 不送进模型：</strong>
                {referenceMaterials.map((id) => titleOf(id)).join('、')}
              </span>
            )}
            <span><strong>本次使用的工具：</strong>
              {workbench.capabilities.map((c) => c.name).join('、') || '（无）'}
            </span>
            <span><strong>接下来：</strong>生成一份可编辑草稿，确认后才会创建行动。</span>
            {preview && (
              <span style={mutedStyle}>
                主要资料{preview.anchor_in_projection ? '会用于本次生成' : '仅作为参考，不会发送'}；另有 {blockedItems.length} 份资料未选入。
              </span>
            )}
            {blockedItems.length > 0 && (
              <span style={{ color: 'var(--color-danger, #b3474b)', fontSize: '12.5px' }}>
                本次未发送：{blockedItems.map((b) => `${titleOf(b.object_id)}（${reasonLabel(b.reason_code)}）`).join('、')}。请重新选择后再继续。
              </span>
            )}
            {capabilityEffects && (
              <span style={mutedStyle}>
                <strong>工具处理：</strong>
                这份工具处理后有 {capabilityEffects.kept_ids.length} 份资料会用于本次生成
                {capabilityEffects.filtered_out.length > 0 && (
                  <>；另有 {capabilityEffects.filtered_out.length} 份不会发送（{capabilityEffects.filtered_out.map((f) => `${titleOf(f.object_id)}——${f.reason === 'unresolved_placeholder' ? '还有未填写的占位内容' : '正文为空或太短'}`).join('、')}）</>
                )}
              </span>
            )}
            {(preview || externalEvidence.length > 0) && <details className="gp-run-details">
              <summary>运行详情</summary>
              {preview && <p>范围校验 {shortCommitment(preview.selection_commitment)} · 内容校验 {shortCommitment(preview.projection_commitment)} · 资料版本 {preview.generation}</p>}
              {externalEvidence.map((ev) => (
                <p key={ev.capability_id} data-testid="gp-scenario-external-evidence">
                  工具 {ev.capability_id} · 版本 {ev.capability_version} · 制品摘要 <code>{ev.artifact_sha256.slice(0, 12)}…</code> ·
                  规则 {ev.rule_version} · 词表 {ev.token_count} 条 · 本次剔除 {ev.removed_token_count} 个词
                  {ev.removed_sample.length > 0 && <>（如 {ev.removed_sample.slice(0, 4).join('、')}）</>} ·
                  保留结果摘要 <code>{ev.kept_digest.slice(0, 12)}…</code>（只展示摘要，不复制资料正文）
                </p>
              ))}
            </details>}
          </div>
          {stale && <span style={{ color: 'var(--color-danger, #b3474b)', fontSize: '12.5px' }}>预览已过期——请重新确认发送范围后再启动。</span>}
          {phase === 'confirmed' && (
            <div style={{ border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-tag)', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6, fontSize: '13px' }}>
              <strong>发送前确认</strong>
              <span style={mutedStyle}>
                {modelRoute?.ok ? (
                  <>
                    发给模型：<strong>{modelRoute.provider} · {modelRoute.model || '已配置的模型'}</strong>——你的需求和 {deliveredItems.length} 份材料（上方「{deliveryLabel}」）。
                    <br />服务地址：{modelRoute.endpoint}。密钥只保存在本机，不会出现在页面里。
                  </>
                ) : (
                  <>
                    本次仅在本机生成，不会连接云端。
                  </>
                )}
              </span>
              <span style={mutedStyle}>
                主要资料正文{preview?.anchor_in_projection ? '将发送' : '不会发送'}；本次共 {preview?.selected_count ?? 0} 份资料。未勾选和不可用的资料不会发送。
              </span>
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer', lineHeight: 1.55 }}>
                <input type="checkbox" checked={cloudSendAuthorized} onChange={(e) => setCloudSendAuthorized(e.target.checked)} />
                我已看清上述模型与发送范围，授权本次云端发送
              </label>
            </div>
          )}
          <div style={{ display: 'flex', gap: 8 }}>
            {phase === 'assembled' && (
              <button type="button" className="gp-btn-ghost" style={ghostButtonStyle} disabled={busy} onClick={() => refreshPreview()}>
                刷新预览
              </button>
            )}
            {phase === 'assembled' && (
              <button
                type="button"
                className="gp-btn-primary"
                style={primaryButtonStyle}
                disabled={busy || stale || !preview || blockedItems.length > 0}
                onClick={confirmSendScope}
              >
                确认发送内容
              </button>
            )}
            {phase === 'confirmed' && (
              <button
                type="button"
                className="gp-btn-primary"
                style={primaryButtonStyle}
                disabled={busy || stale || !preview || blockedItems.length > 0 || !cloudSendAuthorized}
                title={cloudSendAuthorized ? undefined : '请先勾选「我已看清上述模型与发送范围」'}
                onClick={startRun}
              >
                授权并启动运行
              </button>
            )}
          </div>
          {(phase === 'assembled' || phase === 'confirmed') && workbenchError}
        </section>
      )}

      {phase === 'running' && (
        <section style={cardStyle}>
          <h2 style={sectionTitleStyle}>正在生成草稿…</h2>
          <p style={mutedStyle}>正在整理这次需求；完成后会在这里打开编辑。</p>
          <button type="button" className="gp-btn-ghost" style={ghostButtonStyle} disabled={busy} onClick={cancelRun}>
            取消生成
          </button>
          {workbenchError}
        </section>
      )}

      {(phase === 'drafted' || phase === 'saved' || manualOpen || (run && run.status !== 'running' && run.status !== 'completed')) && (
        <section style={cardStyle}>
          <h2 style={sectionTitleStyle}>编辑草稿</h2>
          {phase === 'drafted' && (
            <p style={mutedStyle}>
              草稿已经可以修改；点击“创建行动”后才会加入「此刻」。
              {run?.model_mode === 'deterministic_gateway_double' && ' 本次内容在本机生成，你也可以直接改写。'}
            </p>
          )}
          {manualOpen && phase !== 'drafted' && phase !== 'saved' && (
            <p style={mutedStyle}>这次没有生成可用草稿。你填写的内容会保留，可以直接写一条。</p>
          )}
          <label style={{ fontSize: '13px', display: 'flex', flexDirection: 'column', gap: 4 }}>
            行动标题
            <input
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              maxLength={200}
              className="gp-input"
            />
          </label>
          <label style={{ fontSize: '13px', display: 'flex', flexDirection: 'column', gap: 4 }}>
            截止日期（可选）
            <input
              type="date"
              value={draftDue}
              onChange={(e) => setDraftDue(e.target.value)}
              className="gp-input"
            />
          </label>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="gp-btn-primary"
              style={primaryButtonStyle}
              disabled={busy || draftTitle.trim().length === 0 || saveStateRef.current === 'saved' || phase === 'saved'}
              onClick={confirmAction}
            >
              创建行动
            </button>
          </div>
          <p style={mutedStyle}>保存成功也不会自动创建行动；重复点击不会创建重复事项。</p>
          {phase === 'drafted' && workbenchError}
        </section>
      )}

      {phase === 'saved' && (
        <section style={cardStyle} data-testid="gp-workbench-saved">
          <h2 style={sectionTitleStyle}>行动已创建</h2>
          <p style={mutedStyle}>已加入「此刻」。做完写一句收获，成长页会留下这次记录；下方「回看上一次」能查结果和你当时的判断。</p>
          {onNavigate && (
            <button type="button" className="gp-btn-primary" style={primaryButtonStyle} onClick={() => onNavigate('now')}>
              去「此刻」完成它 →
            </button>
          )}
          {/* W4 收口 3：归档面板——用户逐类勾选保留清单，引用与回执由主进程核定；
              归档成功退出实例，选定成果从「此刻 / 成长 / 知识」现有路径按 ID 找回。 */}
          {session && (
            <div
              style={{ borderTop: '1px solid var(--color-divider)', marginTop: 12, paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 8, fontSize: '13px' }}
              data-testid="gp-workbench-archive"
            >
              {session.phase === 'archived' ? (
                <span style={mutedStyle}>本会话已归档（保留清单已并入正式档案）。工作台收尾完成。</span>
              ) : (
                <>
                  <strong>关闭前确认：本次要保留哪些成果？（逐类勾选；取消保留只影响这次归档，正式对象去留沿用既有流程）</strong>
                  <span style={mutedStyle}>
                    保留清单：行动 1 条（{draftTitle.trim() || '见记录'}）
                    {archiveState.options.reflections.length > 0 && <>，关联复盘 {archiveState.options.reflections.length} 条（已选 {archiveState.checks.reflections.length}）</>}
                    {archiveState.options.knowledge.length > 0 && <>，引用知识 {archiveState.options.knowledge.length} 条（已选 {archiveState.checks.knowledge.length}）</>}
                    。归档后选定成果继续留在「此刻 / 成长 / 知识」现有路径中；本临时工作台会话收尾退出并停止找回提示。
                  </span>
                  {!archiveListStable && (
                    <span style={mutedStyle} data-testid="gp-archive-syncing">
                      保留清单正在与权威档案同步（待最近完成的记录落定），同步稳定后即可归档。
                    </span>
                  )}
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input type="checkbox" checked disabled />
                    <span>行动 1 条：{draftTitle.trim() || savedActionId || '见记录'}（本会话创建的行动固定保留）</span>
                  </label>
                  {archiveState.options.reflections.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <span style={mutedStyle}>关联复盘（勾选要保留的）：</span>
                      {archiveState.options.reflections.map((r) => (
                        <label key={r.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={archiveState.checks.reflections.includes(r.id)}
                            onChange={() => toggle(archiveState.checks.reflections, r.id, (v) => setArchiveState((s) => ({ ...s, checks: { ...s.checks, reflections: v } })))}
                          />
                          <span>{r.title}</span>
                        </label>
                      ))}
                    </div>
                  )}
                  {archiveState.options.knowledge.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }} data-testid="gp-archive-knowledge">
                      <span style={mutedStyle}>本次引用的知识（勾选要保留的）：</span>
                      {archiveState.options.knowledge.map((k) => (
                        <label key={k.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={archiveState.checks.knowledge.includes(k.id)}
                            onChange={() => toggle(archiveState.checks.knowledge, k.id, (v) => setArchiveState((s) => ({ ...s, checks: { ...s.checks, knowledge: v } })))}
                          />
                          <span>{k.title}</span>
                        </label>
                      ))}
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="gp-btn-primary"
                      style={primaryButtonStyle}
                      disabled={busy || !archiveListStable}
                      onClick={archiveActiveSession}
                      data-testid="gp-workbench-archive-btn"
                    >
                      保留并关闭
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
          {workbenchError}
        </section>
      )}
    </div>
  );
}
