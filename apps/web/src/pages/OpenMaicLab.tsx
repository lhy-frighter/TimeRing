/**
 * M5B · OpenMAIC 互动学习室（真实引擎 PoC）。
 *
 * - 真实纵切：用户显式选择材料 → 主进程重验 Context Package → 可信 SceneSession + 一次性票据
 *   → 独立 Worker 运行固定版本 OpenMAIC（确定性模型双）→ 至多两条 CandidateEnvelope
 *   → 用户裁决 → 退出生成 SceneReceipt，临时权限全部收敛；
 * - 票据/会话/Worker 句柄/vendor 路径都是主进程私有，本组件只经 Scene* 白名单命令触达；
 * - 本片不做候选晋升（真实行动闭环留 M5D）；失败不回退模拟候选，如实显示稳定错误码。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  sceneDescribe,
  scenePreview,
  sceneStart,
  sceneStatus,
  sceneDecide,
  sceneCancel,
  sceneExit,
  sceneDraftUpdate,
  sceneConfirmActionDraft,
  sceneHandoffPreview,
  getKnowledgeWorkbenchSnapshot,
} from '../lib/data-command';
import type {
  SceneDescribeView,
  ScenePreviewView,
  SceneRunView,
  SceneReceiptView,
  SceneCandidateView,
  SceneDraftView,
  SceneHandoffPreviewView,
  SceneHandoffRequestResult,
} from '../lib/data-command';

/**
 * 投影里被拦下的条目原因（内核 reason_code → 用户能懂的一句话）。
 * 展示层只翻译，不改判据：真正的拦截在内核里，这里是如实说明为什么没发出去。
 */
const BLOCKED_REASON_LABEL: Record<string, string> = {
  SCENE_PROJECTION_BUDGET_EXCEEDED: '超出这次发送上限',
  CONTEXT_DRAFT_LIMIT_EXCEEDED: '超出条目数量上限',
  ERR_KNOWLEDGE_UNIT_UNAVAILABLE: '这份内容已失效或被删除',
  ERR_KNOWLEDGE_NOT_KNOWLEDGE: '不是可以引用的资料',
  ERR_SOURCE_REVOKED: '来源已撤销授权',
  ERR_SCOPE_DENIED: '不在这次允许的范围内',
};

function blockedReasonLabel(code: string): string {
  return BLOCKED_REASON_LABEL[code] || '不符合这次发送条件';
}

/** M5D 跨场景交接票据（由世界舱页签发、父级提升传递到学习室）。 */export interface OpenMaicLabHandoffTicket {
  ticket_id: string;
  handoff_id: string;
  commitment: string;
  expires_at: string;
  preview: SceneHandoffRequestResult['preview'];
}

interface KBUnitView {
  id: string;
  title?: string;
  content?: string;
  status?: string;
}

const cardStyle: React.CSSProperties = {
  border: '1px solid var(--color-divider)',
  borderRadius: 12,
  padding: 'var(--spacing-lg)',
  background: 'var(--color-paper)',
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-sm)',
};

const tagStyle: React.CSSProperties = {
  display: 'inline-block',
  fontSize: 11,
  padding: '1px 8px',
  borderRadius: 999,
  border: '1px solid var(--color-accent)',
  color: 'var(--color-accent)',
  alignSelf: 'flex-start',
};

function shortSha(sha: string | undefined | null): string {
  return sha ? `${sha.slice(0, 12)}…` : '—';
}

function unitLabel(u: KBUnitView): string {
  const title = (u.title || '').trim();
  if (title) return title;
  const content = (u.content || '').trim();
  return content ? `${content.slice(0, 24)}…` : u.id.slice(0, 8);
}

export function OpenMaicLab({ handoffTicket, onHandoffDone }: { handoffTicket?: OpenMaicLabHandoffTicket | null; onHandoffDone?: () => void } = {}) {
  const [info, setInfo] = useState<SceneDescribeView | null>(null);
  const [units, setUnits] = useState<KBUnitView[]>([]);
  const [anchorId, setAnchorId] = useState<string>('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [preview, setPreview] = useState<ScenePreviewView | null>(null);
  const [run, setRun] = useState<SceneRunView | null>(null);
  const [receipt, setReceipt] = useState<SceneReceiptView | null>(null);
  const [error, setError] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const runRef = useRef<SceneRunView | null>(null);
  // 预览请求签名：只接受"最新一次输入组合"的响应，丢弃乱序返回的陈旧预览
  const previewRequestRef = useRef('');
  // M5D closeout（P0-3）：交接预览请求签名（防止换票后的乱序响应覆盖）
  const [handoffPreviewData, setHandoffPreviewData] = useState<SceneHandoffPreviewView | null>(null);
  const [handoffPreviewError, setHandoffPreviewError] = useState('');
  const handoffPreviewSeqRef = useRef(0);
  // M5D closeout（P0-1）：每份草稿冻结一次提交幂等键 + CAS 代次（双击/丢响应重试复用同一信封）
  const confirmEnvelopeRef = useRef<Map<string, { idempotencyKey: string; baseGeneration: number }>>(new Map());
  runRef.current = run;

  // 引擎自述 + 知识清单（只读快照；不展示正文，仅标题级选择）
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const d = await sceneDescribe();
        if (alive) setInfo(d);
      } catch (e) {
        if (alive) setError(`引擎自述失败：${e instanceof Error ? e.message : String(e)}`);
      }
      try {
        const snap = await getKnowledgeWorkbenchSnapshot();
        const list: KBUnitView[] = (snap.units ?? []).map((u: Record<string, unknown>) => ({
          id: String(u.id ?? ''),
          title: typeof u.title === 'string' ? u.title : '',
          content: typeof u.content === 'string' ? u.content : '',
          status: typeof u.status === 'string' ? u.status : '',
        }));
        if (alive) setUnits(list.filter((u) => u.id));
      } catch { /* 无知识对象时保持空列表 */ }
    })();
    return () => { alive = false; };
  }, []);

  // 材料变化 → 主进程场景预览（Context Package 身份 + 投影预算，二者都是启动凭据做 CAS 比对；
  // 第二次短收口 P0-2：投影预算在点击"开始"之前即可见）
  useEffect(() => {
    let alive = true;
    if (!anchorId) { previewRequestRef.current = ''; setPreview(null); return () => { alive = false; }; }
    const signature = `${anchorId}|${selectedIds.join(',')}`;
    previewRequestRef.current = signature;
    (async () => {
      try {
        const p = await scenePreview({
          scene_id: 'learning-room',
          anchor_unit_id: anchorId,
          selected_ids: selectedIds,
        });
        // 乱序响应守卫：仅当本次请求仍是最新输入组合时才采纳（否则丢弃，防止陈旧预览覆盖新选择）
        if (alive && previewRequestRef.current === signature) setPreview(p);
      } catch (e) {
        if (alive && previewRequestRef.current === signature) { setPreview(null); setError(`预览失败：${e instanceof Error ? e.message : String(e)}`); }
      }
    })();
    return () => { alive = false; };
  }, [anchorId, selectedIds]);

  // M5D closeout（P0-3）：拿到票据后立刻读取"实际将发送给 Worker"的权威预览（含 summary_or_excerpt）。
  // 该预览由主进程从冻结的交接包返回，是启动前的最后确认材料；commitment 也以它为准。
  useEffect(() => {
    if (!handoffTicket?.ticket_id) { handoffPreviewSeqRef.current += 1; setHandoffPreviewData(null); setHandoffPreviewError(''); return () => { handoffPreviewSeqRef.current += 1; }; }
    const seq = ++handoffPreviewSeqRef.current;
    setHandoffPreviewData(null);
    setHandoffPreviewError('');
    (async () => {
      try {
        const p = await sceneHandoffPreview({ scene_id: 'learning-room', handoff_ticket_id: handoffTicket.ticket_id });
        if (handoffPreviewSeqRef.current === seq) setHandoffPreviewData(p);
      } catch (e) {
        if (handoffPreviewSeqRef.current === seq) setHandoffPreviewError(`交接预览失败：${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    return () => { handoffPreviewSeqRef.current += 1; };
  }, [handoffTicket?.ticket_id]);

  // 运行态 500ms 轮询主进程权威状态（候选/证据/错误码）
  useEffect(() => {
    if (!run) return;
    const timer = setInterval(async () => {
      const current = runRef.current;
      if (!current) return;
      try {
        const next = await sceneStatus({ run_id: current.run_id });
        setRun(next);
      } catch { /* 瞬时不可用保持现状 */ }
    }, 500);
    return () => clearInterval(timer);
  }, [run?.run_id]);

  const toggleMaterial = useCallback((id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }, []);

  const startRun = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      // M5D 交接模式：一次性票据即凭据，主进程核验 commitment 后只把该信号交给 Worker。
      // closeout（P0-3）：启动前必须已读到权威交接预览，commitment 以预览返回的为准。
      if (handoffTicket) {
        if (!handoffPreviewData) { setError('交接预览尚未就绪，请稍候再试'); return; }
        const r = await sceneStart({
          scene_id: 'learning-room',
          handoff_ticket_id: handoffTicket.ticket_id,
          expected_commitment: handoffPreviewData.commitment,
        });
        setRun(r);
        return;
      }
      if (!anchorId) return;
      if (!preview?.context_package) { setError('预览尚未就绪，请稍候再试'); return; }
      const r = await sceneStart({
        scene_id: 'learning-room',
        anchor_unit_id: anchorId,
        selected_ids: selectedIds,
        // 预览凭据（closeout P0-1）：提交用户刚确认过的预览身份，主进程重算后 CAS 比对。
        expected_commitment: preview.context_package.selection_commitment,
        expected_generation: preview.context_package.generation,
        // 投影 CAS（第二次短收口 P0-2）：预览确认的送达集合必须与执行投影完全一致。
        expected_projection: { delivered_ids: preview.projection.delivered_ids },
      });
      setRun(r);
    } catch (e) {
      setError(`启动失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }, [preview, anchorId, selectedIds, busy, handoffTicket, handoffPreviewData]);

  const cancelRun = useCallback(async () => {
    const current = runRef.current;
    if (!current) return;
    try { setRun(await sceneCancel({ run_id: current.run_id })); }
    catch (e) { setError(`取消失败：${e instanceof Error ? e.message : String(e)}`); }
  }, []);

  const decide = useCallback(async (candidate: SceneCandidateView, decision: 'accept' | 'reject') => {
    const current = runRef.current;
    if (!current) return;
    try { setRun(await sceneDecide({ run_id: current.run_id, candidate_id: candidate.candidate_id, decision })); }
    catch (e) { setError(`裁决失败：${e instanceof Error ? e.message : String(e)}`); }
  }, []);

  const exitScene = useCallback(async () => {
    const current = runRef.current;
    if (!current) return;
    try {
      const r = await sceneExit({ run_id: current.run_id });
      setReceipt(r.receipt ?? null);
      setRun(null);
    } catch (e) {
      setError(`退出失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  // ── M5D：场景内行动草稿（确认三的前半；仅交接运行会出现） ──
  const [draft, setDraft] = useState<SceneDraftView | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftDescription, setDraftDescription] = useState('');
  const [draftDue, setDraftDue] = useState('');
  const [draftKind, setDraftKind] = useState('task');
  const [confirmState, setConfirmState] = useState<'idle' | 'confirming' | 'done' | 'error'>('idle');
  const [confirmMessage, setConfirmMessage] = useState('');

  // 交接运行采纳 action_step 后，主进程会生成场景内临时草稿；出现即初始化编辑器。
  const sceneDraft = run?.scene_draft ?? null;
  useEffect(() => {
    if (!sceneDraft) return;
    setDraft(sceneDraft);
    setDraftTitle(sceneDraft.action.title);
    setDraftDescription(sceneDraft.action.description);
    setDraftDue(sceneDraft.action.due_date ?? '');
    setDraftKind(sceneDraft.action.action_kind);
  }, [sceneDraft?.draft_id]);

  const patchDraft = useCallback(
    async (patch: { title?: string; description?: string; due_date?: string | null; action_kind?: string }) => {
      if (!draft) return;
      try {
        const r = await sceneDraftUpdate({ scene_draft_id: draft.draft_id, action: patch });
        setDraft(r.scene_draft);
      } catch (e) {
        setError(`草稿保存失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [draft],
  );

  const confirmDraft = useCallback(async () => {
    if (!draft || confirmState === 'confirming' || confirmState === 'done') return;
    setConfirmState('confirming');
    setConfirmMessage('');
    try {
      // M5D closeout（P0-1）：每份草稿冻结一次提交信封（幂等键 + CAS 代次）。
      // 双击/丢响应重试复用同一键：同键同内容回放首次成功语义；同键异内容由主进程判 ERR_IDEMPOTENCY_CONFLICT。
      let envelope = confirmEnvelopeRef.current.get(draft.draft_id);
      if (!envelope) {
        envelope = { idempotencyKey: `scene-confirm-${draft.draft_id}`, baseGeneration: draft.generation };
        confirmEnvelopeRef.current.set(draft.draft_id, envelope);
      }
      const r = await sceneConfirmActionDraft(
        {
          scene_draft_id: draft.draft_id,
          title: draftTitle,
          description: draftDescription,
          due_date: draftDue || null,
          action_kind: draftKind,
        },
        { baseGeneration: envelope.baseGeneration, idempotencyKey: envelope.idempotencyKey },
      );
      setConfirmState('done');
      setConfirmMessage(
        `行动已创建（${r.action_id ? r.action_id.slice(0, 8) + '…' : '未知 ID'}）· 来源引用${r.reused_citation ? '复用既有 citation' : '已保存'}。请到「行动」页开始并完成它，再写复盘。`,
      );
      onHandoffDone?.();
    } catch (e) {
      setConfirmState('error');
      setConfirmMessage(`创建失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [draft, draftTitle, draftDescription, draftDue, draftKind, confirmState, onHandoffDone]);

  const running = run?.status === 'running';
  const candidates = run?.candidates ?? [];

  return (
    <section id="gp-openmaic-lab" data-m5b="lab" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-lg)' }}>
      {/* 引擎与边界 */}
      <section data-m5b="engine-info" style={cardStyle}>
        <span style={tagStyle}>M5B 真实引擎 · OpenMAIC（固定版本）</span>
        <h2 style={{ margin: 0 }}>互动学习室</h2>
        {info ? (
          <div style={{ fontSize: 13, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span data-m5b="engine-version">引擎：OpenMAIC {info.engine.version} · commit {shortSha(info.engine.commit_sha)} · 适配层 {info.engine.adapter_version}</span>
            <span data-m5b="engine-artifacts">引擎产物：每次启动前逐文件 SHA-256 验真，漂移即拒绝启动。</span>
            <span data-m5b="network-state">网络：关闭（Worker 不联网）</span>
            <span data-m5b="model-state">模型：{info.capability.model}</span>
            <span data-m5b="sandbox-note">
              沙箱：文件读限于引擎目录与临时目录；子进程/Worker 线程被 Node permission model 拒绝；{info.sandbox.network}
            </span>
            <span data-m5b="memory-note">本次不会写入长期记忆；会话结束临时权限全部收敛。</span>
            {!info.engine.vendor_configured && (
              <span data-m5b="vendor-missing" style={{ color: 'var(--color-text-muted)' }}>
                引擎未安装：本机未配置 OpenMAIC 固定版本目录，启动会被拒绝（不会回退到模拟候选）。
              </span>
            )}
          </div>
        ) : (
          <span style={{ color: 'var(--color-text-muted)', fontSize: 13 }}>正在读取引擎自述…</span>
        )}
      </section>

      {error && <div data-m5b="error" role="alert" style={{ border: '1px solid var(--color-divider)', borderRadius: 12, padding: 'var(--spacing-md)' }}>⚠ {error}</div>}

      {/* M5D 交接面板：一次性票据带来的唯一信号（学习室只看得到这一条）。
          closeout（P0-3）：这里渲染的是主进程返回的"权威交接预览"（含实际将发送的摘要），
          而不是签票时的简化 preview；摘要未显示前不允许启动。 */}
      {handoffTicket && !run && !receipt && (
        <section data-m5b="handoff" data-m5b-handoff-preview-ready={handoffPreviewData ? 'true' : 'false'} style={cardStyle}>
          <span style={tagStyle}>M5D 跨场景交接 · 一次性票据（10 分钟内有效）</span>
          <h3 style={{ margin: 0 }}>本次将提供给学习室的内容</h3>
          {handoffPreviewError && <div data-m5b="handoff-preview-error" role="alert" style={{ fontSize: 13, color: 'var(--color-text-muted)' }}>⚠ {handoffPreviewError}</div>}
          {!handoffPreviewData && !handoffPreviewError && <span data-m5b="handoff-preview-loading" style={{ fontSize: 13, color: 'var(--color-text-muted)' }}>正在读取交接预览…</span>}
          {handoffPreviewData && (
            <div style={{ fontSize: 13, display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span data-m5b="handoff-title">标题：{handoffPreviewData.signal.title}</span>
              <span data-m5b="handoff-summary" title={handoffPreviewData.signal.summary_or_excerpt}>
                摘要（将发送给 Worker 的内容）：{handoffPreviewData.signal.summary_or_excerpt}
              </span>
              <span data-m5b="handoff-provider">来源：{handoffPreviewData.signal.provider} · 类型 {handoffPreviewData.signal.source_kind} / {handoffPreviewData.signal.statement_kind}</span>
              <span data-m5b="handoff-url">
                原文链接：
                <a href={handoffPreviewData.signal.original_source_url} target="_blank" rel="noreferrer">
                  {handoffPreviewData.signal.original_source_url}
                </a>
              </span>
              <span data-m5b="handoff-freshness">
                发布时间：{handoffPreviewData.signal.published_at ?? '无'} · 采集时间：{handoffPreviewData.signal.observed_at} · 新鲜度：{handoffPreviewData.signal.freshness_state}（依据 {handoffPreviewData.signal.freshness_basis}）
              </span>
              <span data-m5b="handoff-commitment" title={handoffPreviewData.commitment}>
                交接承诺：{handoffPreviewData.commitment.slice(0, 19)}…
              </span>
              <span style={{ color: 'var(--color-text-muted)' }}>尚未运行。学习室只收到这一条信号；个人模型、其他行动与复盘、知识库均不可见。</span>
            </div>
          )}
          <button
            type="button"
            data-m5b="handoff-start"
            onClick={startRun}
            disabled={busy || !handoffPreviewData}
            style={{ alignSelf: 'flex-start', padding: '8px 20px', borderRadius: 8, border: '1px solid var(--color-accent)', background: 'transparent', color: 'var(--color-accent)', cursor: busy || !handoffPreviewData ? 'wait' : 'pointer' }}
          >
            开始学习拆解
          </button>
        </section>
      )}

      {/* 材料选择 + Context Package 预览（M5D 交接模式下不适用：材料由一次性票据决定） */}
      {!handoffTicket && !run && !receipt && (
        <section data-m5b="material-select" style={cardStyle}>
          <h3 style={{ margin: 0 }}>选择本次学习材料</h3>
          <p style={{ margin: 0, fontSize: 12, color: 'var(--color-text-muted)' }}>
            只读你显式选择的确认知识与实践证据（≤12 项）；未选择任何材料时仅提供锚点。
          </p>
          {units.length === 0 ? (
            <span style={{ fontSize: 13, color: 'var(--color-text-muted)' }}>当前没有已确认知识。请先在知识工作台确认知识后再进入本场景。</span>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>锚点（必选其一）：</span>
              {units.map((u) => (
                <label key={u.id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
                  <input
                    type="radio"
                    name="m5b-anchor"
                    data-m5b="anchor"
                    data-m5b-anchor={u.id}
                    checked={anchorId === u.id}
                    onChange={() => { setAnchorId(u.id); setSelectedIds((prev) => prev.filter((x) => x !== u.id)); }}
                  />
                  <span>{unitLabel(u)}</span>
                </label>
              ))}
              <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>附加材料（可多选）：</span>
              {units.filter((u) => u.id !== anchorId).map((u) => (
                <label key={u.id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
                  <input
                    type="checkbox"
                    data-m5b="material"
                    data-m5b-material={u.id}
                    checked={selectedIds.includes(u.id)}
                    onChange={() => toggleMaterial(u.id)}
                  />
                  <span>{unitLabel(u)}</span>
                </label>
              ))}
            </div>
          )}
        </section>
      )}

      {!handoffTicket && !run && !receipt && preview?.context_package && (
        <section data-m5b="preview" data-m5b-preview-commitment={preview.context_package.selection_commitment} style={cardStyle}>
          <h3 style={{ margin: 0 }}>本次将提交的资料包（由程序编译）</h3>
          <div style={{ fontSize: 13, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>生成代：{preview.context_package.generation} · 显式选择 {preview.context_package.selected_count} 项</span>
            <span title={preview.context_package.selection_commitment}>选定承诺：{preview.context_package.selection_commitment.slice(0, 19)}…</span>
            <span>目的：知识回顾 knowledge_review · 只读 · 不写入长期记忆</span>
          </div>
          {/* 第二次短收口 P0-2：投影预算在启动前可见（完整送达项/阻断项/字节数） */}
          {preview.projection && (
            <div data-m5b="projection-budget" style={{ fontSize: 12, color: 'var(--color-text-muted)', display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span>
                将发送：送达 {preview.projection.delivered_count} 项 · 拦下 {preview.projection.blocked_items.length} 项 ·
                合计 {(preview.projection.total_bytes / 1024).toFixed(1)} KB / 上限 {(preview.projection.max_bytes / 1024).toFixed(0)} KB
                {preview.projection.blocked_items.length > 0 ? '（拦下的条目不会送给引擎，也不会被记为来源）' : ''}
              </span>
              {preview.projection.blocked_items.length > 0 && (
                <ul data-m5b="projection-blocked" style={{ margin: 0, paddingLeft: 18 }}>
                  {preview.projection.blocked_items.map((item) => (
                    <li key={item.object_id} data-m5b="projection-blocked-item" data-m5b-blocked-id={item.object_id}>
                      {item.object_id.slice(0, 8)}… · {blockedReasonLabel(item.reason_code)}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <button
            type="button"
            data-m5b="start-run"
            onClick={startRun}
            disabled={busy || !anchorId}
            style={{ alignSelf: 'flex-start', padding: '8px 20px', borderRadius: 8, border: '1px solid var(--color-accent)', background: 'transparent', color: 'var(--color-accent)', cursor: busy ? 'wait' : 'pointer' }}
          >
            开始学习拆解
          </button>
        </section>
      )}

      {/* 运行态：状态 / 取消 / 候选托盘 */}
      {run && (
        <section data-m5b="run" data-m5b-run-id={run.run_id} data-m5b-run-status={run.status} style={cardStyle}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 'var(--spacing-md)', flexWrap: 'wrap' }}>
            <span data-m5b="run-status">状态：{run.status === 'running' ? 'OpenMAIC 运行中…' : run.status === 'completed' ? '已完成' : run.status === 'cancelled' ? '已取消' : `失败（${run.error_code ?? '未知'}）`}</span>
            {running && (
              <button type="button" data-m5b="cancel-run" onClick={cancelRun} style={{ padding: '6px 14px', borderRadius: 8, border: '1px solid var(--color-divider)', background: 'transparent', cursor: 'pointer' }}>
                取消
              </button>
            )}
            <button type="button" data-m5b="exit-scene" onClick={exitScene} style={{ padding: '6px 14px', borderRadius: 8, border: '1px solid var(--color-divider)', background: 'transparent', cursor: 'pointer' }}>
              退出场景
            </button>
          </div>
          {run.context_package && (
            <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }} title={run.context_package.selection_commitment}>
              执行承诺：{run.context_package.selection_commitment.slice(0, 19)}… · 生成代 {run.context_package.generation}
            </span>
          )}
          {run.projection && (
            <span data-m5b="projection-note" style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>
              已送达 {run.projection.delivered_count} 项
              {run.projection.blocked_items.length > 0 ? ` · 超限阻断 ${run.projection.blocked_items.length} 项（未送引擎、不计入来源）` : ''}
            </span>
          )}
          <div data-m5b="candidates" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
            {candidates.length === 0 && run.status === 'completed' && (
              <span style={{ fontSize: 13, color: 'var(--color-text-muted)' }}>本次运行没有产出候选。</span>
            )}
            {candidates.map((c) => (
              <div key={c.candidate_id} data-m5b="candidate" data-m5b-candidate={c.candidate_id} data-m5b-candidate-type={c.candidate_type} style={{ border: '1px solid var(--color-divider)', borderRadius: 8, padding: 'var(--spacing-md)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span style={tagStyle}>真实引擎 · 待裁决</span>
                  <span data-m5b="candidate-type" style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>{c.candidate_type === 'learning_outline' ? '学习拆解大纲' : '行动步骤建议'}</span>
                  {run.decisions.accepted.includes(c.candidate_id) && <span data-m5b="decision" style={{ fontSize: 12, color: 'var(--color-accent)' }}>已接受</span>}
                  {run.decisions.rejected.includes(c.candidate_id) && <span data-m5b="decision" style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>已拒绝（未产生任何内核写入）</span>}
                </div>
                <strong data-m5b="candidate-title">{c.title}</strong>
                <span style={{ fontSize: 13 }}>{c.summary}</span>
                {c.outline && (
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
                    {c.outline.key_points.slice(0, 6).map((k, i) => <li key={i}>{k}</li>)}
                  </ul>
                )}
                <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>来源 {c.source_refs.length} 项 · 事实 {c.evidence.facts.length} 条 / 推断 {c.evidence.inferences.length} 条 · 生成代 {c.generation}</span>
                <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
                  <button type="button" data-m5b="accept" onClick={() => decide(c, 'accept')} style={{ padding: '4px 14px', borderRadius: 8, border: '1px solid var(--color-accent)', background: 'transparent', color: 'var(--color-accent)', cursor: 'pointer' }}>接受</button>
                  <button type="button" data-m5b="reject" onClick={() => decide(c, 'reject')} style={{ padding: '4px 14px', borderRadius: 8, border: '1px solid var(--color-divider)', background: 'transparent', cursor: 'pointer' }}>拒绝</button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* M5D：场景内临时行动草稿（确认三）——编辑后原子晋升为真实 Action + citation document */}
      {run?.scene_draft && (
        <section data-m5b="draft" data-m5b-draft-id={run.scene_draft.draft_id} style={cardStyle}>
          <span style={tagStyle}>行动草稿 · 尚未保存为行动</span>
          <h3 style={{ margin: 0 }}>编辑行动草稿</h3>
          <p style={{ margin: 0, fontSize: 12, color: 'var(--color-text-muted)' }}>
            现在只是场景内的临时草稿；点击「保存来源引用并创建行动」才会写入真实行动，并带上本信号的出处引用。退出或冷重启前未确认的草稿会消失。
          </p>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
            标题
            <input
              data-m5b="draft-title"
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onBlur={() => draft && void patchDraft({ title: draftTitle })}
              style={{ padding: '6px 10px', borderRadius: 8, border: '1px solid var(--color-divider)' }}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
            说明
            <textarea
              data-m5b="draft-description"
              value={draftDescription}
              onChange={(e) => setDraftDescription(e.target.value)}
              onBlur={() => draft && void patchDraft({ description: draftDescription })}
              rows={3}
              style={{ padding: '6px 10px', borderRadius: 8, border: '1px solid var(--color-divider)' }}
            />
          </label>
          <div style={{ display: 'flex', gap: 'var(--spacing-md)', flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
              到期日
              <input
                type="date"
                data-m5b="draft-due"
                value={draftDue}
                onChange={(e) => setDraftDue(e.target.value)}
                onBlur={() => draft && void patchDraft({ due_date: draftDue || null })}
                style={{ padding: '6px 10px', borderRadius: 8, border: '1px solid var(--color-divider)' }}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
              行动类型
              <select
                data-m5b="draft-kind"
                value={draftKind}
                onChange={(e) => { setDraftKind(e.target.value); void patchDraft({ action_kind: e.target.value }); }}
                style={{ padding: '6px 10px', borderRadius: 8, border: '1px solid var(--color-divider)' }}
              >
                <option value="task">任务</option>
                <option value="exploration">探索</option>
                <option value="experiment">实验</option>
                <option value="conversation">交流</option>
                <option value="experience">体验</option>
              </select>
            </label>
          </div>
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)', alignItems: 'center', flexWrap: 'wrap' }}>
            <button
              type="button"
              data-m5b="confirm-draft"
              onClick={confirmDraft}
              disabled={confirmState === 'confirming' || confirmState === 'done'}
              style={{ padding: '8px 20px', borderRadius: 8, border: '1px solid var(--color-accent)', background: 'transparent', color: 'var(--color-accent)', cursor: confirmState === 'confirming' ? 'wait' : 'pointer' }}
            >
              保存来源引用并创建行动
            </button>
            {confirmMessage && <span data-m5b="confirm-result" style={{ fontSize: 13 }}>{confirmMessage}</span>}
          </div>
        </section>
      )}

      {/* SceneReceipt：退出后唯一遗留视图，无正文/路径/密钥 */}
      {receipt && (
        <section data-m5b="receipt" data-m5b-receipt-status={receipt.status} style={cardStyle}>
          <span style={tagStyle}>SceneReceipt · 临时权限已收敛</span>
          <h3 style={{ margin: 0 }}>这次运行的记录</h3>
          <div style={{ fontSize: 13, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span data-m5b="receipt-status">结果：{receipt.status === 'completed' ? '已完成' : receipt.status === 'cancelled' ? '已取消' : receipt.status === 'failed' ? '失败' : '已过期'}{receipt.error_code ? ` · ${receipt.error_code}` : ''}</span>
            <span data-m5b="receipt-counters">候选：产出 {receipt.candidates_emitted} / 接受 {receipt.candidates_accepted} / 拒绝 {receipt.candidates_rejected} · 票据：签发 {receipt.tickets_issued} / 消费 {receipt.tickets_consumed} / 撤销 {receipt.tickets_revoked}</span>
            {receipt.worker_evidence && (
              <span data-m5b="worker-evidence">
                Worker：PID {receipt.worker_evidence.pid} · OpenMAIC {shortSha(receipt.worker_evidence.commit_sha)} · {receipt.worker_evidence.adapter_version} · 组件 {receipt.worker_evidence.components.join('、')}
              </span>
            )}
            {receipt.handoff_evidence && (
              <span data-m5b="receipt-handoff" title={receipt.handoff_evidence.commitment}>
                交接：handoff {receipt.handoff_evidence.handoff_id.slice(0, 8)}… · 来自场景 {receipt.handoff_evidence.source_scene_id} · 会话 {receipt.handoff_evidence.source_scene_session_id.slice(0, 8)}… · 运行 {receipt.handoff_evidence.source_run_id.slice(0, 8)}… · 候选 {receipt.handoff_evidence.source_candidate_id.slice(0, 8)}…
              </span>
            )}
            <span>合同预检审计 {receipt.audit_ids.length} 条 · temporary_permissions_revoked=true</span>
            <span style={{ color: 'var(--color-text-muted)' }}>本页不展示任何知识正文、内部路径、密钥或原始错误。</span>
          </div>
        </section>
      )}
    </section>
  );
}
