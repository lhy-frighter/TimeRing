/**
 * markdown — 对话气泡用的极简、安全 Markdown 解析（纯函数，无 React、无 HTML 字符串）。
 *
 * 为什么手写而不是引库：
 * - 只需要 AI 回复里实际出现的子集：标题、有序/无序列表、段落换行、**加粗**、`行内代码`；
 * - 输出结构化 token，由 React 渲染，文本节点天然被转义，**不使用 dangerouslySetInnerHTML**，从根上杜绝注入；
 * - 零新依赖、不增体积（对齐自用期 bundle 约束）。未覆盖的语法（表格/链接/引用等）按普通文本显示，不报错。
 */

export type InlineToken =
  | { t: 'text'; v: string }
  | { t: 'bold'; v: string }
  | { t: 'code'; v: string };

export type MdBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; inlines: InlineToken[] }
  | { kind: 'list'; ordered: boolean; items: InlineToken[][] }
  | { kind: 'paragraph'; lines: InlineToken[][] };

/** 行内：**粗** / __粗__ / `代码`；未闭合的标记按普通文本保留 */
export function tokenizeInline(line: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const re = /(\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) tokens.push({ t: 'text', v: line.slice(last, m.index) });
    if (m[4] !== undefined) tokens.push({ t: 'code', v: m[4] });
    else tokens.push({ t: 'bold', v: m[2] ?? m[3] ?? '' });
    last = re.lastIndex;
  }
  if (last < line.length) tokens.push({ t: 'text', v: line.slice(last) });
  if (tokens.length === 0) tokens.push({ t: 'text', v: '' });
  return tokens;
}

const HEADING_RE = /^(#{1,3})\s+(.*)$/;
// 有序：1. / 1、 / 1) ，点号后允许无空格（AI 常写 "1.**xx**"）
const ORDERED_RE = /^\s*\d+[.、)]\s*(.*)$/;
// 无序：- / • / 单个 *（**加粗** 开头不算列表，用 (?!\*) 排除）
const BULLET_RE = /^\s*(?:[-•]|\*(?!\*))\s*(.*)$/;

/** 解析整段文本为块数组 */
export function parseMarkdown(text: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  const srcLines = (text ?? '').replace(/\r\n?/g, '\n').split('\n');

  let para: InlineToken[][] = [];
  const flushPara = () => {
    if (para.length) {
      blocks.push({ kind: 'paragraph', lines: para });
      para = [];
    }
  };
  // 连续的同序列表项累积成一个 list 块
  let list: { ordered: boolean; items: InlineToken[][] } | null = null;
  const flushList = () => {
    if (list && list.items.length) blocks.push({ kind: 'list', ordered: list.ordered, items: list.items });
    list = null;
  };

  for (const raw of srcLines) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    const heading = line.match(HEADING_RE);
    const ordered = line.match(ORDERED_RE);
    const bullet = !ordered ? line.match(BULLET_RE) : null;

    if (heading) {
      flushPara();
      flushList();
      blocks.push({ kind: 'heading', level: heading[1].length as 1 | 2 | 3, inlines: tokenizeInline(heading[2].trim()) });
    } else if (ordered || bullet) {
      flushPara();
      const isOrdered = !!ordered;
      const inner = (ordered ? ordered[1] : bullet![1]).trim();
      if (!list || list.ordered !== isOrdered) {
        flushList();
        list = { ordered: isOrdered, items: [] };
      }
      list.items.push(tokenizeInline(inner));
    } else {
      flushList();
      para.push(tokenizeInline(line.trim()));
    }
  }
  flushPara();
  flushList();
  return blocks;
}
