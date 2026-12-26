/**
 * Level 0 规则引擎 — 无模型时内核仍可运行的基础智能。
 *
 * 所有规则输出都是"候选"或"提醒"，不直接改写内核：
 *   - 检测结果以提案或通知形式呈现
 *   - 洞察候选必须过确认门
 *   - 不自动修改任何对象
 *
 * C2 语义纪律（M2C-C2-AUDIT）：
 *   - 逾期只来自用户手设的 due_date，绝不由 AI 猜测；
 *   - "停滞"只看关联对象的真实活动时间（行动更新/完成），不等于"几天没开应用"；
 *   - 每条 finding 带 facts（事实依据，全部来自对象数据）与 objectTitle，措辞只陈述事实+给候选，
 *     不写"你停滞了/你没坚持"这类对人的评价；
 *   - 引擎本身无状态、每次现算；"稍后/关闭/冷却"由独立的提醒状态层负责，不写进这里。
 *
 * 依据《内核规范 v0.5》第十章 + 开工文档铁律"Level 0 下内核必须可运行"。
 */
import type { Kernel } from '../kernel';

/** 一条事实依据（label/value 都来自对象数据，不是 AI 推断） */
export interface RuleFact {
  label: string;
  value: string;
}

/** 规则检测结果 */
export interface RuleFinding {
  ruleId: string;
  severity: 'info' | 'suggestion' | 'warning';
  message: string;
  /** 关联对象 ID */
  relatedObjectIds: string[];
  /** 是否建议生成 AI 提案（有模型时） */
  suggestProposal: boolean;
  /** 提案的对象类型（如果建议生成） */
  proposalObjectType?: string;
  /** 关联对象标题（让措辞落到具体事项） */
  objectTitle?: string;
  /** 事实依据：用户设的期限、超过天数、最近动作时间等 */
  facts?: RuleFact[];
}

const DAY_MS = 1000 * 60 * 60 * 24;

/** M/D 本地日期，避免 toISOString 的 UTC 偏移把日期显示错一天 */
function fmtDate(d: Date): string {
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function asRecord(o: unknown): Record<string, unknown> {
  return o as Record<string, unknown>;
}

/** 逾期行动检测：due_date 已过且未完成（due_date 只可能来自用户手设，见 schema 归一） */
export function detectOverdueActions(kernel: Kernel, now: Date = new Date()): RuleFinding[] {
  const actions = kernel.queryContext({ type: 'action', status: 'active' })
    .filter((a) => {
      const status = asRecord(a).action_status as string;
      return status === 'pending' || status === 'in-progress';
    });

  const findings: RuleFinding[] = [];
  for (const action of actions) {
    const rec = asRecord(action);
    const dueDate = rec.due_date as string | null;
    if (!dueDate) continue;
    const due = new Date(dueDate);
    if (Number.isNaN(due.getTime())) continue;
    if (due.getTime() >= now.getTime()) continue;

    const daysOverdue = Math.floor((now.getTime() - due.getTime()) / DAY_MS);
    const title = (rec.title as string) ?? '这件事';
    const facts: RuleFact[] = [
      { label: '你设的期限', value: fmtDate(due) },
      { label: '已超过', value: daysOverdue <= 0 ? '不到 1 天' : `${daysOverdue} 天` },
    ];
    findings.push({
      ruleId: 'overdue-action',
      severity: daysOverdue > 3 ? 'warning' : 'info',
      message: daysOverdue <= 0
        ? `你为「${title}」设的期限（${fmtDate(due)}）刚过。要不要现在推进一小步，或把期限改到更现实的时间？`
        : `你为「${title}」设的期限是 ${fmtDate(due)}，已过 ${daysOverdue} 天。要不要现在推进一小步，或改期？`,
      relatedObjectIds: [action.id],
      objectTitle: title,
      facts,
      suggestProposal: false,
    });
  }
  return findings;
}

/** 停滞目标检测：基于关联行动的真实活动，不看应用是否被打开 */
export function detectStaleGoals(kernel: Kernel, now: Date = new Date()): RuleFinding[] {
  const goals = kernel.queryContext({ type: 'goal', status: 'active' })
    .filter((g) => asRecord(g).goal_status === 'active');
  // 行动集合只查一次（避免在目标循环内 N+1 查询）
  const allActions = kernel.queryContext({ type: 'action', status: 'active' });

  const STALE_DAYS = 7;     // 7 天无实质进展
  const GRACE_DAYS = 2;     // 刚建的目标给 2 天宽限期，不第 0 天就催

  const findings: RuleFinding[] = [];
  for (const goal of goals) {
    const g = asRecord(goal);
    const title = (g.title as string) ?? '这个目标';
    const relatedActions = allActions.filter((a) => asRecord(a).parent_goal_id === goal.id);

    if (relatedActions.length === 0) {
      const createdAt = new Date(goal.created_at);
      const ageDays = Number.isNaN(createdAt.getTime())
        ? GRACE_DAYS
        : Math.floor((now.getTime() - createdAt.getTime()) / DAY_MS);
      if (ageDays < GRACE_DAYS) continue; // 宽限期内不提示
      findings.push({
        ruleId: 'stale-goal-no-actions',
        severity: 'suggestion',
        message: `「${title}」建于 ${fmtDate(createdAt)}，还没拆出具体行动。要不要先定一个最小的第一步？`,
        relatedObjectIds: [goal.id],
        objectTitle: title,
        facts: [{ label: '创建于', value: Number.isNaN(createdAt.getTime()) ? '—' : fmtDate(createdAt) }],
        suggestProposal: true,
        proposalObjectType: 'action',
      });
      continue;
    }

    // 近 7 天是否有"完成"的行动（真实进展信号）
    const recentCompleted = relatedActions.some((a) => {
      if (asRecord(a).action_status !== 'done') return false;
      const updatedAt = new Date(a.updated_at);
      return (now.getTime() - updatedAt.getTime()) / DAY_MS < STALE_DAYS;
    });

    if (recentCompleted) continue;

    // 最近一次动作（任何更新）的时间
    const lastUpdate = relatedActions.map((a) => a.updated_at).sort().pop();
    const lastDate = lastUpdate ? new Date(lastUpdate) : null;
    const idleDays = lastDate && !Number.isNaN(lastDate.getTime())
      ? Math.floor((now.getTime() - lastDate.getTime()) / DAY_MS)
      : STALE_DAYS;

    if (idleDays >= STALE_DAYS) {
      findings.push({
        ruleId: 'stale-goal-no-progress',
        severity: 'suggestion',
        message: `「${title}」最近一次动作是 ${lastDate ? fmtDate(lastDate) : '更早'}，之后 ${idleDays} 天没有新进展。是卡在了哪一步？`,
        relatedObjectIds: [goal.id],
        objectTitle: title,
        facts: [
          { label: '最近一次动作', value: lastDate ? fmtDate(lastDate) : '—' },
          { label: '间隔', value: `${idleDays} 天` },
        ],
        suggestProposal: false,
      });
    }
  }
  return findings;
}

/**
 * 模式识别：近期多次逾期 → 候选洞察（时间估算偏差）。
 * 只统计"当前逾期 + 近 30 天内晚于期限完成"，不翻陈年旧账；输出候选洞察供用户确认。
 */
export function detectRepeatedOverdue(kernel: Kernel, now: Date = new Date()): RuleFinding[] {
  const actions = kernel.queryContext({ type: 'action', status: 'active' });
  const overdueCount = actions.filter((a) => {
    const rec = asRecord(a);
    const dueDate = rec.due_date as string | null;
    const status = rec.action_status as string;
    return dueDate && status !== 'done' && status !== 'cancelled' && new Date(dueDate) < now;
  }).length;

  // 近 30 天内、晚于自己所设期限完成的行动
  const WINDOW_MS = 30 * DAY_MS;
  let recentlyLate = 0;
  for (const a of actions) {
    const rec = asRecord(a);
    if (rec.action_status !== 'done') continue;
    const dueDate = rec.due_date as string | null;
    const completedAt = rec.completed_at as string | null;
    if (!dueDate || !completedAt) continue;
    const done = new Date(completedAt);
    const due = new Date(dueDate);
    if (Number.isNaN(done.getTime()) || Number.isNaN(due.getTime())) continue;
    if (now.getTime() - done.getTime() <= WINDOW_MS && done.getTime() > due.getTime()) recentlyLate++;
  }

  const findings: RuleFinding[] = [];
  if (overdueCount + recentlyLate >= 3) {
    findings.push({
      ruleId: 'pattern-time-estimation',
      severity: 'suggestion',
      // 假设式提问，不是结论（宪法主张 3：AI 提供候选解释，不宣布事实）
      message: '最近有几件事比预想花得更久——是估算时偏乐观了，还是事情本身变了？两种都有可能。',
      relatedObjectIds: [],
      facts: [
        { label: '当前逾期', value: `${overdueCount} 件` },
        { label: '近 30 天晚于期限完成', value: `${recentlyLate} 件` },
      ],
      suggestProposal: true,
      proposalObjectType: 'insight',
    });
  }
  return findings;
}

/**
 * 承诺临期检测：截止日期在 2 天内。
 * 注意（C2 审计）：当前承诺向导不收集 commitment.deadline，真实数据里没有该字段，
 * 因此本规则现阶段不会触发，也不接入提醒 UI；待承诺补"可选期限"后再启用。函数保留。
 */
export function detectCommitmentsDueSoon(kernel: Kernel, now: Date = new Date()): RuleFinding[] {
  const commitments = kernel.queryContext({ type: 'commitment', status: 'active' })
    .filter((c) => asRecord(c).commitment_status === 'active');

  const findings: RuleFinding[] = [];
  const TWO_DAYS_MS = 2 * DAY_MS;

  for (const commitment of commitments) {
    const deadline = asRecord(commitment).deadline as string | null;
    if (!deadline) continue;
    const due = new Date(deadline);
    if (Number.isNaN(due.getTime())) continue;
    const timeLeft = due.getTime() - now.getTime();
    if (timeLeft > 0 && timeLeft < TWO_DAYS_MS) {
      const title = (asRecord(commitment).title as string) ?? '这个承诺';
      findings.push({
        ruleId: 'commitment-due-soon',
        severity: 'warning',
        message: `你承诺的「${title}」将在 ${fmtDate(due)} 到期。`,
        relatedObjectIds: [commitment.id],
        objectTitle: title,
        facts: [{ label: '承诺期限', value: fmtDate(due) }],
        suggestProposal: false,
      });
    }
  }
  return findings;
}

/** 长期未处理的开放问题（14 天） */
export function detectStaleQuestions(kernel: Kernel, now: Date = new Date()): RuleFinding[] {
  const questions = kernel.queryContext({ type: 'question', status: 'active' })
    .filter((q) => asRecord(q).question_status === 'open');

  const findings: RuleFinding[] = [];
  const STALE_DAYS = 14;

  for (const question of questions) {
    const created = new Date(question.created_at);
    if (Number.isNaN(created.getTime())) continue;
    const ageDays = (now.getTime() - created.getTime()) / DAY_MS;
    if (ageDays >= STALE_DAYS) {
      const raw = (asRecord(question).content as string) ?? '';
      const brief = raw.length > 18 ? `${raw.slice(0, 18)}…` : raw;
      findings.push({
        ruleId: 'stale-question',
        severity: 'info',
        message: brief
          ? `「${brief}」这个问题已经放了两周，要不要聊聊？`
          : '有一个问题已经放了两周了，要不要聊聊？',
        relatedObjectIds: [question.id],
        objectTitle: brief,
        facts: [
          { label: '提出于', value: fmtDate(created) },
          { label: '放置', value: `${Math.floor(ageDays)} 天` },
        ],
        suggestProposal: false,
      });
    }
  }
  return findings;
}

/**
 * 运行全部 Level 0 规则，返回所有检测结果。
 * commitment-due-soon 因无 deadline 数据现阶段恒为空（见该函数注释）。
 */
export function runAllRules(kernel: Kernel, now: Date = new Date()): RuleFinding[] {
  return [
    ...detectOverdueActions(kernel, now),
    ...detectStaleGoals(kernel, now),
    ...detectRepeatedOverdue(kernel, now),
    ...detectCommitmentsDueSoon(kernel, now),
    ...detectStaleQuestions(kernel, now),
  ];
}

/**
 * 基于规则生成候选提案（不直接写入，返回提案数据供 proposeChange 使用）。
 */
export function generateRuleBasedProposals(kernel: Kernel, now: Date = new Date()): Array<{
  object_type: 'action' | 'insight';
  proposed_object: Record<string, unknown>;
  rationale: string;
  impact: 'low' | 'medium';
  confidence: number;
}> {
  const findings = runAllRules(kernel, now);
  const proposals: Array<{
    object_type: 'action' | 'insight';
    proposed_object: Record<string, unknown>;
    rationale: string;
    impact: 'low' | 'medium';
    confidence: number;
  }> = [];

  for (const finding of findings) {
    if (!finding.suggestProposal || !finding.proposalObjectType) continue;

    if (finding.ruleId === 'stale-goal-no-actions' && finding.relatedObjectIds[0]) {
      const goal = kernel.readContext(finding.relatedObjectIds[0]);
      if (goal) {
        proposals.push({
          object_type: 'action',
          proposed_object: {
            title: '花 10 分钟想想第一步做什么',
            description: `为目标「${asRecord(goal).title}」拆解一个最小行动`,
            parent_goal_id: goal.id,
            action_status: 'pending',
          },
          rationale: finding.message,
          impact: 'low',
          confidence: 0.6,
        });
      }
    }

    if (finding.ruleId === 'pattern-time-estimation') {
      proposals.push({
        object_type: 'insight',
        proposed_object: {
          content: '（暂时假设）最近的事情常比预期花得更久——下次排计划时可以先试着多留一点余量，看看是否吻合。',
          insight_status: 'candidate',
        },
        rationale: '基于近期多个行动逾期或完成时间晚于预期的模式——这只是候选假设，等你确认',
        impact: 'medium',
        confidence: 0.65,
      });
    }
  }

  return proposals;
}
