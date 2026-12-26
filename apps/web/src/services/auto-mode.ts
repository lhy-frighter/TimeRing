/**
 * auto-mode — 对话模式的本地规则预判（M2A 反馈④）。
 *
 * 设计要点（对应产品红线）：
 * - "自动判断"不依赖模型：Level 0（无模型）也必须能走，因此用本地关键词规则，不联网、不异步、纯函数可单测。
 * - 只决定"这一轮更适合哪种协助策略"，不做任何人格/价值观/成长阶段推断（0011 增量 C 的边界）。
 * - 入口意图（此刻页三入口 / 空状态意图）作为软先验：用户文本出现明确信号时可以覆盖先验，没有信号时沿用先验。
 * - 输出永远是 5 个具体模式之一，供 model-gateway 的 buildSystemPrompt 使用；不存在 'auto' 提示词。
 */
import type { DialogueMode } from './dialogue';

/** 用户可在 ··· 中选择的档位：auto 或具体模式 */
export type ModeSelection = 'auto' | DialogueMode;

/** 同分时的稳定优先级：越具体的协助越靠前，organize 是安全兜底 */
const TIE_PRIORITY: DialogueMode[] = ['action', 'decide', 'review', 'reflect', 'organize'];

/** 入口/意图软先验的权重：恰好 1，等于一个关键词命中，明确文本可覆盖 */
const SEED_WEIGHT = 1;

interface KeywordGroup {
  mode: DialogueMode;
  /** 命中即累加（按出现次数）的中文/英文信号词 */
  words: string[];
}

const KEYWORD_GROUPS: KeywordGroup[] = [
  {
    mode: 'action',
    words: [
      '第一步', '下一步', '步骤', '怎么做', '怎么开始', '如何开始', '行动', '执行', '待办',
      '任务', '计划', '安排', '拆解', '拆成', '拆一个', '马上', '立刻', '今天', '明天',
      '本周内', '截止', 'deadline', '先做', '动手', '落实', '推进',
    ],
  },
  {
    mode: 'decide',
    words: [
      '目标', '想要', '想达成', '希望', '愿望', '要不要', '该不该', '是否',
      '选择', '怎么选', '哪个更', '决定', '纠结', '方向', '意义', '值得吗', '值不值',
      '愿景', '初衷', '为什么重要',
    ],
  },
  {
    mode: 'review',
    words: [
      '复盘', '回顾', '总结一下', '上次', '这周', '上周', '这阵子', '结果', '做到了',
      '没做到', '原本以为', '实际', '经历了', '教训', '收获', '哪里做得',
    ],
  },
  {
    mode: 'reflect',
    words: [
      '本质', '前提', '假设', '凭什么', '一定吗', '真的吗', '反面', '换个角度', '另一个角度',
      '观念', '信念', '价值观', '质疑', '悖论', '深层', '到底为什么', '是否成立', '思辨',
    ],
  },
  {
    mode: 'organize',
    words: [
      '好乱', '很乱', '一团', '一堆', '好多事', '很多事', '头绪', '不知道从哪', '不知道从哪里',
      '理一理', '梳理', '乱糟糟', '心烦', '焦虑', '说不清', '先说说', '没头绪',
    ],
  },
];

/** 统计 word 在 text 中出现的次数（大小写不敏感，仅处理字符串包含，不做分词） */
function countOccurrences(text: string, word: string): number {
  if (!word) return 0;
  const haystack = text.toLowerCase();
  const needle = word.toLowerCase();
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

/**
 * 预判一轮文本更适合的对话模式。
 * @param text 用户本轮输入
 * @param seed 入口/意图软先验（此刻页入口、空状态意图），可空
 * @returns 5 个具体模式之一
 */
export function guessMode(text: string, seed?: DialogueMode | null): DialogueMode {
  const scores: Record<DialogueMode, number> = {
    organize: 0, decide: 0, action: 0, review: 0, reflect: 0,
  };
  if (seed) scores[seed] += SEED_WEIGHT;

  const normalized = (text ?? '').trim();
  for (const group of KEYWORD_GROUPS) {
    for (const word of group.words) {
      scores[group.mode] += countOccurrences(normalized, word);
    }
  }

  // 取最高分；同分时按 TIE_PRIORITY 稳定选择
  let best: DialogueMode = 'organize';
  let bestScore = -1;
  for (const mode of TIE_PRIORITY) {
    if (scores[mode] > bestScore) {
      bestScore = scores[mode];
      best = mode;
    }
  }
  // 无任何信号（也没有先验）时安全兜底为梳理
  return bestScore <= 0 ? 'organize' : best;
}

/** 空状态的三个"用户意图"入口——以用户语言命名，内部映射到具体模式作为软先验 */
export interface IntentChip {
  /** 作为软先验的模式 */
  seed: DialogueMode;
  /** 按钮文案（用户意图，不是系统模式名） */
  label: string;
  /** 副标题/占位提示 */
  hint: string;
}

export const INTENT_CHIPS: IntentChip[] = [
  { seed: 'organize', label: '记录一下', hint: '只是先说出来，不着急下结论' },
  { seed: 'decide', label: '一起想想', hint: '把一个模糊的想法慢慢想清楚' },
  { seed: 'action', label: '推进一件事', hint: '找到现在能迈出的最小一步' },
];

/** 各模式在回答上方的"正在做什么"状态短语（平等、不替用户定性） */
export const MODE_STATUS: Record<DialogueMode, string> = {
  organize: '正在和你一起梳理',
  decide: '正在帮你把目标想清楚',
  action: '正在和你拆解下一步',
  review: '正在和你一起复盘',
  reflect: '正在和你深入思辨',
};

/** 空对话中心语料：随当前对话方式（手动选择优先，其次意图软先验 seed，最后 auto）切换 */
export const EMPTY_COPY: Record<ModeSelection, { title: string; body: string }> = {
  auto: {
    title: '现在有什么在你心里？',
    body: '可以是一件必须完成的事、一个模糊想法，也可以只是想先记录下来。你先说，我来判断现在更适合梳理、想清楚还是拆成行动。',
  },
  organize: {
    title: '先把它说出来就好',
    body: '不用急着理清顺序，也不用现在就下结论。把脑子里那团东西原样倒出来，我陪你一点点理顺。',
  },
  decide: {
    title: '是哪个决定还悬着？',
    body: '说说你正在权衡的事、在意的点和拿不准的地方。我们一起看清选项和背后的前提，不催你马上选。',
  },
  action: {
    title: '这件事，先迈哪一小步？',
    body: '告诉我你想推进什么，哪怕还很笼统。我会帮你找到今天就能动手、小到不会卡住的第一步。',
  },
  review: {
    title: '回头看看刚发生的这件事',
    body: '说说实际发生了什么、和预想哪里一样、哪里不一样。不急着评价，我们一起提炼能带走的东西。',
  },
  reflect: {
    title: '是哪个念头还没想透？',
    body: '把反复冒出来的问题、假设或纠结放进来。我会换着角度陪你追问前提、看看反面，不急着给标准答案。',
  },
};

/** ··· 手动菜单：auto + 5 个具体模式，文案用用户语言 */
export const MODE_MENU: Array<{ value: ModeSelection; label: string }> = [
  { value: 'auto', label: '自动判断（推荐）' },
  { value: 'organize', label: '帮我梳理' },
  { value: 'decide', label: '一起把目标想清楚' },
  { value: 'action', label: '拆成下一步' },
  { value: 'review', label: '做一次复盘' },
  { value: 'reflect', label: '深入思辨' },
];

/** 思辨模式下回答旁的轻量追问模板（固定话术再发一轮，仍走 reflect） */
export const REFLECT_FOLLOWUPS: Array<{ label: string; prompt: string }> = [
  { label: '换个角度', prompt: '换一个和刚才不同的角度，再看看这件事。' },
  { label: '追问前提', prompt: '刚才的判断里，有哪些没有说出来的前提？这些前提一定成立吗？' },
  { label: '看看反面', prompt: '如果站到相反的立场，会提出什么有道理的反驳？' },
];
