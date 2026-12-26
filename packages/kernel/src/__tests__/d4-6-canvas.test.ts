import { describe, it, expect } from 'vitest';
import {
  outlineToCanvas,
  canvasToOutline,
  validateJsonCanvasText,
  draftArtifactFromCanvasText,
} from '../export/canvas-format';

/** 测试窄化助手：断言 ok 并返回成功分支（消除判别联合的手工收窄噪音） */
function expectOk<T extends { ok: boolean }>(r: T): Exclude<T, { ok: false }> {
  if (!r.ok) throw new Error('expected ok result');
  return r as Exclude<T, { ok: false }>;
}
function expectFail<T extends { ok: boolean }>(r: T): Extract<T, { ok: false }> {
  if (r.ok) throw new Error('expected fail result');
  return r as Extract<T, { ok: false }>;
}

const SAMPLE = '- 根节点\n  - 子一\n    - 孙\n  - 子二';

describe('D4-6 A. 导出：JSON Canvas v1.0 规范符合（第三方工具可打开的结构）', () => {
  it('A1 大纲 → Canvas：节点/边数量正确（N 节点 N-1 边）', () => {
    const c = outlineToCanvas(SAMPLE);
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.canvas.nodes.length).toBe(4);
    expect(c.canvas.edges.length).toBe(3);
  });
  it('A2 节点形状封闭：恰含 id/x/y/width/height/text（无未规范字段）', () => {
    const c = outlineToCanvas(SAMPLE);
    if (!c.ok) throw new Error('unreachable');
    void c;
    for (const n of c.canvas.nodes) {
      expect(Object.keys(n).sort()).toEqual(['height', 'id', 'text', 'width', 'x', 'y']);
    }
    for (const e of c.canvas.edges) {
      expect(Object.keys(e).sort()).toEqual(['fromNode', 'id', 'toNode']);
    }
  });
  it('A3 边引用闭合：每条边的两端都指向存在的节点', () => {
    const c = outlineToCanvas(SAMPLE);
    if (!c.ok) throw new Error('unreachable');
    void c;
    const ids = new Set(c.canvas.nodes.map((n) => n.id));
    for (const e of c.canvas.edges) {
      expect(ids.has(e.fromNode)).toBe(true);
      expect(ids.has(e.toNode)).toBe(true);
    }
  });
  it('A4 确定性：同输入两次导出 deepEqual（稳定导出）', () => {
    expect(JSON.stringify(expectOk(outlineToCanvas(SAMPLE)).canvas))
      .toBe(JSON.stringify(expectOk(outlineToCanvas(SAMPLE)).canvas));
  });
  it('A5 validateJsonCanvasText 对自己的导出通过（自洽）', () => {
    const c = outlineToCanvas(SAMPLE);
    if (!c.ok) throw new Error('unreachable');
    void c;
    const v = validateJsonCanvasText(JSON.stringify(c.canvas));
    expect(v.ok).toBe(true);
  });
  it('A6 空大纲/非大纲文本拒绝（不造空图）', () => {
    expect(outlineToCanvas('').ok).toBe(false);
    expect(outlineToCanvas('这不是大纲\n普通段落').ok).toBe(false);
  });
});

describe('D4-6 B. 导入：严格校验（第三方文件第一道门）', () => {
  it('B1 非法 JSON 拒绝', () => {
    expect(expectFail(validateJsonCanvasText('{not json')).code).toBe('ERR_CANVAS_INVALID_JSON');
  });
  it('B2 未规范字段拒绝（fail-closed）', () => {
    const bad = '{"nodes":[],"edges":[],"evil":1}';
    expect(expectFail(validateJsonCanvasText(bad)).code).toBe('ERR_CANVAS_INVALID');
  });
  it('B3 节点 id 重复拒绝', () => {
    const bad = JSON.stringify({
      nodes: [
        { id: 'a', x: 0, y: 0, text: 'x' },
        { id: 'a', x: 1, y: 1, text: 'y' },
      ],
      edges: [],
    });
    expect(expectFail(validateJsonCanvasText(bad)).code).toBe('ERR_CANVAS_DUPLICATE_ID');
  });
  it('B4 悬挂边（引用不存在节点）拒绝', () => {
    const bad = '{"nodes":[{"id":"a","x":0,"y":0,"text":"x"}],"edges":[{"id":"e1","fromNode":"a","toNode":"ghost"}]}';
    expect(expectFail(validateJsonCanvasText(bad)).code).toBe('ERR_CANVAS_DANGLING_EDGE');
  });
  it('B5 节点缺必填字段/多余字段拒绝', () => {
    expect(expectFail(validateJsonCanvasText('{"nodes":[{"id":"a","x":0,"y":0}],"edges":[]}')).code)
      .toBe('ERR_CANVAS_SCHEMA');
    expect(expectFail(validateJsonCanvasText('{"nodes":[{"id":"a","x":0,"y":0,"text":"t","file":"f"}],"edges":[]}')).code)
      .toBe('ERR_CANVAS_SCHEMA');
  });
});

describe('D4-6 C. 大纲⇄Canvas 对称（可逆编解码）', () => {
  it('C1 基础大纲精确往返', () => {
    const back = expectOk(canvasToOutline(expectOk(outlineToCanvas(SAMPLE)).canvas));
    expect(back.outline).toBe(SAMPLE);
  });
  it('C2 深层缩进 + 多根精确往返', () => {
    const deep = '- A\n  - B\n    - C\n      - D\n- E\n  - F';
    const back = expectOk(canvasToOutline(expectOk(outlineToCanvas(deep)).canvas));
    expect(back.outline).toBe(deep);
    expect(back.roots).toBe(2);
  });
  it('C3 环形 Canvas fail-closed（无根节点拒绝）', () => {
    const cycle = JSON.stringify({
      nodes: [
        { id: 'a', x: 0, y: 0, text: 'A' },
        { id: 'b', x: 1, y: 1, text: 'B' },
      ],
      edges: [
        { id: 'e1', fromNode: 'a', toNode: 'b' },
        { id: 'e2', fromNode: 'b', toNode: 'a' },
      ],
    });
    const v = validateJsonCanvasText(cycle);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(expectFail(canvasToOutline(v.canvas)).code).toBe('ERR_CANVAS_CYCLE');
  });
  it('C4 tab 缩进与 2 空格等价', () => {
    const tabbed = '- A\n\t- B';
    const back = expectOk(canvasToOutline(expectOk(outlineToCanvas(tabbed)).canvas));
    expect(back.outline).toBe('- A\n  - B');
  });
  it('C5 特殊文本（换行/引号/反斜杠/HTML 注释）保原值', () => {
    const tricky = '- 含"引号"与\\\\反斜杠\n  - 含<!--注释-->\n  - 含\\n字面量';
    const c = outlineToCanvas(tricky);
    if (!c.ok) throw new Error('unreachable');
    const back = canvasToOutline(c.canvas);
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    // JSON 序列化保证 \n 字面量（反斜杠+n）与 \\ 反斜杠原样保真
    expect(back.outline).toBe('- 含"引号"与\\\\反斜杠\n  - 含<!--注释-->\n  - 含\\n字面量');
    expect(JSON.stringify(c.canvas).includes('ERASED-REVIVAL')).toBe(false);
  });
});

describe('D4-6 D. 导入不覆盖原稿（新增草案语义）', () => {
  it('D1 draft 是新增形态：无既有 id，type/artifact_type 正确，content=大纲', () => {
    const c = outlineToCanvas(SAMPLE);
    if (!c.ok) throw new Error('unreachable');
    void c;
    const d = draftArtifactFromCanvasText(JSON.stringify(c.canvas));
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.draft.type).toBe('derived_artifact');
    expect(d.draft.artifact_type).toBe('mindmap');
    expect(d.draft.content).toBe(SAMPLE);
    expect('id' in d.draft).toBe(false); // id 由导入事务分配（新增，不改写既有）
    expect(d.stats).toEqual({ nodes: 4, edges: 3, roots: 1 });
  });
  it('D2 draft 带 origin_canvas 来源标记（审计）', () => {
    const c = outlineToCanvas('- 唯一');
    if (!c.ok) throw new Error('unreachable');
    const d = draftArtifactFromCanvasText(JSON.stringify(c.canvas));
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.draft.origin_canvas).toBe(true);
    expect(d.draft.source_object_ids).toEqual([]);
  });
  it('D3 非法 Canvas 无草案产出', () => {
    expect(draftArtifactFromCanvasText('garbage').ok).toBe(false);
    expect(draftArtifactFromCanvasText('- 不是canvas').ok).toBe(false);
  });
});
