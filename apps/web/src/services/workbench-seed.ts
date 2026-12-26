/**
 * 从「一条 AI 回复」推工作台草稿：**先把反问挑出来，不要把反问当步骤**。
 *
 * 背景（真实事故）：用户说「帮我生成一个写小说的工作台」，模型把「工作台」理解成了
 * 书桌，回了一串反问——「硬件配置：您需要什么样的电脑或平板？」「软件应用：您打算
 * 使用哪些软件来写作？」。旧逻辑 `parseActionSteps(content)` 只认列表符号，于是这四
 * 个反问被原样搬进「这次要推进的步骤」，标题栏也被填成整段回复的第一行。
 * 结果是一个人对着四个问句点「创建并打开工作台」。
 *
 * 这里的判据只有两条，宁可漏判也不误判：
 *   1. 以问号结尾；
 *   2. 含明确的征询句式（您需要 / 你打算 / 是否 / 要不要 …）。
 * 全部候选都是反问时，退回用**用户自己那句话**当唯一一步，并标记 askedBack，
 * 由界面直说「这条回复是在问你问题」，而不是假装它已经是计划。
 *
 * 纯函数，不碰 React、不碰存储——可以单独跑测试。
 */
import { parseActionSteps } from './plan-parse';

export interface WorkbenchSeedStep {
  text: string;
  /** true = 取自模型回复；false = 退回用户原话 */
  fromModel: boolean;
}

export interface WorkbenchSeedDraft {
  title: string;
  steps: WorkbenchSeedStep[];
  /** 模型这条回复在反问，没有可执行步骤 */
  askedBack: boolean;
}

const TITLE_CAP = 48;
const QUESTION_TAIL = /[?？]\s*$/;
const QUESTION_ASK = /(您|你)\s*(需要|打算|希望|想要|是否|要不要|有没有|准备)|是否需要|要不要|是不是|能否告诉我/;

function plain(text: string): string {
  return (text ?? '')
    .replace(/^[\s>#*\-•·\d.、)]+/, '')
    .replace(/\*\*|__|`/g, '')
    .trim();
}

function firstLine(text: string): string {
  const lines = (text ?? '').split('\n').map(plain).filter(Boolean);
  return lines[0] ?? '';
}

/** 这条文字是不是在向用户提问（而不是一件要做的事） */
export function isClarifyingQuestion(text: string): boolean {
  const t = plain(text);
  if (!t) return false;
  if (QUESTION_TAIL.test(t)) return true;
  // 征询句式只在短句上判定：长段落里的「你可以先…？」不算整条反问
  return t.length <= 90 && QUESTION_ASK.test(t);
}

export function buildSeedDraft(modelText: string, userText: string): WorkbenchSeedDraft {
  const parsed = parseActionSteps(modelText ?? '');
  const usable = parsed.filter((step) => !isClarifyingQuestion(step.title));
  const userLine = firstLine(userText).slice(0, TITLE_CAP);
  // 反问有两种形态：①列表项本身是问句（被解析出来，又被过滤掉）；
  // ②整条回复是散文式反问，根本没有列表（解析结果为空）——后者靠问号密度判断。
  const questionMarks = (modelText ?? '').match(/[?？]/g)?.length ?? 0;
  const askedBack = usable.length === 0 && (parsed.length > 0 || questionMarks >= 2);

  const steps: WorkbenchSeedStep[] = usable.length > 0
    ? usable.map((step) => ({ text: step.title, fromModel: true }))
    : [{ text: userLine || firstLine(modelText) || '新工作台', fromModel: false }];

  const title = (userLine || firstLine(modelText) || '新工作台').slice(0, TITLE_CAP);
  return { title, steps, askedBack };
}
