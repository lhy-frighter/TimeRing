/**
 * markdown 解析单测：覆盖 AI 回复实际出现的写法（含截图里 "1.**x**"、"-**下午3点**" 无空格形式）。
 */
import { describe, it, expect } from 'vitest';
import { parseMarkdown, tokenizeInline } from '../markdown';

describe('tokenizeInline', () => {
  it('加粗与普通文本分段', () => {
    const toks = tokenizeInline('a **粗** b');
    expect(toks.map((t) => t.t)).toEqual(['text', 'bold', 'text']);
    expect(toks.find((t) => t.t === 'bold')?.v).toBe('粗');
  });
  it('行内代码', () => {
    const toks = tokenizeInline('按 `Ctrl+J` 打开');
    expect(toks.find((t) => t.t === 'code')?.v).toBe('Ctrl+J');
  });
  it('未闭合的 ** 当普通文本', () => {
    const toks = tokenizeInline('这样**没闭合');
    expect(toks).toHaveLength(1);
    expect(toks[0].t).toBe('text');
  });
});

describe('parseMarkdown 块结构', () => {
  it('无标记文本是段落，保留换行', () => {
    const blocks = parseMarkdown('第一行\n第二行');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe('paragraph');
    if (blocks[0].kind === 'paragraph') expect(blocks[0].lines).toHaveLength(2);
  });

  it('有序列表，序号点后无空格也识别（1.**x**）', () => {
    const blocks = parseMarkdown('1.**整理资料**：先分类\n2.**分块学习**：拆模块');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe('list');
    if (blocks[0].kind === 'list') {
      expect(blocks[0].ordered).toBe(true);
      expect(blocks[0].items).toHaveLength(2);
      expect(blocks[0].items[0].some((t) => t.t === 'bold' && t.v === '整理资料')).toBe(true);
    }
  });

  it('无序列表 - 后无空格也识别（-**下午3点**：…）', () => {
    const blocks = parseMarkdown('-**下午3点**：开始整理\n-**下午3:15**：休息');
    expect(blocks[0].kind).toBe('list');
    if (blocks[0].kind === 'list') {
      expect(blocks[0].ordered).toBe(false);
      expect(blocks[0].items).toHaveLength(2);
    }
  });

  it('**加粗** 开头的普通行不被误判为无序列表', () => {
    const blocks = parseMarkdown('**注意**这里不是列表项');
    expect(blocks[0].kind).toBe('paragraph');
  });

  it('标题 + 段落 + 列表混合，空行分块', () => {
    const md = '## 标题\n\n段落一\n\n- 甲\n- 乙';
    const blocks = parseMarkdown(md);
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'list']);
  });

  it('有序与无序列表相邻时分成两个块', () => {
    const blocks = parseMarkdown('1. 甲\n2. 乙\n- 丙');
    expect(blocks).toHaveLength(2);
    expect(blocks.map((b) => b.kind)).toEqual(['list', 'list']);
  });

  it('空输入安全返回空数组', () => {
    expect(parseMarkdown('')).toEqual([]);
  });
});
