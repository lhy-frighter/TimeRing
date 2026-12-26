/**
 * WeeklyLoopPanel —— M4 步 3「本周闭环」紧凑区块（挂在现有「此刻」流程，不整页重设计）。
 *
 * 纵切：用户明确选一条本周行动 → 推进 in-progress →（可选）AI 整理草案 → 现实完成与复盘
 * → 周复盘候选（方向假设 / 个人模型）→ 用户裁决（不更新 / 修改后确认 / 确认更新）。
 *
 * 铁律：
 *  - 「本周必须任务」不是新对象：只推进既有 action_status，未选时 AI 与候选区保持安静；
 *  - AI 只辅助整理：生成草案/候选零业务写入，用户确认后才经窄命令落权威库；
 *  - 行动完成必须来自用户现实反馈（复用现有 CompleteActionDialog），AI 不代完成；
 *  - 个人模型只能由用户改变：默认 hypothesis，更新走版本取代且同事务闭合。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AnyObject } from '@growth-partner/kernel';
import { useKernel } from '../lib/kernel-context';
import {
  startWeeklyAction,
  saveWeeklyPlan,
  proposeWeeklyDirection,
  proposeWeeklyModel,
  decideWeeklyProposal,
  confirmWeeklyProposal,
  getWeeklySnapshot,
  type WeeklySnapshot,
} from '../lib/data-command';
import { suggestWeeklyPlan, suggestWeeklyCandidates } from '../services/weekly-assist';

interface PendingActionView {
  id: string;
  title: string;
  detail: string;
}

interface AnchorView {
  id: string;
  title: string;
  status: string;
  detail: string;
}

interface ProposalView {
  id: string;
  objectType: 'goal' | 'model' | string;
  status: string;
  title: string;
  content: string;
  dimension: string;
  rationale: string;
  modelUsed: string;
  evidenceIds: string[];
  cleanupAttempts: number;
}

function asRec(o: unknown): Record<string, unknown> {
  return (o ?? {}) as Record<string, unknown>;
}

function contentOf(o: unknown): string {
  const r = asRec(o);
  return typeof r.content === 'string' ? r.content : '';
}

function readSnapshot(): WeeklySnapshot {
  // 同步占位：真正的读取在 refresh()（async）里
  return { ok: true, proposals: [], actions: [], reflections: [], plans: [], goals: [], models: [] };
}

// P0-4：显式选择在同一会话内跨「此刻/成长」往返保留（组件重挂载不丢失）。
// 冷重启（整页重载）时模块重新求值、选择清零 ⇒ 出现歧义时重新让用户选，绝不猜测。
let sessionAnchorSelection: string | null = null;
let sessionReflectionSelection: string | null = null;

export default function WeeklyLoopPanel(props: {
  onRequestComplete: (action: AnyObject) => void;
}) {
  const { gateway, version, experimentalFileStorage } = useKernel();
  const [snap, setSnap] = useState<WeeklySnapshot>(() => readSnapshot());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // W2：AI 整理草案（零写入，直到用户点保存）
  const [planDraft, setPlanDraft] = useState<string | null>(null);
  const [planBusy, setPlanBusy] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);

  // W4/W5：AI 候选（零写入，直到用户裁决）
  const [candBusy, setCandBusy] = useState(false);
  const [candError, setCandError] = useState<string | null>(null);

  // P1：修改后确认——用户可先改候选正文再确认，确认值与晋升对象必须一致。
  const [editingProposalId, setEditingProposalId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');

  // P0-4：锚点与复盘一律显式选择，绝不用 inProgress[0] / done[0] / 第一条匹配猜测。
  // 冷重启或多条并存出现歧义时，回到「请选择」，由用户再点一次。
  const [selectedAnchorId, setSelectedAnchorId] = useState<string | null>(sessionAnchorSelection);
  const [selectedReflectionId, setSelectedReflectionId] = useState<string | null>(sessionReflectionSelection);
  useEffect(() => { sessionAnchorSelection = selectedAnchorId; }, [selectedAnchorId]);
  useEffect(() => { sessionReflectionSelection = selectedReflectionId; }, [selectedReflectionId]);

  // 顺带项：现实约束由用户主动填写；已授权日程摘要只读自 sourceSchedule（不下发原始 ICS）。
  const [constraintText, setConstraintText] = useState('');
  const [scheduleSummary, setScheduleSummary] = useState('');

  const refresh = useCallback(async () => {
    try {
      const s = await getWeeklySnapshot();
      setSnap(s);
    } catch {
      /* 静默：读模型失败时不阻塞主界面 */
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, version]);

  // 顺带项：读取「已授权且当前可读」的日程摘要（近 7 天、counted 条目），只作时间参考。
  // 失败时保持为空串（AI 端会提示「没有可读的日程信息」），不阻塞主界面。
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const bridge = (window as unknown as { electronAPI?: { gpData?: { sourceSchedule?: () => Promise<{ ok?: boolean; sources?: Array<{ items?: Array<{ title?: string; start?: string; counted?: boolean }> }> }> } } }).electronAPI?.gpData;
        if (!bridge?.sourceSchedule) return;
        const res = await bridge.sourceSchedule();
        if (!alive || !res || !Array.isArray(res.sources)) return;
        const now = Date.now();
        const horizon = now + 7 * 24 * 60 * 60 * 1000;
        const lines: string[] = [];
        for (const src of res.sources) {
          for (const it of Array.isArray(src.items) ? src.items : []) {
            if (!it || it.counted === false) continue;
            const t = it.start ? Date.parse(it.start) : NaN;
            if (!Number.isFinite(t) || t < now - 24 * 60 * 60 * 1000 || t > horizon) continue;
            const when = Number.isFinite(t) ? new Date(t).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '时间待定';
            lines.push(`${String(it.title ?? '（无标题）')}（${when}）`);
          }
        }
        setScheduleSummary(lines.slice(0, 5).join('；'));
      } catch {
        if (alive) setScheduleSummary('');
      }
    };
    void load();
    return () => {
      alive = false;
    };
  }, []);

  const pendingActions: PendingActionView[] = useMemo(() => {
    if (!experimentalFileStorage) return [];
    return snap.actions
      .filter((a) => {
        const r = asRec(a);
        return r.action_status === 'pending' && r.status === 'active';
      })
      .map((a) => {
        const r = asRec(a);
        return {
          id: String(r.id),
          title: typeof r.title === 'string' ? r.title : '（无标题行动）',
          detail: typeof r.description === 'string' ? r.description : typeof r.content === 'string' ? r.content : '',
        };
      });
  }, [snap.actions, experimentalFileStorage]);

  // 本周锚点：已推进到 in-progress 的行动（可能多条，此时要求用户再选一次闭环锚点）
  const inProgress: AnchorView[] = useMemo(() => {
    return snap.actions
      .filter((a) => {
        const r = asRec(a);
        return r.action_status === 'in-progress' && r.status === 'active';
      })
      .map((a) => {
        const r = asRec(a);
        return {
          id: String(r.id),
          title: typeof r.title === 'string' ? r.title : '（无标题行动）',
          status: String(r.action_status ?? ''),
          detail: typeof r.description === 'string' ? r.description : typeof r.content === 'string' ? r.content : '',
        };
      });
  }, [snap.actions]);

  // 已完成的行动（completed_at 降序）。锚点完成后仍要能回到「周复盘候选」阶段，
  // 所以锚点不能只看 in-progress：完成后回落到已完成的闭环行动。
  const doneActions: AnchorView[] = useMemo(() => {
    return snap.actions
      .filter((a) => {
        const r = asRec(a);
        return r.action_status === 'done' && r.status === 'active';
      })
      .map((a) => asRec(a))
      .sort((x, y) => String(y.completed_at ?? '').localeCompare(String(x.completed_at ?? '')))
      .map((r) => ({
        id: String(r.id),
        title: typeof r.title === 'string' ? r.title : '（无标题行动）',
        status: 'done',
        detail: typeof r.description === 'string' ? r.description : typeof r.content === 'string' ? r.content : '',
      }));
  }, [snap.actions]);

  // P0-4：锚点解析——显式选择优先；未显式选择时只在「无歧义」（恰一条候选）时采用，
  // 多条 in-progress 或多条 done 都视为歧义，要求用户再选一次，绝不取第一条。
  // P0-3：显式选择必须在 in-progress 与 done 的**联合集合**里解析。
  // 用户选中的行动完成后仍应留在锚点位置，不能因为另一条仍 in-progress 就被顶掉。
  const anchorPool: AnchorView[] = useMemo(() => {
    const seen = new Set<string>();
    const merged: AnchorView[] = [];
    for (const a of [...inProgress, ...doneActions]) {
      if (seen.has(a.id)) continue;
      seen.add(a.id);
      merged.push(a);
    }
    return merged;
  }, [inProgress, doneActions]);
  const anchorCandidates: AnchorView[] = inProgress.length > 0 ? inProgress : doneActions;
  const anchorAmbiguous = anchorCandidates.length > 1;
  const anchor: AnchorView | null = (() => {
    if (selectedAnchorId) {
      const hit = anchorPool.find((a) => a.id === selectedAnchorId);
      if (hit) return hit;
    }
    if (!anchorAmbiguous && anchorCandidates.length === 1) return anchorCandidates[0];
    return null;
  })();

  // 本周已完成的闭环行动 + 对应复盘
  const doneThisWeek = useMemo(() => {
    return snap.actions.filter((a) => {
      const r = asRec(a);
      return r.action_status === 'done' && r.status === 'active';
    });
  }, [snap.actions]);

  const anchorDone = useMemo(() => {
    if (!anchor) return null;
    return doneThisWeek.find((a) => String(asRec(a).id) === anchor.id) ?? null;
  }, [doneThisWeek, anchor]);

  const reflectionsForAnchor = useMemo(() => {
    if (!anchor) return [];
    const rid = anchor.id;
    return snap.reflections.filter((r) => asRec(r).action_ref_id === rid);
  }, [snap.reflections, anchor]);

  // P0-4：复盘也不取第一条——多条时必须显式选择，否则视为未定（不自动代选）。
  const reflectionAmbiguous = reflectionsForAnchor.length > 1;
  const anchorReflection = useMemo(() => {
    if (reflectionsForAnchor.length === 0) return null;
    if (reflectionsForAnchor.length === 1) return reflectionsForAnchor[0];
    if (selectedReflectionId) {
      const hit = reflectionsForAnchor.find((r) => String(asRec(r).id) === selectedReflectionId);
      if (hit) return hit;
    }
    return null;
  }, [reflectionsForAnchor, selectedReflectionId]);

  const savedPlan = useMemo(() => {
    if (!anchor) return null;
    const rid = anchor.id;
    return (
      snap.plans.find((p) => {
        const ids = asRec(p).source_object_ids;
        return Array.isArray(ids) && ids.includes(rid);
      }) ?? null
    );
  }, [snap.plans, anchor]);

  // 待裁决候选（只显示 weekly- 通道、且归属于当前锚点行动的 ProposalRecord）
  const pendingProposals: ProposalView[] = useMemo(() => {
    const anchorId = anchor ? anchor.id : null;
    return snap.proposals
      .filter((p) => {
        const r = asRec(p);
        // P0-3：候选必须属于当前锚点的闭环，不把别的行动候选显示在当前锚点下
        if (anchorId && String(r.triggered_by ?? '') !== anchorId) return false;
        return r.proposal_status === 'pending' || r.proposal_status === 'deferred';
      })
      .map((p) => {
        const r = asRec(p);
        const po = asRec(r.proposed_object);
        return {
          id: String(r.id),
          objectType: String(r.object_type),
          status: String(r.proposal_status),
          title: typeof po.title === 'string' ? po.title : '',
          content: typeof po.content === 'string' ? po.content : '',
          dimension: typeof po.dimension === 'string' ? po.dimension : '',
          rationale: typeof r.rationale === 'string' ? r.rationale : '',
          modelUsed: typeof r.model_used === 'string' ? r.model_used : '',
          evidenceIds: Array.isArray(r.triggered_by) ? [] : [],
          cleanupAttempts: 0,
        };
      });
  }, [snap.proposals, anchor]);

  const startThisWeek = async (actionId: string) => {
    setBusy(actionId);
    setError(null);
    setNotice(null);
    try {
      await startWeeklyAction(actionId, { idempotencyKey: `weekly-start-${actionId}` });
      // P0-4：显式记住用户选中的锚点，后续阶段（AI 整理/完成/复盘/候选）都绑这条。
      setSelectedAnchorId(actionId);
      setNotice('已把这条行动定为本周锚点。');
      await refresh();
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'ERR_WRITE_FAILED';
      setError(`推进失败（${code}）。请重试。`);
    } finally {
      setBusy(null);
    }
  };

  const runAiPlan = async () => {
    if (!anchor) return;
    setPlanBusy(true);
    setPlanError(null);
    try {
      const res = await suggestWeeklyPlan({
        gateway,
        actionTitle: anchor.title,
        actionDetail: anchor.detail,
        constraintText,
        scheduleSummary,
        sourceRefs: [{ object_id: anchor.id, object_type: 'action', title: anchor.title }],
      });
      if (res.degraded || !res.envelope) {
        setPlanError(res.degradedReason ?? '整理失败，可稍后再试。');
        setPlanDraft(null);
      } else {
        const p = res.envelope.payload;
        setPlanDraft(
          `下一步：${p.suggestedNextStep}\n主要约束：${p.keyConstraints.join('；') || '（无）'}\n完成判据：${p.doneCriteria}`,
        );
      }
    } catch (e) {
      setPlanError(`整理失败（${(e as { code?: string }).code ?? 'ERR_UNAVAILABLE'}）。可稍后再试。`);
    } finally {
      setPlanBusy(false);
    }
  };

  const persistPlan = async () => {
    if (!anchor || !planDraft?.trim()) return;
    setBusy('persist-plan');
    setPlanError(null);
    try {
      await saveWeeklyPlan(
        { action_id: anchor.id, content: planDraft.trim(), model_used: 'weekly-assist-v1' },
        { idempotencyKey: `weekly-plan-${anchor.id}` },
      );
      setNotice('行动计划已保存（derived_artifact: plan）。');
      setPlanDraft(null);
      await refresh();
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'ERR_WRITE_FAILED';
      setPlanError(`保存失败（${code}）。请重试。`);
    } finally {
      setBusy(null);
    }
  };

  const runCandidates = async () => {
    if (!anchor) return;
    setCandBusy(true);
    setCandError(null);
    try {
      const reflection = anchorReflection ? contentOf(anchorReflection) : '';
      const res = await suggestWeeklyCandidates({
        gateway,
        actionTitle: anchor.title,
        reflectionContent: reflection,
        planContent: savedPlan ? contentOf(savedPlan) : undefined,
        sourceRefs: [{ object_id: anchor.id, object_type: 'action', title: anchor.title }],
      });
      if (res.degraded || !res.envelope) {
        setCandError(res.degradedReason ?? '本周证据不足，不形成候选。');
        return;
      }
      const p = res.envelope.payload;
      // 候选本身零写入；只有用户裁决后才创建 ProposalRecord
      if (p.direction) {
        await proposeWeeklyDirection(
          {
            action_id: anchor.id,
            reflection_id: anchorReflection ? String(asRec(anchorReflection).id) : anchor.id,
            plan_id: savedPlan ? String(asRec(savedPlan).id) : null,
            title: p.direction.title,
            description: p.direction.rationale,
            rationale: p.direction.rationale,
            model_used: 'weekly-direction-hypothesis-v1',
          },
          { idempotencyKey: `weekly-dir-${anchor.id}` },
        );
      }
      if (p.model) {
        await proposeWeeklyModel(
          {
            action_id: anchor.id,
            reflection_id: anchorReflection ? String(asRec(anchorReflection).id) : anchor.id,
            dimension: p.model.dimension,
            content: p.model.content,
            rationale: p.model.rationale,
            model_used: 'weekly-model-candidate-v1',
          },
          { idempotencyKey: `weekly-model-${anchor.id}` },
        );
      }
      if (!p.direction && !p.model) {
        setNotice('本周证据不足，不形成候选。');
      }
      await refresh();
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'ERR_WRITE_FAILED';
      setCandError(`候选生成失败（${code}）。可稍后再试。`);
    } finally {
      setCandBusy(false);
    }
  };

  const decide = async (proposalId: string, decision: 'rejected' | 'deferred') => {
    setBusy(`decide-${proposalId}`);
    setError(null);
    try {
      await decideWeeklyProposal({ proposal_id: proposalId, decision }, { idempotencyKey: `weekly-decide-${proposalId}-${decision}` });
      await refresh();
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'ERR_WRITE_FAILED';
      setError(`裁决失败（${code}）。请重试。`);
    } finally {
      setBusy(null);
    }
  };

  const confirmProposal = async (proposalId: string, edited?: string) => {
    setBusy(`confirm-${proposalId}`);
    setError(null);
    try {
      await confirmWeeklyProposal({ proposal_id: proposalId, edited_content: edited }, { idempotencyKey: `weekly-confirm-${proposalId}` });
      setNotice('已确认并落库。');
      await refresh();
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'ERR_WRITE_FAILED';
      setError(`确认失败（${code}）。请重试。`);
    } finally {
      setBusy(null);
    }
  };

  if (!experimentalFileStorage) return null;

  /** 已完成行动的完成日（只从 action 的 completed_at 读，不拿更新/创建时间冒充）。 */
  function completedLabel(id: string): string {
    const rec = snap.actions.map((a) => asRec(a)).find((r) => String(r.id) === id);
    const at = rec && typeof rec.completed_at === 'string' ? Date.parse(rec.completed_at) : NaN;
    if (!Number.isFinite(at)) return '';
    return `完成于 ${new Date(at).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}`;
  }

  return (
    <section id="gp-weekly-loop" className="gp-card" style={{ marginTop: 'var(--spacing-sm)' }}>
      <h3 style={{ margin: 0 }}>本周重点</h3>
      <p style={{ margin: '4px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
        由你明确指定一条本周行动；未选择时，AI 整理与周复盘候选都会保持安静。
      </p>

      {error ? (
        <div role="alert" style={{ marginTop: 'var(--spacing-sm)', color: 'var(--color-danger)' }}>
          {error}
        </div>
      ) : null}
      {notice ? (
        <div role="status" style={{ marginTop: 'var(--spacing-sm)', color: 'var(--color-text-muted)' }}>
          {notice}
        </div>
      ) : null}

      {/* W1：明确锚点（未选时保持安静；歧义时要求用户再选一次，绝不猜第一条） */}
      {!anchor ? (
        <div id="gp-weekly-pick" style={{ marginTop: 'var(--spacing-sm)' }}>
          {anchorAmbiguous ? (
            <>
              <div style={{ fontSize: 'var(--font-size-caption)', marginBottom: 4 }}>
                本周闭环存在多条可选行动，请明确选一条作为本次锚点：
              </div>
              {anchorCandidates.map((a) => (
                <div key={a.id} className="gp-weekly-pick-row" style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '4px 0' }}>
                  <span data-weekly-action-title={a.title} style={{ flex: 1, fontSize: 'var(--font-size-caption)' }}>
                    {a.title} <span style={{ color: 'var(--color-text-muted)' }}>[{a.status}]</span>
                  </span>
                  <button
                    type="button"
                    className="gp-btn-secondary"
                    data-weekly-anchor-pick={a.id}
                    onClick={() => {
                      setSelectedAnchorId(a.id);
                      setSelectedReflectionId(null);
                    }}
                  >
                    就选这条
                  </button>
                </div>
              ))}
            </>
          ) : pendingActions.length > 0 ? (
            <>
              <div style={{ fontSize: 'var(--font-size-caption)', marginBottom: 4 }}>
                这周想推进哪件事？
              </div>
              {pendingActions.map((a) => (
                <div key={a.id} className="gp-weekly-pick-row" style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '4px 0' }}>
                  <span data-weekly-action-title={a.title} style={{ flex: 1, fontSize: 'var(--font-size-caption)' }}>
                    {a.title}
                  </span>
                  <button
                    type="button"
                    className="gp-btn-secondary"
                    data-weekly-pick={a.id}
                    disabled={busy === a.id}
                    onClick={() => void startThisWeek(a.id)}
                  >
                    {busy === a.id ? '推进中…' : '设为本周重点'}
                  </button>
                </div>
              ))}
            </>
          ) : doneActions.length > 0 ? (
            <>
              <div style={{ fontSize: 'var(--font-size-caption)', marginBottom: 4 }}>
                回看做过的事
              </div>
              {doneActions.map((a) => (
                <div key={a.id} className="gp-weekly-pick-row" style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '4px 0' }}>
                  <span data-weekly-action-title={a.title} style={{ flex: 1, fontSize: 'var(--font-size-caption)' }}>
                    {a.title}
                    <span style={{ marginLeft: 6, color: 'var(--color-text-muted)' }}>
                      {completedLabel(a.id)}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="gp-btn-secondary"
                    data-weekly-review-pick={a.id}
                    onClick={() => {
                      setSelectedAnchorId(a.id);
                      setSelectedReflectionId(null);
                    }}
                  >
                    查看记录
                  </button>
                </div>
              ))}
            </>
          ) : (
            <div style={{ fontSize: 'var(--font-size-caption)', marginBottom: 4 }}>
              当前没有待办行动；先去建立一条，再回来定本周重点。
            </div>
          )}
        </div>
      ) : (
        <div id="gp-weekly-anchor" style={{ marginTop: 'var(--spacing-sm)' }}>
          <div style={{ fontSize: 'var(--font-size-caption)' }}>
            本周锚点：<strong data-weekly-anchor-title={anchor.title}>{anchor.title}</strong>
            <span style={{ marginLeft: 6, color: 'var(--color-text-muted)' }}>[{anchor.status}]</span>
          </div>

          {/* W2：AI 整理草案（零写入，保存才落库） */}
          <div style={{ marginTop: 'var(--spacing-sm)' }}>
            {!savedPlan && !planDraft ? (
              <div style={{ marginBottom: 6 }}>
                <label htmlFor="gp-weekly-constraint" style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                  现实约束（可选，只写你愿意让 AI 参考的限制）：
                </label>
                <input
                  id="gp-weekly-constraint"
                  value={constraintText}
                  onChange={(e) => setConstraintText(e.target.value)}
                  placeholder="例如：只有晚上有空 / 需要先确认数据"
                  style={{ width: '100%', marginTop: 2, fontSize: 'var(--font-size-caption)' }}
                />
                {scheduleSummary ? (
                  <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', marginTop: 2 }}>
                    已授权日程参考：{scheduleSummary}
                  </div>
                ) : null}
              </div>
            ) : null}
            {savedPlan ? (
              <div id="gp-weekly-plan-saved" data-plan-id={String(asRec(savedPlan).id)}>
                <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>行动计划（已保存）：</div>
                <pre style={{ whiteSpace: 'pre-wrap', margin: '4px 0', fontSize: 'var(--font-size-caption)' }}>{contentOf(savedPlan)}</pre>
              </div>
            ) : planDraft ? (
              <div>
                <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                  AI 整理草案（可编辑，保存前不写入任何数据）：
                </div>
                <textarea
                  id="gp-weekly-plan-draft"
                  value={planDraft}
                  onChange={(e) => setPlanDraft(e.target.value)}
                  rows={5}
                  style={{ width: '100%', marginTop: 4 }}
                />
                <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                  <button type="button" className="gp-btn-primary" id="gp-weekly-plan-save" disabled={busy === 'persist-plan'} onClick={() => void persistPlan()}>
                    {busy === 'persist-plan' ? '保存中…' : '保存为行动计划'}
                  </button>
                  <button type="button" className="gp-btn-secondary" id="gp-weekly-plan-discard" onClick={() => setPlanDraft(null)}>
                    放弃草案
                  </button>
                </div>
              </div>
            ) : (
              <button type="button" className="gp-btn-secondary" id="gp-weekly-plan-generate" disabled={planBusy} onClick={() => void runAiPlan()}>
                {planBusy ? '整理中…' : '让 AI 帮忙整理行动办法'}
              </button>
            )}
            {planError ? (
              <div role="alert" style={{ marginTop: 4, color: 'var(--color-danger)', fontSize: 'var(--font-size-caption)' }}>
                {planError}
              </div>
            ) : null}
          </div>

          {/* W3：现实完成与复盘（复用现有完成入口，AI 不代完成） */}
          <div style={{ marginTop: 'var(--spacing-sm)' }}>
            {anchorDone ? (
              <div id="gp-weekly-done" style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                这条行动已完成。
              </div>
            ) : (
              <button
                type="button"
                className="gp-btn-primary"
                id="gp-weekly-complete"
                onClick={() => {
                  const a = snap.actions.find((x) => String(asRec(x).id) === anchor.id);
                  if (a) props.onRequestComplete(a as AnyObject);
                }}
              >
                完成这件事（记录结果与复盘）
              </button>
            )}
          </div>
        </div>
      )}

      {/* P0-4：同一条锚点存在多条复盘时，由用户显式选择，不自动取第一条 */}
      {anchor && anchorDone && reflectionAmbiguous && !anchorReflection ? (
        <div id="gp-weekly-reflection-pick" style={{ marginTop: 'var(--spacing-sm)' }}>
          <div style={{ fontSize: 'var(--font-size-caption)', marginBottom: 4 }}>
            这条行动有多条复盘记录，请选择本次周复盘依据的一条：
          </div>
          {reflectionsForAnchor.map((r) => {
            const rec = asRec(r);
            const rid = String(rec.id);
            return (
              <div key={rid} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '4px 0' }}>
                <span style={{ flex: 1, fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                  {String(rec.content ?? '').slice(0, 60) || '（无正文）'}
                </span>
                <button
                  type="button"
                  className="gp-btn-secondary"
                  data-weekly-reflection-pick={rid}
                  onClick={() => setSelectedReflectionId(rid)}
                >
                  用这条复盘
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      {/* W4/W5：周复盘候选（只有闭环完成且已有复盘后才开放） */}
      {anchor && anchorDone && anchorReflection ? (
        <div id="gp-weekly-candidates" style={{ marginTop: 'var(--spacing-md)', borderTop: '1px solid var(--color-border)', paddingTop: 'var(--spacing-sm)' }}>
          <div style={{ fontSize: 'var(--font-size-caption)', fontWeight: 600 }}>周复盘候选（由你决定，不自动更新）</div>
          {candError ? (
            <div role="status" style={{ marginTop: 4, color: 'var(--color-text-muted)', fontSize: 'var(--font-size-caption)' }}>
              {candError}
            </div>
          ) : null}
          {pendingProposals.length === 0 ? (
            <button type="button" className="gp-btn-secondary" id="gp-weekly-candidates-generate" disabled={candBusy} onClick={() => void runCandidates()} style={{ marginTop: 6 }}>
              {candBusy ? '提炼中…' : '让 AI 从本周闭环提炼候选'}
            </button>
          ) : (
            <div style={{ marginTop: 6 }}>
              {pendingProposals.map((p) => (
                <div key={p.id} className="gp-weekly-proposal" data-proposal-id={p.id} data-proposal-type={p.objectType} style={{ borderBottom: '1px solid var(--color-border)', padding: '6px 0' }}>
                  <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                    {p.objectType === 'model' ? '个人模型候选' : '方向假设候选'} · {p.status} · 依据：{p.rationale || '（见本周复盘）'}
                  </div>
                  <div style={{ margin: '4px 0', fontSize: 'var(--font-size-caption)' }} data-proposal-body={p.objectType === 'model' ? p.content : p.title}>
                    {p.objectType === 'model' ? p.content : p.title}
                  </div>
                  {editingProposalId === p.id ? (
                    <div style={{ margin: '4px 0' }}>
                      <input
                        id="gp-weekly-confirm-edit"
                        value={editValue}
                        onChange={(e) => setEditValue(e.target.value)}
                        placeholder="修改候选正文后再确认"
                        style={{ width: '100%', boxSizing: 'border-box' }}
                      />
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                        <button type="button" className="gp-btn-primary" disabled={busy === `confirm-${p.id}` || editValue.trim().length === 0} onClick={() => void confirmProposal(p.id, editValue.trim())}>
                          {busy === `confirm-${p.id}` ? '确认中…' : '确认修改后的候选'}
                        </button>
                        <button type="button" className="gp-btn-secondary" onClick={() => { setEditingProposalId(null); setEditValue(''); }}>
                          取消修改
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button type="button" className="gp-btn-primary" disabled={busy === `confirm-${p.id}`} onClick={() => void confirmProposal(p.id)}>
                        {busy === `confirm-${p.id}` ? '确认中…' : '确认'}
                      </button>
                      <button type="button" className="gp-btn-secondary" disabled={busy === `decide-${p.id}`} onClick={() => { setEditingProposalId(p.id); setEditValue(p.objectType === 'model' ? p.content : p.title); }}>
                        修改后确认
                      </button>
                      <button type="button" className="gp-btn-secondary" disabled={busy === `decide-${p.id}`} onClick={() => void decide(p.id, 'rejected')}>
                        这次不用
                      </button>
                      <button type="button" className="gp-btn-secondary" disabled={busy === `decide-${p.id}`} onClick={() => void decide(p.id, 'deferred')}>
                        暂缓
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          <div style={{ marginTop: 6, fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
            候选只是假设；确认前不会改动你的个人模型。
          </div>
        </div>
      ) : null}
    </section>
  );
}
