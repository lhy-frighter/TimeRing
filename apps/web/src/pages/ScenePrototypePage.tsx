/**
 * M4E · 可点击静态场景原型（用户裁决 m00666）。
 *
 * - 两个固定模拟场景：学习 / 世界探索；全部事件由 FakeAgentHarness 固定脚本生成；
 * - 不联网、不装外部项目、不调用真实模型、不注册真实工具、不加载 Skill；
 * - 模拟候选明确标注「模拟」；接受候选走既有 Propose→Confirm 确认门，拒绝候选零内核写入；
 * - 会话/事件/候选仅存于页面内存：冷重启不恢复、不误认真实任务；
 * - vite dev 不转换 .cjs，本页通过 App.tsx lazy 加载（生产构建经 dist 验证）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { M4E_SCENES } from '../services/m4e/scenes';
import type { M4eScene } from '../services/m4e/scenes';
import { createSceneRuntime, startSceneRun } from '../services/m4e/scene-runner';
import type { M4eSceneRuntime } from '../services/m4e/scene-runner';
import { OpenMaicLab } from './OpenMaicLab';
import WorldCabin from './WorldCabin';
import {
  createAction,
  completeAction,
  addReflectionToCompletedAction,
  proposeWeeklyDirection,
  confirmWeeklyProposal,
} from '../lib/data-command';
import type { SceneHandoffRequestResult } from '../lib/data-command';

type DecisionState = 'accepting' | 'rejecting' | 'accepted' | 'rejected';

interface AcceptResult {
  ok: boolean;
  detail: string;
}

interface ActiveRun {
  scene: M4eScene;
  runtime: M4eSceneRuntime;
  runId: string | null;
  events: M4eHarnessEvent[];
  status: string;
  receipt: M4eSessionReceipt | null;
  decisions: Record<number, DecisionState>;
  acceptResults: Record<number, AcceptResult>;
}

const STATUS_LABEL: Record<string, string> = {
  idle: '未启动',
  running: '运行中',
  finished: '已完成',
  cancelled: '已取消',
  stopped_after_step: '本步骤后停止',
  failed: '失败',
  expired: '已到期',
};

const PURPOSE_LABEL: Record<string, string> = {
  deliberation: '思辨 deliberation',
  practice_planning: '实践规划 practice_planning',
  knowledge_review: '知识回顾 knowledge_review',
};

function shortId(id: string | null | undefined): string {
  return id ? `${String(id).slice(0, 8)}…` : '—';
}

function statusLabel(status: string | undefined): string {
  return STATUS_LABEL[status ?? 'idle'] ?? (status || '未知');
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

export function ScenePrototypePage() {
  const [active, setActive] = useState<ActiveRun | null>(null);
  const activeRef = useRef<ActiveRun | null>(null);
  activeRef.current = active;
  // M5D：世界舱 → 学习室的一次性交接票据（父级提升，WorldCabin 签发、OpenMaicLab 消费）
  const [handoffTicket, setHandoffTicket] = useState<SceneHandoffRequestResult | null>(null);

  const runId = active?.runId ?? null;

  // 250ms 轮询：事件/状态/回执全部来自页面内存中的 Fake/Gateway 审计，不触 IPC、不写内核
  useEffect(() => {
    if (!runId) return;
    const timer = setInterval(() => {
      const a = activeRef.current;
      if (!a || !a.runtime.handle || !a.runId) return;
      const events = a.runtime.harness.getEvents(a.runId);
      let status = a.status;
      let receipt = a.receipt;
      try {
        const st = a.runtime.handle.getStatus();
        if (st?.status) status = st.status;
        receipt = a.runtime.handle.getReceipt();
      } catch { /* 会话尚未产出审计时保持现状 */ }
      setActive((prev) => (prev ? { ...prev, events, status, receipt } : prev));
    }, 250);
    return () => clearInterval(timer);
  }, [runId]);

  const enterScene = useCallback((scene: M4eScene) => {
    const runtime = createSceneRuntime(scene.id, scene.script);
    setActive({ scene, runtime, runId: null, events: [], status: 'idle', receipt: null, decisions: {}, acceptResults: {} });
  }, []);

  const exitScene = useCallback(() => {
    const a = activeRef.current;
    if (a?.runtime.handle) {
      try { a.runtime.handle.cancel(); } catch { /* 已终态 */ }
    }
    setActive(null);
  }, []);

  const startRun = useCallback(() => {
    const a = activeRef.current;
    if (!a || a.runtime.handle) return;
    try {
      const handle = startSceneRun(a.runtime, a.scene.purpose, a.scene.contextPackage);
      setActive((prev) => (prev ? { ...prev, runId: handle.run_id, status: 'running' } : prev));
    } catch (e) {
      setActive((prev) => (prev ? { ...prev, status: 'failed', receipt: null, acceptResults: { ...prev.acceptResults, [-1]: { ok: false, detail: `启动失败：${e instanceof Error ? e.message : String(e)}` } } } : prev));
    }
  }, []);

  const stopAfterStep = useCallback(() => {
    const a = activeRef.current;
    if (!a?.runtime.handle) return;
    try { a.runtime.handle.requestStopAfterStep(); } catch { /* 已终态 */ }
  }, []);

  const cancelRun = useCallback(() => {
    const a = activeRef.current;
    if (!a?.runtime.handle) return;
    try { a.runtime.handle.cancel(); } catch { /* 已终态 */ }
  }, []);

  const decideCandidate = useCallback(async (index: number, accept: boolean) => {
    const a = activeRef.current;
    if (!a) return;
    const seed = a.scene.candidates[index];
    if (!seed) return;
    const current = a.decisions[index];
    if (current === 'accepting' || current === 'rejecting' || current === 'accepted' || current === 'rejected') return;
    if (!accept) {
      // 拒绝候选：零内核调用、零内核写入，仅页面本地登记
      setActive((prev) => (prev ? {
        ...prev,
        decisions: { ...prev.decisions, [index]: 'rejected' },
        acceptResults: { ...prev.acceptResults, [index]: { ok: true, detail: '已拒绝（没有改动你的档案）' } },
      } : prev));
      return;
    }
    setActive((prev) => (prev ? { ...prev, decisions: { ...prev.decisions, [index]: 'accepting' } } : prev));
    try {
      const key = (stage: string) => `m4e:${a.scene.id}:${a.runId ?? 'norun'}:c${index}:${stage}`;
      // 既有确认门：CreateAction → CompleteAction(direct) → AddReflectionToCompletedAction → ProposeWeeklyDirection → ConfirmWeeklyProposal
      const created = await createAction(
        { title: seed.accept.title, description: seed.accept.description },
        { idempotencyKey: key('action') },
      );
      const actionId = String(created.object.id);
      const done = await completeAction(
        { action_id: actionId, completion_mode: 'direct' },
        { idempotencyKey: key('complete') },
      );
      const doneActionId = String(done.object.id ?? actionId);
      const reflected = await addReflectionToCompletedAction(
        { action_id: doneActionId, content: seed.accept.rationale },
        { idempotencyKey: key('reflect') },
      );
      const reflectionId = reflected.reflection ? String(reflected.reflection.id) : '';
      if (!reflectionId) throw new Error('复盘对象缺失');
      const proposed = await proposeWeeklyDirection(
        {
          action_id: doneActionId,
          reflection_id: reflectionId,
          title: seed.accept.title,
          description: seed.accept.description,
          rationale: seed.accept.rationale,
          // 不传 model_used：走既有确认门的 weekly- 通道默认模型标记（assertWeeklyProposalLive 只放行 weekly- 候选）
        },
        { idempotencyKey: key('propose') },
      );
      const proposal = proposed.proposal as { id?: string } | null;
      const proposalId = proposal?.id ? String(proposal.id) : '';
      if (!proposalId) throw new Error('候选提案缺失');
      const confirmed = await confirmWeeklyProposal({ proposal_id: proposalId }, { idempotencyKey: key('confirm') });
      const promoted = confirmed.promoted;
      setActive((prev) => (prev ? {
        ...prev,
        decisions: { ...prev.decisions, [index]: 'accepted' },
        acceptResults: { ...prev.acceptResults, [index]: { ok: true, detail: promoted ? `已确认加入档案（${shortId(promoted.id)}）` : '已确认（这次没有生成新的档案条目）' } },
      } : prev));
    } catch (e) {
      setActive((prev) => (prev ? {
        ...prev,
        decisions: { ...prev.decisions, [index]: 'rejected' },
        acceptResults: { ...prev.acceptResults, [index]: { ok: false, detail: `接受失败：${e instanceof Error ? e.message : String(e)}` } },
      } : prev));
    }
  }, []);

  // ── 场景列表 ──
  if (!active) {
    return (
      <div id="gp-scene-prototype" data-m4e="page" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-lg)' }}>
        <section style={cardStyle}>
          <span style={tagStyle}>示例流程 · 全部为模拟</span>
          <h2 style={{ margin: 0 }}>示例流程</h2>
          <p style={{ margin: 0, color: 'var(--color-text-muted)', maxWidth: '66ch' }}>
            下面两段是写死的示例，用来对照着看一遍完整步骤：不联网、不调用真实模型、不接任何工具。
            示例里点「接受」也只走平时那道确认，不会改动你的档案。
          </p>
        </section>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 'var(--spacing-lg)' }}>
          {M4E_SCENES.map((scene) => (
            <section key={scene.id} data-m4e="scene-card" data-m4e-scene={scene.id} style={cardStyle}>
              <span style={tagStyle}>模拟场景</span>
              <h3 style={{ margin: 0 }}>{scene.name}</h3>
              <p style={{ margin: 0, color: 'var(--color-text-muted)' }}>{scene.tagline}</p>
              <p style={{ margin: 0 }}>{scene.intro}</p>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span>目的：{PURPOSE_LABEL[scene.purpose] ?? scene.purpose} · Context Package 生成代 {scene.contextPackage.generation}</span>
                <span>固定脚本 {scene.script.length} 步 · 候选 {scene.candidates.length} 条（均标注模拟）</span>
              </div>
              <button
                type="button"
                data-m4e="enter-scene"
                data-m4e-scene={scene.id}
                onClick={() => enterScene(scene)}
                style={{
                  alignSelf: 'flex-start',
                  padding: '6px 18px',
                  borderRadius: 8,
                  border: '1px solid var(--color-accent)',
                  background: 'transparent',
                  color: 'var(--color-accent)',
                  cursor: 'pointer',
                }}
              >
                进入场景
              </button>
            </section>
          ))}
        </div>
        {/* M5B：OpenMAIC 真实引擎互动学习室（与 M4E 模拟场景互斥——同一窗口一次只跑一个场景） */}
        <OpenMaicLab handoffTicket={handoffTicket} onHandoffDone={() => setHandoffTicket(null)} />
        {/* M5C：世界视野舱（官方公开来源只读信号连接器场景） */}
        <WorldCabin onEnterLearningRoom={setHandoffTicket} />
      </div>
    );
  }

  // ── 场景运行中 ──
  const { scene, receipt } = active;
  const envelopeList: M4eEnvelope[] = receipt?.candidates ?? [];
  const rejectedList = receipt?.rejected_candidates ?? [];
  const runStarted = Boolean(active.runId);
  const isTerminal = active.status !== 'idle' && active.status !== 'running';

  return (
    <div id="gp-scene-prototype" data-m4e="page" data-m4e-active-scene={scene.id} style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-lg)' }}>
      <section style={cardStyle}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 'var(--spacing-md)', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={tagStyle}>模拟场景 · 运行态仅存于本页内存</span>
            <h2 style={{ margin: 0 }}>{scene.name}</h2>
            <span style={{ color: 'var(--color-text-muted)', fontSize: 13 }}>{scene.tagline}</span>
          </div>
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)', alignItems: 'center' }}>
            <span data-m4e="run-status" data-m4e-status={active.status}>状态：{statusLabel(active.status)}</span>
            <button type="button" data-m4e="exit-scene" onClick={exitScene} style={{ padding: '6px 14px', borderRadius: 8, border: '1px solid var(--color-divider)', background: 'transparent', cursor: 'pointer' }}>
              退出场景
            </button>
          </div>
        </div>
        <p style={{ margin: 0, fontSize: 12, color: 'var(--color-text-muted)' }}>{scene.restartNote}</p>
      </section>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 'var(--spacing-lg)' }}>
        {/* Context Package 摘要 */}
        <section data-m4e="context-package" data-m4e-cp-commitment={scene.contextPackage.selection_commitment} style={cardStyle}>
          <h3 style={{ margin: 0 }}>Context Package 摘要</h3>
          <div style={{ fontSize: 13, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>版本：{scene.contextPackage.version}</span>
            <span>目的：{PURPOSE_LABEL[scene.contextPackage.purpose] ?? scene.contextPackage.purpose}</span>
            <span>锚点：{shortId(scene.contextPackage.anchor.id)}（{scene.contextPackage.anchor.type}）</span>
            <span>生成代：{scene.contextPackage.generation} · 预算 {scene.contextPackage.budget.selected_count}/{scene.contextPackage.budget.max_items}</span>
            <span title={scene.contextPackage.selection_commitment}>选定承诺：{scene.contextPackage.selection_commitment.slice(0, 19)}…</span>
          </div>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, display: 'flex', flexDirection: 'column', gap: 4 }}>
            {scene.contextPackage.selected_items.map((item) => (
              <li key={item.object_id} data-m4e="cp-item" data-m4e-cp-item={item.object_id}>
                [{item.object_type}] {shortId(item.object_id)} · {item.reason}（出处 {item.provenance_ids.length} 条）
              </li>
            ))}
          </ul>
          {scene.contextPackage.blocked_items.length > 0 && (
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: 'var(--color-text-muted)' }}>
              {scene.contextPackage.blocked_items.map((b) => (
                <li key={b.object_id}>不可用：{shortId(b.object_id)}（{b.reason_code}）</li>
              ))}
            </ul>
          )}
        </section>

        {/* 权限清单 */}
        <section data-m4e="permissions" style={cardStyle}>
          <h3 style={{ margin: 0 }}>权限清单（fail-closed）</h3>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, display: 'flex', flexDirection: 'column', gap: 4 }}>
            {scene.permissionNotes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
          {receipt?.harness_capabilities && (
            <div style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>
              能力宣言：{Object.entries(receipt.harness_capabilities).map(([k, v]) => `${k}=${v}`).join(' · ')}
            </div>
          )}
        </section>

        {/* 运行控制 */}
        <section data-m4e="run-controls" style={cardStyle}>
          <h3 style={{ margin: 0 }}>运行控制</h3>
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
            {!runStarted && (
              <button type="button" data-m4e="start-run" onClick={startRun} style={{ padding: '6px 16px', borderRadius: 8, border: '1px solid var(--color-accent)', background: 'transparent', color: 'var(--color-accent)', cursor: 'pointer' }}>
                启动 Fake 流程
              </button>
            )}
            <button type="button" data-m4e="stop-after-step" onClick={stopAfterStep} disabled={!runStarted || isTerminal} style={{ padding: '6px 16px', borderRadius: 8, border: '1px solid var(--color-divider)', background: 'transparent', cursor: runStarted && !isTerminal ? 'pointer' : 'not-allowed', opacity: runStarted && !isTerminal ? 1 : 0.5 }}>
              本步骤后停止
            </button>
            <button type="button" data-m4e="cancel-run" onClick={cancelRun} disabled={!runStarted || isTerminal} style={{ padding: '6px 16px', borderRadius: 8, border: '1px solid var(--color-divider)', background: 'transparent', cursor: runStarted && !isTerminal ? 'pointer' : 'not-allowed', opacity: runStarted && !isTerminal ? 1 : 0.5 }}>
              取消运行
            </button>
          </div>
          <p style={{ margin: 0, fontSize: 12, color: 'var(--color-text-muted)' }}>
            run_id：{active.runId ? shortId(active.runId) : '尚未启动'} · resume/retry 在 M4E 不接入 UI（返回 unsupported）。
          </p>
        </section>

        {/* 步骤事件 */}
        <section data-m4e="events" style={cardStyle}>
          <h3 style={{ margin: 0 }}>步骤事件（{active.events.length}）</h3>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 260, overflow: 'auto' }}>
            {active.events.map((ev) => (
              <li key={`${ev.seq}-${ev.type}`} data-m4e="event" data-m4e-event-type={ev.type}>
                #{ev.seq} {ev.type} · {ev.at.slice(11, 23)} · {JSON.stringify(ev.payload).slice(0, 120)}
              </li>
            ))}
            {active.events.length === 0 && <li>尚未产生事件</li>}
          </ul>
        </section>

        {/* 模拟候选 */}
        <section data-m4e="candidates" style={cardStyle}>
          <h3 style={{ margin: 0 }}>模拟候选（{envelopeList.length}）</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-md)' }}>
            {envelopeList.map((env, i) => {
              const seed = scene.candidates[i];
              const decision = active.decisions[i];
              const result = active.acceptResults[i];
              return (
                <div key={`${env.received_at}-${i}`} data-m4e="candidate" data-m4e-candidate-index={i} style={{ border: '1px dashed var(--color-divider)', borderRadius: 10, padding: 'var(--spacing-md)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span data-m4e="simulated-tag" style={tagStyle}>模拟候选</span>
                    <strong style={{ fontSize: 13 }}>{seed?.title ?? env.title}</strong>
                  </div>
                  <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>{seed?.summary ?? env.summary}</span>
                  <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>
                    类型 {env.candidate_type} · 引用 {env.source_refs.length} 项 · 绑定承诺 {env.context_package_ref.selection_commitment.slice(0, 19)}…（gen {env.context_package_ref.generation}）
                  </span>
                  <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
                    <button type="button" data-m4e="accept" onClick={() => decideCandidate(i, true)} disabled={Boolean(decision)} style={{ padding: '4px 14px', borderRadius: 8, border: '1px solid var(--color-accent)', background: 'transparent', color: 'var(--color-accent)', cursor: decision ? 'not-allowed' : 'pointer', opacity: decision ? 0.6 : 1 }}>
                      {decision === 'accepting' ? '确认中…' : '接受（走既有确认门）'}
                    </button>
                    <button type="button" data-m4e="reject" onClick={() => decideCandidate(i, false)} disabled={Boolean(decision)} style={{ padding: '4px 14px', borderRadius: 8, border: '1px solid var(--color-divider)', background: 'transparent', cursor: decision ? 'not-allowed' : 'pointer', opacity: decision ? 0.6 : 1 }}>
                      拒绝
                    </button>
                  </div>
                  {result && (
                    <span data-m4e="decision-result" style={{ fontSize: 12, color: result.ok ? 'var(--color-text-muted)' : 'var(--color-accent)' }}>
                      {result.detail}
                    </span>
                  )}
                </div>
              );
            })}
            {envelopeList.length === 0 && <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>尚未产出候选</span>}
          </div>
          {rejectedList.length > 0 && (
            <div data-m4e="gateway-rejected" style={{ fontSize: 12, color: 'var(--color-accent)', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span>网关拒绝（未成为候选）：</span>
              {rejectedList.map((r, i) => (
                <span key={i}>{String((r as { reason?: string }).reason ?? '未知原因')}</span>
              ))}
            </div>
          )}
        </section>

        {/* SceneReceipt */}
        <section data-m4e="receipt" style={cardStyle}>
          <h3 style={{ margin: 0 }}>SceneReceipt</h3>
          {receipt ? (
            <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span>run：{shortId(receipt.run_id)} · status：{statusLabel(receipt.status)}</span>
              <span>purpose：{receipt.purpose} · 绑定承诺：{receipt.selection_commitment.slice(0, 19)}…（gen {receipt.generation}）</span>
              <span>步骤：{receipt.steps_used}/{receipt.max_steps} · 事件：{receipt.event_count}</span>
              <span>候选：{receipt.candidates.length} · 网关拒绝：{receipt.rejected_candidates.length} · 工具调用：{receipt.tool_calls.length} · 权限请求：{receipt.permissions.length}</span>
              <span>检查点：{receipt.checkpoints.length > 0 ? receipt.checkpoints.map((c) => String(c.checkpoint_id ?? '')).join(', ') : '无'}</span>
              <span>取消请求：{receipt.cancel_requested ? '是' : '否'} · 开始：{receipt.started_at ? receipt.started_at.slice(11, 23) : '—'} · 结束：{receipt.finished_at ? receipt.finished_at.slice(11, 23) : '—'}</span>
              {receipt.error_code && <span style={{ color: 'var(--color-accent)' }}>错误：{receipt.error_code}{receipt.error_message ? ` · ${receipt.error_message}` : ''}</span>}
            </div>
          ) : (
            <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>还没有运行记录。</span>
          )}
        </section>
      </div>
    </div>
  );
}
