/**
 * D4-6：JSON Canvas 思维图交换格式（kernel 纯函数层）。
 *
 * 立法口径（M3-PLAN §D4 / DECISION-LOG/0011）：JSON Canvas **仅为思维图交换格式
 * 之一，非唯一内部关系模型**——内部权威仍是 derived_artifact(mindmap) 对象，
 * 其 content 约定为「Markdown 缩进大纲」（v1 交换源；每行一个节点，缩进=层级）。
 *
 * 本模块提供双向转换与严格规范校验：
 *  - outlineToCanvas：大纲文本 → JSON Canvas v1.0（jsoncanvas.org）节点/边；
 *    确定性树布局（x=层级、y=DFS 序），同输入同输出（稳定导出）。
 *  - canvasToOutline：Canvas → 大纲文本（沿边树重建；孤儿/环 fail-closed）。
 *  - validateJsonCanvasText：第三方文件严格校验（id 唯一、边引用闭合、形状封闭）。
 *  - draftArtifactFromCanvasText：Canvas → **新增** derived_artifact 草案（调用方保证
 *    "不覆盖原稿"——同 id 幂等 skip，绝不改写既有对象）。
 *
 * 硬边界：不做布局编辑器；不引第三方运行时依赖。
 */

/* ───────────── JSON Canvas v1.0 规范类型 ───────────── */

const CanvasNodeSchema: Record<string, unknown> = {
  type: 'object',
  required: ['id', 'x', 'y', 'text'],
  properties: {
    id: { type: 'string', minLength: 1 },
    x: { type: 'number' },
    y: { type: 'number' },
    width: { type: 'number' },
    height: { type: 'number' },
    text: { type: 'string' },
    color: { type: 'string' },
  },
  additionalProperties: false,
};

const CanvasEdgeSchema: Record<string, unknown> = {
  type: 'object',
  required: ['id', 'fromNode', 'toNode'],
  properties: {
    id: { type: 'string', minLength: 1 },
    fromNode: { type: 'string' },
    toNode: { type: 'string' },
    label: { type: 'string' },
    color: { type: 'string' },
  },
  additionalProperties: false,
};

function isPlainObject(v: unknown): boolean {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function isFiniteNumber(v: unknown): boolean {
  return typeof v === 'number' && Number.isFinite(v);
}

function checkShape(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  errors: string[],
): void {
  if (!isPlainObject(value)) {
    errors.push(path + ': 不是对象');
    return;
  }
  const obj = value as Record<string, unknown>;
  const required = schema.required as string[];
  const properties = schema.properties as Record<string, Record<string, unknown>>;
  for (const r of required) {
    if (!(r in obj)) errors.push(path + '.' + r + ': Required');
  }
  for (const k of Object.keys(obj)) {
    if (!(k in properties)) errors.push(path + '.' + k + ': Unrecognized key');
  }
  for (const k of Object.keys(properties)) {
    const prop = properties[k];
    const v = obj[k];
    if (v === undefined) continue;
    if (prop.type === 'string' && typeof v !== 'string') errors.push(path + '.' + k + ': 期望 string');
    if (prop.type === 'number' && !isFiniteNumber(v)) errors.push(path + '.' + k + ': 期望 number');
    if (prop.minLength && typeof v === 'string' && v.length < Number(prop.minLength)) {
      errors.push(path + '.' + k + ': 长度不足');
    }
  }
}

export type JsonCanvas = {
  nodes: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
};

export type CanvasCheck =
  | { ok: true; canvas: JsonCanvas }
  | { ok: false; code: string; message: string };

/**
 * 严格校验 JSON Canvas 文本（第三方文件进入产品的第一道门）：
 * 形状封闭（无未规范字段）、id 唯一、边引用闭合。
 */
export function validateJsonCanvasText(raw: unknown): CanvasCheck {
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(String(raw)); } catch (e) {
    return { ok: false, code: 'ERR_CANVAS_INVALID_JSON', message: 'Canvas 文件不是合法 JSON' };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, code: 'ERR_CANVAS_INVALID', message: 'Canvas 根必须是对象' };
  }
  const allowed = new Set(['nodes', 'edges']);
  for (const k of Object.keys(parsed)) {
    if (!allowed.has(k)) {
      return { ok: false, code: 'ERR_CANVAS_INVALID', message: 'Canvas 含未规范字段: ' + k };
    }
  }
  if (!Array.isArray(parsed.nodes) || !Array.isArray(parsed.edges)) {
    return { ok: false, code: 'ERR_CANVAS_INVALID', message: 'nodes/edges 必须是数组' };
  }
  const errors: string[] = [];
  const nodesRaw = parsed.nodes as unknown[];
  const edgesRaw = parsed.edges as unknown[];
  nodesRaw.forEach((n, i) => checkShape(n, CanvasNodeSchema, 'nodes[' + i + ']', errors));
  edgesRaw.forEach((e, i) => checkShape(e, CanvasEdgeSchema, 'edges[' + i + ']', errors));
  if (errors.length > 0) {
    return { ok: false, code: 'ERR_CANVAS_SCHEMA', message: 'Canvas 结构不合规: ' + errors.slice(0, 3).join('; ') };
  }
  const nodeIds = new Set(nodesRaw.map((n) => (n as { id?: string }).id));
  if (nodeIds.size !== nodesRaw.length) {
    return { ok: false, code: 'ERR_CANVAS_DUPLICATE_ID', message: 'Canvas 节点 id 重复' };
  }
  for (const e of edgesRaw) {
    const edge = e as { id?: string; fromNode?: string; toNode?: string };
    if (!nodeIds.has(edge.fromNode ?? '') || !nodeIds.has(edge.toNode ?? '')) {
      return { ok: false, code: 'ERR_CANVAS_DANGLING_EDGE', message: '边引用了不存在的节点: ' + (edge.id ?? '?') };
    }
  }
  return {
    ok: true,
    canvas: {
      nodes: nodesRaw as Array<Record<string, unknown>>,
      edges: edgesRaw as Array<Record<string, unknown>>,
    },
  };
}

/* ───────────── 大纲解析（v1 交换源约定） ───────────── */

type OutlineNode = { text: string; children: OutlineNode[] };

/**
 * 解析 Markdown 缩进大纲为树。约定：
 *  - `- 文本` / `* 文本` / `1. 文本` 均为节点行；
 *  - 缩进（每 2 个空格或 1 个 tab）= 一层；
 *  - `# 标题` 行可选作为图标题（首个 h1）；
 *  - 空行/非列表非标题行忽略。
 */
export function parseOutline(text: unknown): { title: string | null; roots: OutlineNode[] } {
  const lines = String(text ?? '').split(/\r?\n/);
  const roots: OutlineNode[] = [];
  let title: string | null = null;
  const stack: Array<{ depth: number; node: OutlineNode }> = [];
  for (const raw of lines) {
    const h1 = /^#\s+(.+)$/.exec(raw);
    if (h1) { if (title === null) title = h1[1].trim(); continue; }
    const m = /^(?: {2}|\t)*[-*]\s+(.*)$/.exec(raw) || /^(?: {2}|\t)*\d+[.)]\s+(.*)$/.exec(raw);
    if (!m) continue;
    const leading = /^(\s*)/.exec(raw)![1];
    const depth = Math.floor(leading.replace(/\t/g, '  ').length / 2);
    const node: OutlineNode = { text: m[1].trim(), children: [] };
    while (stack.length > 0 && stack[stack.length - 1].depth >= depth) stack.pop();
    if (stack.length === 0) roots.push(node);
    else stack[stack.length - 1].node.children.push(node);
    stack.push({ depth, node });
  }
  return { title, roots };
}

/* ───────────── 大纲 → Canvas（导出） ───────────── */

export type OutlineToCanvasResult =
  | { ok: true; canvas: JsonCanvas; title: string | null }
  | { ok: false; code: string; message: string };

/**
 * 大纲文本 → JSON Canvas 结构。
 * 确定性布局：x = depth*300；y = DFS 序*140（同输入同输出，稳定导出）。
 */
export function outlineToCanvas(text: unknown): OutlineToCanvasResult {
  const { title, roots } = parseOutline(text);
  if (roots.length === 0) {
    return { ok: false, code: 'ERR_CANVAS_EMPTY_OUTLINE', message: '思维图内容为空或不是可解析的大纲' };
  }
  const nodes: Array<Record<string, unknown>> = [];
  const edges: Array<Record<string, unknown>> = [];
  let seq = 0;
  let row = 0;
  const visit = (node: OutlineNode, depth: number, parentId: string | null) => {
    seq += 1;
    const id = 'n' + seq;
    nodes.push({ id, x: depth * 300, y: row * 140, width: 260, height: 60, text: node.text });
    row += 1;
    if (parentId !== null) {
      edges.push({ id: 'e' + (edges.length + 1), fromNode: parentId, toNode: id });
    }
    for (const child of node.children) visit(child, depth + 1, id);
  };
  for (const root of roots) visit(root, 0, null);
  return { ok: true, canvas: { nodes, edges }, title };
}

/* ───────────── Canvas → 大纲（导入） ───────────── */

export type CanvasToOutlineResult =
  | { ok: true; outline: string; roots: number }
  | { ok: false; code: string; message: string };

/**
 * Canvas → 大纲文本（沿 fromNode→toNode 边重建树；多根各自成段；环 fail-closed）。
 */
export function canvasToOutline(canvas: JsonCanvas): CanvasToOutlineResult {
  const childrenOf = new Map<string, string[]>();
  const rootIds: string[] = [];
  const incoming = new Map<string, number>();
  for (const e of canvas.edges) {
    const edge = e as { fromNode: string; toNode: string };
    incoming.set(edge.toNode, (incoming.get(edge.toNode) || 0) + 1);
    if (!childrenOf.has(edge.fromNode)) childrenOf.set(edge.fromNode, []);
    childrenOf.get(edge.fromNode)!.push(edge.toNode);
  }
  for (const n of canvas.nodes) {
    const id = (n as { id: string }).id;
    if (!incoming.has(id)) rootIds.push(id);
  }
  if (rootIds.length === 0) {
    return { ok: false, code: 'ERR_CANVAS_CYCLE', message: 'Canvas 无根节点（存在环），拒绝导入' };
  }
  const textById = new Map(canvas.nodes.map((n) => [(n as { id: string }).id, (n as { text: string }).text]));
  const lines: string[] = [];
  let count = 0;
  const visit = (id: string, depth: number) => {
    count += 1;
    if (count > canvas.nodes.length) {
      throw Object.assign(new Error('Canvas 存在环'), { code: 'ERR_CANVAS_CYCLE' });
    }
    lines.push('  '.repeat(depth) + '- ' + textById.get(id));
    const kids = childrenOf.get(id) || [];
    for (const kid of kids) visit(kid, depth + 1);
  };
  for (const id of rootIds) visit(id, 0);
  return { ok: true, outline: lines.join('\n'), roots: rootIds.length };
}

/* ───────────── Canvas → 新增草案（导入不覆盖原稿） ───────────── */

export type CanvasDraftResult =
  | {
      ok: true;
      draft: {
        type: 'derived_artifact';
        artifact_type: 'mindmap';
        content: string;
        source_object_ids: string[];
        origin_canvas: boolean;
      };
      stats: { nodes: number; edges: number; roots: number };
    }
  | { ok: false; code: string; message: string };

/**
 * Canvas 文本 → derived_artifact(mindmap) **新增草案**。
 * 调用方契约（"导入不覆盖原稿"）：草案无既有 id，由导入事务分配新稳定 ID；
 * 既有同内容对象经调用方的幂等判定 skip——本模块绝不产出"改写既有对象"的形态。
 */
export function draftArtifactFromCanvasText(
  raw: unknown,
  meta?: { sourceObjectIds?: string[] },
): CanvasDraftResult {
  const v = validateJsonCanvasText(raw);
  if (!v.ok) return v;
  const outline = canvasToOutline(v.canvas);
  if (!outline.ok) return outline;
  const m = meta || {};
  return {
    ok: true,
    draft: {
      type: 'derived_artifact',
      artifact_type: 'mindmap',
      content: outline.outline,
      source_object_ids: Array.isArray(m.sourceObjectIds) ? m.sourceObjectIds : [],
      origin_canvas: true,
    },
    stats: { nodes: v.canvas.nodes.length, edges: v.canvas.edges.length, roots: outline.roots },
  };
}
