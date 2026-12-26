/**
 * ContextBudget —— M2C·C1 上下文预算与"本次使用了哪些信息"回执。
 *
 * 对齐 0012（Context Package 最小必要）/0013（最小上下文，全量人生记忆不外借）：
 *   允许读取什么 → 实际读取了什么 → 为什么需要 → 是否含敏感 → 发本地还是云端 → 用完如何处理
 * 未确认的 H2/候选默认不进模型上下文；普通对话维持现状，机会/校准生成强制走最小包（C3/C4）。
 */

/** 允许进入一次模型调用的上下文类别（白名单，闭集） */
export type ContextCategory =
  | 'current_question' // 你本次说的问题
  | 'chosen_domain' // 你主动选择的生活领域
  | 'confirmed_direction' // 已确认的方向/目标
  | 'confirmed_commitment' // 已确认的阶段承诺
  | 'authorized_experience'; // 当次授权调用的相关经历/记录

export const ALLOWED_CATEGORIES: ContextCategory[] = [
  'current_question',
  'chosen_domain',
  'confirmed_direction',
  'confirmed_commitment',
  'authorized_experience',
];

export const CONTEXT_CATEGORY_LABELS: Record<ContextCategory, string> = {
  current_question: '你本次说的问题',
  chosen_domain: '你主动选择的生活领域',
  confirmed_direction: '你已确认的方向/目标',
  confirmed_commitment: '你已确认的阶段承诺',
  authorized_experience: '你当次授权调用的相关经历/记录',
};

export type RouteKind = 'local' | 'cloud' | 'rule';

/** 一条实际被使用的上下文记录 */
export interface UsedContextItem {
  category: ContextCategory;
  items: number;
  /** 最多给 2 条标题预览，便于用户核对，不含正文细节 */
  sample?: string[];
}

/** 六段来源链回执 */
export interface ContextUsage {
  /** 白名单：本次允许读哪些类别 */
  allowed: ContextCategory[];
  /** 实际用了哪些类别 + 条数 */
  used: UsedContextItem[];
  /** 为什么需要这些 */
  why: string;
  /** 是否包含用户标记/判定为敏感的内容 */
  containsSensitive: boolean;
  /** 发到哪里 */
  route: RouteKind;
  /** 用完如何处理 */
  disposal: string;
}

export const DEFAULT_DISPOSAL =
  '未确认的内容不会写入个人模型；只有你点“沉淀”并在确认门确认后才会长期保存。';

interface Countable {
  id?: string;
  title?: string;
  content?: string | null;
  insight_status?: string;
  status?: string;
}

/**
 * 过滤掉未确认内容：candidate/proposed 的认识/提案默认不进模型上下文。
 * 只放行 confirmed（或无状态字段的普通已存在记录，由调用方保证其已确认）。
 */
export function filterConfirmedOnly<T extends Countable>(items: T[]): T[] {
  return items.filter((it) => {
    const s = it.insight_status;
    if (s !== undefined) return s === 'confirmed';
    // 没有 insight_status 的对象（如 active goal/action）不在此函数判断范围，默认保留；
    // 显式 proposed 的对象同样剔除。
    if (it.status === 'proposed') return false;
    return true;
  });
}

export interface MinimalContextInput {
  currentQuestion?: string;
  chosenDomains?: string[];
  confirmedDirections?: Countable[];
  confirmedCommitments?: Countable[];
  authorizedExperiences?: Countable[];
}

/** 组装最小上下文包：只取白名单内、非空、已确认的内容（C3/C4 强制使用） */
export function buildContextPackage(input: MinimalContextInput) {
  const pkg: Partial<Record<ContextCategory, Countable[] | string[]>> = {};
  if (input.currentQuestion?.trim()) pkg.current_question = [input.currentQuestion.trim()];
  if (input.chosenDomains?.length) pkg.chosen_domain = input.chosenDomains.filter(Boolean);
  const dirs = filterConfirmedOnly(input.confirmedDirections ?? []);
  if (dirs.length) pkg.confirmed_direction = dirs;
  const commits = filterConfirmedOnly(input.confirmedCommitments ?? []);
  if (commits.length) pkg.confirmed_commitment = commits;
  const exps = filterConfirmedOnly(input.authorizedExperiences ?? []);
  if (exps.length) pkg.authorized_experience = exps;
  return pkg;
}

function makeUsed(category: ContextCategory, items: (Countable | string)[]): UsedContextItem {
  const sample = items
    .filter(Boolean)
    .map((x) => (typeof x === 'string' ? x : x.title ?? x.content ?? ''))
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 2)
    .map((s) => s.slice(0, 24));
  return { category, items: items.length, sample };
}

export interface BuildUsageOptions {
  why?: string;
  containsSensitive?: boolean;
  now?: Date;
}

/** 由最小上下文包 + 实际路由生成六段回执 */
export function buildContextUsage(
  pkg: Partial<Record<ContextCategory, Countable[] | string[]>>,
  route: RouteKind,
  opts: BuildUsageOptions = {},
): ContextUsage {
  const used: UsedContextItem[] = [];
  (Object.keys(pkg) as ContextCategory[]).forEach((cat) => {
    const arr = pkg[cat];
    if (arr && arr.length) used.push(makeUsed(cat, arr));
  });
  return {
    allowed: [...ALLOWED_CATEGORIES],
    used,
    why: opts.why ?? '用于让回应贴合你当前的问题与已确认的处境；未确认内容不参与。',
    containsSensitive: opts.containsSensitive ?? false,
    route,
    disposal: DEFAULT_DISPOSAL,
  };
}

/** AssembledContext 的轻量形状（避免在此硬依赖 kernel 包类型） */
export interface AssembledLike {
  activeGoals?: Countable[];
  pendingActions?: Countable[];
  recentCompletedActions?: Countable[];
  recentReflections?: Countable[];
  confirmedInsights?: Countable[];
  openQuestions?: Countable[];
}

/**
 * 普通对话的回执：把 assembleContext 的各段映射到白名单类别并计数。
 * 已确认洞察经 filterConfirmedOnly 再保险一次；待确认提案不进。
 */
export function buildDialogueUsage(
  assembled: AssembledLike,
  route: RouteKind,
  currentQuestion?: string,
): ContextUsage {
  const clean = <T extends Countable>(arr: T[] | undefined): T[] =>
    (arr ?? []).filter((x): x is T => !!x && typeof x === 'object');
  const directions = filterConfirmedOnly(clean(assembled.activeGoals));
  const experiences = [
    ...clean(assembled.pendingActions),
    ...clean(assembled.recentCompletedActions),
    ...clean(assembled.recentReflections),
    ...filterConfirmedOnly(clean(assembled.confirmedInsights)),
    ...clean(assembled.openQuestions),
  ];
  return buildContextUsage(
    buildContextPackage({
      currentQuestion,
      confirmedDirections: directions,
      authorizedExperiences: experiences,
    }),
    route,
    { why: '用于让对话贴合你当前的目标、待办与近期记录；待确认的认识不参与。' },
  );
}

/** 把回执渲染成用户可读的多行（"本次使用了哪些信息"入口） */
export function formatContextReceipt(usage: ContextUsage): string[] {
  const routeText =
    usage.route === 'cloud' ? '发送到云端模型' : usage.route === 'local' ? '本机模型处理，不联网' : '本地规则处理，不联网';
  const lines: string[] = [];
  if (usage.used.length === 0) {
    lines.push('本次只使用了你刚输入的这句话，没有读取其它个人记录。');
  } else {
    for (const u of usage.used) {
      const label = CONTEXT_CATEGORY_LABELS[u.category];
      lines.push(`${label}：${u.items} 条${u.sample && u.sample.length ? `（如：${u.sample.join('、')}）` : ''}`);
    }
  }
  lines.push(`去向：${routeText}${usage.containsSensitive ? '；本次含你标记的敏感内容' : ''}`);
  lines.push(`之后：${usage.disposal}`);
  return lines;
}
