// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage/IndexedDB），不具 hard-delete 资格。
// 复判裁决：本组件为**只读 + 本页态**；唯一写口是"采纳为草稿"，且走既有草稿/提案路径。
// P7 任务级设置（带回/关闭 + 学习目标）存 localStorage，只含偏好，不含来源正文。

/**
 * ExperienceRecall — 时之环 M4「学习闭环」C 段 / P7「下一次任务带回上一次经验」。
 *
 * 触发时机 = 用户正在安排任务。用「当前任务 + 用户明确给出的学习目标」在本地确定性
 * 匹配一条最相关的旧经验，给出「为什么现在出现」、一个可选下一步、可打开的原行动记录。
 *
 * P7 收口纪律：
 * - **草稿隐私**：建议与草稿标题不含任何旧复盘正文/旧行动标题/匹配词（见
 *   lib/experience-recall.ts 的 deriveSuggestedStep）——那三者只按活体引用在本地展示。
 * - **任务级作用域**：传入稳定 taskId 时，带回/关闭与学习目标按「档案+任务 ID」持久；
 *   同名不同 ID 互不影响。不传 taskId 时退化为纯本页态（兼容旧挂载）。
 * - **无匹配保留输入**：无证据时不渲染召回卡片（gp-experience-recall 不出现，保持既有
 *   安静语义），但保留独立的学习目标输入 + 手动继续入口。
 * - 「参考 / 忽略」只改本页状态，不产生写口、行动数不变。
 * - 「采纳为草稿」沿用既有草稿路径；用户显式确认后才创建行动。
 * - 来源失效后该经验不再进入候选，未确认建议随之消失。
 * - 不向模型外发、不更新个人模型、不把复盘正文复制进缓存/记忆库。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { objectTitle, timeAgo } from '../lib/format';
import { saveActionDraft } from '../lib/action-drafts';
import { ActionDraftBanner } from './ActionDraftBanner';
import {
  describeTimeReference,
  evidenceCandidates,
  matchExperienceForTask,
  type ExperienceCandidate,
  type EvidenceRecallInput,
} from '../lib/experience-recall';
import { MIN_ESTIMATED_MINUTES, formatMinutes, getEstimateHint, setEstimateHint, timeReferenceFor } from '../lib/action-schedule';
import { listEvidenceSets } from '../lib/capability-evidence';
import {
  CADENCE_LABEL,
  DEFAULT_RECALL_SETTING,
  getRecallSetting,
  lowerCadence,
  markRecallIgnored,
  markRecallShown,
  patchRecallSetting,
  shouldRecallNow,
  type RecallCadence,
  type RecallMode,
  type RecallSetting,
} from '../lib/recall-settings';

const BTN: React.CSSProperties = {
  border: '1px solid var(--color-divider)', background: 'transparent', cursor: 'pointer',
  borderRadius: 'var(--radius-input)', padding: '2px 8px',
  fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)',
};

interface ExperienceRecallProps {
  /** 正在安排的任务（当前待办）标题 */
  taskTitle: string;
  /** 正在安排的任务补充说明（可选，参与匹配） */
  taskDetail?: string;
  /** P7 稳定任务/会话 ID：传入后持久化设置按此 ID 隔离（同名不同 ID 互不影响） */
  taskId?: string;
  /** 草稿已真实落区后打开连续编辑面；trigger 用于关闭后精确回焦。 */
  onAdopted?: (trigger: HTMLButtonElement, draftId?: string) => void;
  /** 新行动真实持久化后通知页面主区，避免长页折叠容器吞掉创建回执。 */
  onActionConfirmed?: (actionId: string) => void;
}

export function ExperienceRecall({ taskTitle, taskDetail, taskId, onAdopted, onActionConfirmed }: ExperienceRecallProps) {
  const { kernel, version, experimentalFileStorage, rehydrateSession } = useKernel();
  void version;
  const initial: RecallSetting = taskId
    ? getRecallSetting(taskId)
    : { ...DEFAULT_RECALL_SETTING, ignoredRefs: [] };
  const [learningGoal, setLearningGoal] = useState(initial.learningGoal);
  const [mode, setMode] = useState<RecallMode>(initial.mode);
  const [cadence, setCadence] = useState<RecallCadence>(initial.cadence);
  const [lastShownAt, setLastShownAt] = useState<string | null>(initial.lastShownAt);
  const [ignoredRefs, setIgnoredRefs] = useState<string[]>(initial.ignoredRefs);
  const [manualOpen, setManualOpen] = useState(false);
  const [recalled, setRecalled] = useState(false);
  const [ignored, setIgnored] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [adoptState, setAdoptState] = useState<'idle' | 'adopting' | 'adopted'>('idle');
  const [adoptError, setAdoptError] = useState<string | null>(null);
  const [savedDraftId, setSavedDraftId] = useState<string | null>(null);
  const [inlineDraftOpen, setInlineDraftOpen] = useState(false);
  const [confirmedActionId, setConfirmedActionId] = useState<string | null>(null);
  const adoptTriggerRef = useRef<HTMLButtonElement | null>(null);
  /** P5：证据集候选（只含选中且仍然有效的条目，由主进程解析） */
  const [evidenceInputs, setEvidenceInputs] = useState<EvidenceRecallInput[]>([]);
  /** 本次挂载是否已经因为展示而记过 lastShownAt（避免每次重渲染都写） */
  const shownRecorded = useRef<string | null>(null);
  /**
   * T1：本机排期层的变更代次。结算实际用时、修正、归档都会派发
   * `gp:action-schedule-changed`，这里跟着重算召回，保证「上次实际用了多久」
   * 与刚结算的记录一致，而不是停留在挂载时的旧值。
   */
  const [scheduleTick, setScheduleTick] = useState(0);
  /** 采纳「下次按这个时长排」的本页回执（只写本机默认值，不改行动、不改排期）。 */
  const [hintApplied, setHintApplied] = useState<number | null>(null);

  useEffect(() => {
    const onChange = () => setScheduleTick((n) => n + 1);
    window.addEventListener('gp:action-schedule-changed', onChange);
    // 擦除收敛会清掉派生的默认耗时；提示本身变更也要重算，不能停在旧值。
    window.addEventListener('gp:action-estimate-hint-changed', onChange);
    return () => {
      window.removeEventListener('gp:action-schedule-changed', onChange);
      window.removeEventListener('gp:action-estimate-hint-changed', onChange);
    };
  }, []);

  // P7 复验收口（R2）：同名不同 ID 的任务切换时，React 会复用同一组件实例，
  // useState(initial) 只在首次挂载取值 → 学习目标/关闭状态会被前一个任务带过去。
  // 这里在稳定 taskId 变化时**主动重新读取该任务的设置并清空本页态**，
  // 使每个任务看到自己的目标与开关；两个同名任务互不影响。
  useEffect(() => {
    const fresh: RecallSetting = taskId
      ? getRecallSetting(taskId)
      : { ...DEFAULT_RECALL_SETTING, ignoredRefs: [] };
    setLearningGoal(fresh.learningGoal);
    setMode(fresh.mode);
    setCadence(fresh.cadence);
    setLastShownAt(fresh.lastShownAt);
    setIgnoredRefs(fresh.ignoredRefs);
    setIgnored(false);
    setRecalled(false);
    setManualOpen(false);
    setShowSource(false);
    setSavedDraftId(null);
    setInlineDraftOpen(false);
    setConfirmedActionId(null);
    setAdoptState('idle');
    shownRecorded.current = null;
  }, [taskId]);

  // P5：把证据集里「用户选中且仍然有效」的条目取回来做召回候选。
  // 读不到就静默退化为只有复盘候选（证据集不是召回的前提条件）。
  //
  // P5 收口（复验退回）：**必须跟着权威代次重读**。
  // 早先依赖数组是空的（只在挂载时读一次），于是擦除在主进程收敛、代次已推进、
  // 条目已被判失效之后，只要用户没离开本页，卡片就还在展示已擦除的复盘摘录。
  // 现在把 version 放进依赖：kernel-context 轮询 generation 变化会 setVersion，
  // 这里随之重读证据集，失效条目当场从候选池消失（另一条有效证据仍然留着）。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const sets = await listEvidenceSets();
        if (cancelled) return;
        const inputs: EvidenceRecallInput[] = [];
        for (const s of sets) {
          for (const it of s.items) {
            if (it.state !== 'live') continue;
            if (!s.set.items.find((x) => x.item_id === it.item_id)?.selected) continue;
            inputs.push({
              itemId: it.item_id,
              practiceId: it.practice_id,
              capabilityGap: it.capability_gap,
              applicableContext: it.applicable_context,
              practiceResult: it.practice_result,
              practiceStatus: it.practice_status,
              unitTitle: it.unit_title,
              actionTitle: it.action_title,
              actionCompletedAt: it.action_completed_at,
              reflectionExcerpt: it.reflection_excerpt,
              confirmedAt: it.confirmed_at,
            });
          }
        }
        setEvidenceInputs(inputs);
      } catch {
        if (!cancelled) setEvidenceInputs([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [version]);

  const match = useMemo(() => {
    const reflections = kernel.queryContext({ type: 'reflection', status: 'active' });
    const candidates: ExperienceCandidate[] = [];
    for (const r of reflections) {
      const o = r as Record<string, unknown>;
      const actionRef = typeof o.action_ref_id === 'string' ? o.action_ref_id : null;
      if (!actionRef) continue;
      // 来源仍有效：行动存在且 active（被撤销/擦除并收敛后不再进入候选）
      const action = kernel.readContext(actionRef);
      if (!action || action.status !== 'active') continue;
      const ao = action as Record<string, unknown>;
      const content = typeof o.content === 'string' ? o.content.trim() : '';
      if (!content) continue;
      candidates.push({
        reflectionId: r.id,
        content,
        createdAt: String(o.created_at ?? ''),
        actionId: actionRef,
        actionTitle: objectTitle(ao),
        actionDetail: typeof ao.detail === 'string' ? ao.detail : '',
        actionNote: typeof ao.result_note === 'string' && ao.result_note ? ao.result_note : null,
        actionCompletedAt: typeof ao.completed_at === 'string' ? ao.completed_at : null,
        // T1：只读本机排期层里这条来源行动的真实结算耗时；没结算就是 null
        timeReference: timeReferenceFor(actionRef) ?? undefined,
      });
    }
    // P5：证据集条目也是候选。这里只做形状转换——
    // 「还有效吗」由主进程解析后给出的 state 决定，界面不自己判。
    const evidence = evidenceCandidates(evidenceInputs);
    const pool = [...candidates, ...evidence];
    if (pool.length === 0) return null;
    return matchExperienceForTask(
      {
        taskTitle,
        taskDetail,
        learningGoal: learningGoal.trim() || undefined,
        // 忽略按引用记账：被忽略的那一条不再出现，换一条仍会出现
        excludedRefIds: ignoredRefs,
      },
      pool,
    );
  }, [kernel, version, taskTitle, taskDetail, learningGoal, evidenceInputs, ignoredRefs, scheduleTick]);

  function updateGoal(value: string) {
    setLearningGoal(value);
    if (taskId) patchRecallSetting(taskId, { learningGoal: value });
  }

  function updateMode(next: RecallMode) {
    setMode(next);
    if (taskId) patchRecallSetting(taskId, { mode: next });
    // 切模式一律收起手动展开：点「关闭带回」后卡片必须当场消失。
    // 只在切回 auto 时清，会让「关闭」看起来没生效（卡片还留在原地）。
    setManualOpen(false);
  }

  function updateCadence(next: RecallCadence) {
    setCadence(next);
    if (taskId) patchRecallSetting(taskId, { cadence: next });
  }

  function lowerFrequency() {
    const next = lowerCadence(cadence);
    if (next === cadence) return;
    updateCadence(next);
  }

  function ignoreThisRecall() {
    setIgnored(true);
    if (!taskId) return;
    // 按引用记下这一条：同一任务下换一条经验仍会出现
    markRecallIgnored(taskId, match?.refId ?? '');
    setIgnoredRefs((prev) => (prev.includes(match?.refId ?? '') ? prev : [...prev, match?.refId ?? '']));
  }

  // 学习目标输入：无匹配时也保留（P7「无足够证据仍可编辑目标、手动继续」）。
  // 用独立 test-id，不占用 gp-experience-recall，保持「无匹配保持安静」既有断言。
  const goalInput = (
    <div style={{ marginTop: 8 }}>
      <input
        value={learningGoal}
        onChange={(e) => updateGoal(e.target.value)}
        placeholder="本次想提升什么？（学习目标，可选）"
        aria-label="学习目标"
        id="gp-experience-goal"
        data-testid="gp-recall-goal"
        style={{
          width: '100%', boxSizing: 'border-box', fontSize: 'var(--font-size-caption)',
          padding: '4px 8px', border: '1px solid var(--color-divider)',
          borderRadius: 'var(--radius-input)', background: 'transparent', color: 'var(--color-text)',
        }}
      />
    </div>
  );

  // P5：时机与频率由用户定。频率下拉 + 「调低频率」一键降档，
  // 两者写的是同一个 cadence，界面只反映设置，不自己猜「该不该提」。
  const cadenceControl = taskId ? (
    <div style={{ marginTop: 8, display: 'flex', gap: 'var(--spacing-sm)', alignItems: 'center', flexWrap: 'wrap' }}>
      <label
        htmlFor="gp-recall-cadence"
        style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}
      >
        提醒频率
      </label>
      <select
        id="gp-recall-cadence"
        data-testid="gp-recall-cadence"
        value={cadence}
        onChange={(e) => updateCadence(e.target.value as RecallCadence)}
        style={{
          fontSize: 'var(--font-size-caption)', padding: '2px 6px',
          border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-input)',
          background: 'transparent', color: 'var(--color-text)',
        }}
      >
        <option value="every">{CADENCE_LABEL.every}</option>
        <option value="daily">{CADENCE_LABEL.daily}</option>
        <option value="weekly">{CADENCE_LABEL.weekly}</option>
      </select>
      <button
        type="button"
        style={BTN}
        onClick={lowerFrequency}
        disabled={cadence === 'weekly'}
        data-testid="gp-recall-lower-cadence"
      >
        调低频率
      </button>
    </div>
  ) : null;

  // 自动召回关闭且未显式打开：只留任务级开关 + 学习目标输入（不展示来源正文）。
  // P5：频率也是「要不要现在提」的一部分——每天/每周最多一次时，
  // 今天已经提过就安静待着，用户仍可用「查看本次召回」手动打开。
  const autoVisible = mode === 'auto' && !ignored && shouldRecallNow({
    mode,
    learningGoal,
    cadence,
    lastShownAt,
    ignoredRefs,
  });
  const visible = autoVisible || manualOpen;

  // 真的把卡片展示出来时才记一次「提过了」——用引用+日期做去重键，
  // 避免同一张卡片因重渲染被反复写入（那会让「每天一次」变成永不出现）。
  useEffect(() => {
    if (!taskId || !match || !autoVisible) return;
    const stamp = `${match.refId}@${new Date().toDateString()}`;
    if (shownRecorded.current === stamp) return;
    shownRecorded.current = stamp;
    markRecallShown(taskId);
    setLastShownAt(new Date().toISOString());
  }, [taskId, match, autoVisible]);

  useEffect(() => {
    if (!confirmedActionId) return;
    // effect 在确认回执提交后运行，避免 rAF 早于 React 提交而展开一个已被替换的 details。
    const recall = document.getElementById('gp-experience-recall');
    const details = recall?.closest('details');
    if (details) details.open = true;
    recall?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [confirmedActionId]);

  if (!match || !visible) {
    return (
      <div data-testid="gp-recall-standalone" style={{ margin: 'var(--spacing-sm) 0' }}>
        {goalInput}
        {cadenceControl}
        {taskId && match ? (
          <button type="button" style={BTN} onClick={() => setManualOpen(true)} data-testid="gp-recall-open-closed">
            {mode === 'off' ? '已关闭带回 — 查看本次召回' : '查看本次召回'}
          </button>
        ) : null}
        {taskId && mode === 'auto' && match ? (
          <button type="button" style={BTN} onClick={() => updateMode('off')} data-testid="gp-recall-close-auto">
            关闭带回
          </button>
        ) : null}
      </div>
    );
  }

  const cand = match.candidate;
  // 建议与采纳同源；建议已不含旧复盘正文/旧行动标题/匹配词。
  const suggestedStep = match.suggestedStep;
  // T1：真实耗时参考的展示文案。来源行动被撤销/擦除后已不在候选池，这里自然为空。
  const timeLine = describeTimeReference(match.timeReference);
  // 采纳过的时长要在重新打开时也能读回（本机默认值，不是排期）
  const savedHint = getEstimateHint(taskId ?? cand.actionId);
  const effectiveHint = hintApplied ?? savedHint;

  async function adoptAsDraft(trigger: HTMLButtonElement) {
    if (adoptState === 'adopting') return;
    adoptTriggerRef.current = trigger;
    setAdoptState('adopting');
    setAdoptError(null);
    setConfirmedActionId(null);
    const title = suggestedStep.slice(0, 200);
    let savedId: string | undefined;
    try {
      if (experimentalFileStorage) {
        // file 模式：走既有草稿区，用户随后在 ActionDraftBanner「重试保存」确认。
        // P7 复验 R4：采纳时把来源行动 ID 固化到**草稿身份**（source_action_ref），
        // 用户随后改写标题不会弄丢依赖；主进程提交时按此字段复核，显式「独立保存」才解除。
        const saved = await saveActionDraft({ title, sourceActionRef: cand.actionId });
        if (!saved) throw new Error('draft-save-failed');
        savedId = saved.draftId;
        setSavedDraftId(saved.draftId);
        setInlineDraftOpen(true);
        await rehydrateSession();
      } else {
        // legacy 模式：走既有提案 → 确认门，确认后才创建行动
        kernel.proposeChange({
          object_type: 'action',
          proposed_object: {
            type: 'action',
            title,
            action_status: 'pending',
            source: 'ai-proposal',
            execution_mode: 'self',
          },
          rationale: `来自一条已验证的旧经验，用于当前安排「${taskTitle}」（出处见召回卡片）`,
          impact: 'low',
          triggered_by: cand.actionId,
        });
      }
      setAdoptState('adopted');
      onAdopted?.(trigger, savedId);
    } catch {
      setAdoptState('idle');
      setAdoptError('放入草稿失败，请重试。（ERR_DRAFT_SAVE_FAILED）');
    }
  }

  return (
    <div
      id="gp-experience-recall"
      data-testid="gp-experience-recall"
      style={{
        margin: 'var(--spacing-sm) 0 var(--spacing-md)',
        padding: 'var(--spacing-sm) var(--spacing-md)',
        border: '1px solid var(--color-divider)',
        borderLeft: '3px solid var(--color-accent, var(--color-divider))',
        borderRadius: 'var(--radius-input)',
        background: 'var(--color-surface-raised, transparent)',
      }}
    >
      {/* 为什么现在出现 */}
      <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', marginBottom: 4 }}>
        为什么现在出现：{match.reason}
      </div>

      {/* 经验正文（原位展示，不复制进草稿） */}
      <div style={{ fontSize: 'var(--font-size-body, 14px)', color: 'var(--color-text)', marginBottom: 4 }}>
        {cand.content}
      </div>

      {/* 可选下一步（安全泛称 + 稳定出处引用，不含正文） */}
      <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text)', marginBottom: 6 }}>
        可选下一步：{match.suggestedStep}
      </div>

      {/* 出处摘要 + 打开原行动记录 */}
      <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', marginBottom: 6 }}>
        来自行动「{cand.actionTitle}」 · {cand.actionCompletedAt ? timeAgo(cand.actionCompletedAt) : timeAgo(cand.createdAt)}
      </div>

      {/* T1：真实耗时参考。只有来源行动真的结算过才出现；没计时就整块不渲染，
          绝不显示 0 分钟或"约多久"之类的猜测。 */}
      {timeLine ? (
        <div
          data-testid="gp-experience-time-reference"
          data-actual-minutes={match.timeReference?.actual_minutes ?? ''}
          style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text)', marginBottom: 6, display: 'flex', gap: 'var(--spacing-sm)', flexWrap: 'wrap', alignItems: 'center' }}
        >
          <span>{timeLine}</span>
          <button
            type="button"
            style={BTN}
            data-testid="gp-experience-adopt-time"
            onClick={() => {
              const minutes = match.timeReference?.actual_minutes;
              if (minutes == null) return;
              // 只把「下次按这个时长排」写成本机默认值；不改行动、不改已有排期、不外发。
              const ok = setEstimateHint(taskId ?? cand.actionId, minutes, cand.actionId || null, minutes);
              // 写进去的是排期下限（最短 5 分钟），回执必须显示真实写入值，不能沿用原始耗时。
              setHintApplied(ok ? getEstimateHint(taskId ?? cand.actionId) : null);
            }}
          >
            {effectiveHint != null ? '已记为下次默认' : '下次按这个时长排'}
          </button>
          {effectiveHint != null ? (
            <span style={{ color: 'var(--color-text-muted)' }}>
              下次给这件事排期时默认 {formatMinutes(effectiveHint)}；已有的排期不会跟着改。
            </span>
          ) : null}
          {/* 真实耗时低于排期粒度时，两个数字都要说清楚：原始值不改，排期按最短粒度安排。 */}
          {match.timeReference && match.timeReference.actual_minutes < MIN_ESTIMATED_MINUTES ? (
            <span
              data-testid="gp-experience-floor-note"
              style={{ color: 'var(--color-text-muted)' }}
            >
              上次实际用了 {match.timeReference.actual_minutes} 分钟；排期最短 {MIN_ESTIMATED_MINUTES} 分钟，因此下次按 {MIN_ESTIMATED_MINUTES} 分钟安排，历史实际用时保持 {match.timeReference.actual_minutes} 分钟不变。
            </span>
          ) : null}
        </div>
      ) : null}

      <div style={{ display: 'flex', gap: 'var(--spacing-sm)', flexWrap: 'wrap', alignItems: 'center' }}>
        {!recalled ? (
          <button type="button" style={BTN} onClick={() => { setRecalled(true); setIgnored(false); }} id="gp-experience-reference" data-testid="gp-experience-reference">
            参考
          </button>
        ) : (
          <button type="button" style={BTN} onClick={() => setRecalled(false)} id="gp-experience-reference" data-testid="gp-experience-reference">
            取消参考
          </button>
        )}
        <button type="button" style={BTN} onClick={ignoreThisRecall} id="gp-experience-ignore" data-testid="gp-experience-ignore">
          忽略
        </button>
        <button
          type="button"
          style={BTN}
          onClick={(e) => {
            if (adoptState === 'adopted' && savedDraftId) {
              adoptTriggerRef.current = e.currentTarget;
              setInlineDraftOpen(true);
            } else if (adoptState === 'adopted') {
              onAdopted?.(e.currentTarget);
            } else {
              void adoptAsDraft(e.currentTarget);
            }
          }}
          disabled={adoptState === 'adopting'}
          id="gp-experience-adopt"
          data-testid="gp-experience-adopt"
        >
          {adoptState === 'adopting' ? '加入草稿中…' : adoptState === 'adopted' && savedDraftId ? '继续草稿' : adoptState === 'adopted' ? '打开草稿' : '参考这条'}
        </button>
        <button type="button" style={BTN} onClick={() => setShowSource((v) => !v)} id="gp-experience-source" data-testid="gp-experience-source">
          {showSource ? '收起源' : '查看出处'}
        </button>
        {taskId ? (
          mode === 'auto' ? (
            <button type="button" style={BTN} onClick={() => updateMode('off')} data-testid="gp-recall-close-auto">
              关闭带回
            </button>
          ) : (
            <button type="button" style={BTN} onClick={() => updateMode('auto')} data-testid="gp-recall-auto-on">
              下次打开时带回
            </button>
          )
        ) : null}
      </div>

      {experimentalFileStorage && savedDraftId && inlineDraftOpen ? (
        <ActionDraftBanner
          variant="inline"
          open
          draftId={savedDraftId}
          onClose={() => {
            setInlineDraftOpen(false);
            requestAnimationFrame(() => adoptTriggerRef.current?.focus());
          }}
          onConfirmed={(actionId) => {
            setConfirmedActionId(actionId);
            if (actionId) onActionConfirmed?.(actionId);
            setSavedDraftId(null);
            setInlineDraftOpen(false);
            setAdoptState('idle');
          }}
          onDiscarded={() => {
            setSavedDraftId(null);
            setInlineDraftOpen(false);
            setAdoptState('idle');
          }}
        />
      ) : null}

      {recalled ? (
        <div role="status" style={{ marginTop: 6, fontSize: 'var(--font-size-caption)', color: 'var(--color-text)' }}>
          已参考一条旧经验——出处见上方行动卡片，原文由你主动打开。
        </div>
      ) : null}

      {adoptState === 'adopted' ? (
        <div role="status" style={{ marginTop: 6, fontSize: 'var(--font-size-caption)', color: 'var(--color-text)' }}>
          已加入草稿。你可以在当前位置修改，确认后才会创建行动。
        </div>
      ) : null}
      {confirmedActionId ? (
        <div role="status" data-testid="gp-experience-confirmed-action" data-action-id={confirmedActionId} style={{ marginTop: 6, fontSize: 'var(--font-size-caption)', color: 'var(--color-text)' }}>
          已创建行动；它保留了对这条经验来源行动的引用。实际帮助留待行动结果与你的复盘判断。
        </div>
      ) : null}
      {adoptError ? (
        <div role="alert" style={{ marginTop: 6, fontSize: 'var(--font-size-caption)', color: 'var(--color-danger, #b42318)' }}>
          {adoptError}
        </div>
      ) : null}

      {showSource ? (
        <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px dashed var(--color-divider)', fontSize: 'var(--font-size-caption)', color: 'var(--color-text)' }}>
          <div>出处行动：{cand.actionTitle}</div>
          {cand.actionDetail ? <div>说明：{cand.actionDetail}</div> : null}
          {cand.actionNote ? <div>当时留下：{cand.actionNote}</div> : null}
          <div style={{ color: 'var(--color-text-muted)' }}>复盘时间：{cand.createdAt ? new Date(cand.createdAt).toLocaleString('zh-CN') : '—'}</div>
        </div>
      ) : null}

      {goalInput}
      {cadenceControl}
    </div>
  );
}
