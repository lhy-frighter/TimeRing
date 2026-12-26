/**
 * M3·D1·9B（语义加固版）：情境输入领域命令纯构造测试。
 * 红线：
 * - context_input 属工作空间记录；current 唯一以 scope 为界，不同 scope 互不覆盖；
 * - current ≠ 允许送给 AI（本层只管存在/当前，per-turn 选择在 Turn 层）；
 * - renderer 只能造用户来源；AI 提取/摘要只能 EmitContextCandidate→proposed/非current→用户 Confirm；
 * - 内容敏感级只升不降且与云端传输独立（公开材料可 public，上云不改内容级）；
 * - 事件不含正文；归档幂等；候选不能直接 current/active。
 */
import { describe, it, expect } from 'vitest';
import {
  buildCreateUserContextInput,
  buildCreateContextFromSelectedSource,
  buildEmitContextCandidate,
  buildConfirmContextCandidate,
  buildUpdateUserContextInput,
  buildActivateContextInput,
  buildArchiveContextInput,
  resolveContextSensitivity,
  clampMemoryPolicy,
  assertScopeRef,
} from '../schema/domain-context';
import { isWorkspaceRecordType, isGrowthDomainType } from '../schema/domains';

const GLOBAL = 'global_workspace';
function userCtx(existing: unknown, extra: Record<string, unknown> = {}) {
  return buildCreateUserContextInput(existing, {
    scope_ref: GLOBAL,
    content: '已经开学，进入第三周',
    origin: 'user_statement',
    ...extra,
  });
}

describe('数据域与 scope', () => {
  it('context_input 属工作空间记录', () => {
    expect(isWorkspaceRecordType('context_input')).toBe(true);
    expect(isGrowthDomainType('context_input')).toBe(false);
  });
  it('scope_ref 合法形式', () => {
    expect(assertScopeRef(GLOBAL)).toBe(GLOBAL);
    expect(assertScopeRef('conversation_thread:' + crypto.randomUUID())).toContain('conversation_thread:');
    expect(() => assertScopeRef('nonsense')).toThrow();
  });
  it('跨 scope 传入旧 current 属调用方错误，fail-closed 拒绝（主进程按 scope 查询，从不会串）', () => {
    const a = userCtx(null, { scope_ref: GLOBAL }).objects[0];
    expect(() => userCtx(a, { scope_ref: 'conversation_thread:' + crypto.randomUUID(), content: '线程情境' })).toThrow();
  });
  it('同一 scope 新建 current 时旧的被 superseded，并记录切换链', () => {
    const a = userCtx(null).objects[0];
    const b = userCtx(a, { content: '新处境' });
    expect((b.objects[0] as Record<string, unknown>).status).toBe('superseded');
    expect((b.objects[1] as Record<string, unknown>).is_current).toBe(true);
    expect(JSON.stringify(b.events[0])).toContain('superseded_by');
  });
});

describe('内容敏感性与传输分离', () => {
  it('公开材料内容下限 public；高敏类别抬 sensitive；只升不降', () => {
    expect(resolveContextSensitivity({ declared: 'public', dataCategories: ['public_material'] }).effective_sensitivity).toBe('public');
    expect(resolveContextSensitivity({ declared: 'public', dataCategories: ['health'] }).effective_sensitivity).toBe('sensitive');
    expect(resolveContextSensitivity({ declared: 'sensitive', dataCategories: ['public_material'] }).effective_sensitivity).toBe('sensitive');
  });
  it('上云是传输维度，不抬高内容敏感级（对象上独立字段）', () => {
    const { objects } = userCtx(null, { data_categories: ['public_material'], declared_sensitivity: 'public', processing_location: 'cloud' });
    const o = objects[0] as Record<string, unknown>;
    expect(o.effective_sensitivity).toBe('public');
    expect(o.processing_location).toBe('cloud');
  });
  it('AI 派生 long_term 封顶 candidate', () => {
    expect(clampMemoryPolicy('ai_extract', 'long_term')).toBe('candidate');
    expect(clampMemoryPolicy('user_statement', 'long_term')).toBe('long_term');
  });
});

describe('provenance 权限：renderer 不能伪造 AI 来源', () => {
  it('用户通道拒绝 ai_extract/summary', () => {
    expect(() => userCtx(null, { origin: 'ai_extract' })).toThrow();
  });
  it('AI 候选强制 proposed、非 current、记忆 candidate，且不 supersede 任何当前', () => {
    const { objects, events } = buildEmitContextCandidate({
      scope_ref: GLOBAL,
      content: 'AI 提取：你最近在焦虑实习',
      origin: 'ai_extract',
      model: 'm',
      provider: 'p',
      candidate_id: 'cand-1',
    });
    const o = objects[0] as Record<string, unknown>;
    expect(o.status).toBe('proposed');
    expect(o.is_current).toBe(false);
    expect(o.memory_policy).toBe('candidate');
    expect(events).toHaveLength(1);
  });
  it('候选经用户确认才 active，但不自动设 current、不 supersede（四动作独立）', () => {
    const cand = buildEmitContextCandidate({ scope_ref: GLOBAL, content: '候选', origin: 'summary', model: 'm', provider: 'p', candidate_id: 'c' }).objects[0];
    userCtx(null, { content: '旧当前' }); // 即使 scope 内已有当前，Confirm 也不取代它
    const r = buildConfirmContextCandidate(cand, { context_id: (cand as { id: string }).id });
    const confirmed = r.objects.find((o) => (o as Record<string, unknown>).id === cand.id) as Record<string, unknown>;
    expect(confirmed.status).toBe('active');
    expect(confirmed.is_current).toBe(false); // 确认 ≠ 设当前
    expect(confirmed.confirmed_at).toBeTruthy();
    expect(r.objects).toHaveLength(1); // 不 demote 任何当前
    expect(r.objects.some((o) => (o as Record<string, unknown>).status === 'superseded')).toBe(false);
  });
  it('非候选不能走确认通道', () => {
    const u = userCtx(null).objects[0];
    expect(() => buildConfirmContextCandidate(u, { context_id: (u as { id: string }).id })).toThrow();
  });
});

describe('修改/激活/归档', () => {
  it('用户情境可改并重算敏感级，事件不含正文', () => {
    const u = userCtx(null).objects[0];
    const r = buildUpdateUserContextInput(u, { context_id: (u as { id: string }).id, data_categories: ['finance'] });
    expect((r.objects[0] as Record<string, unknown>).effective_sensitivity).toBe('sensitive');
    expect(JSON.stringify(r.events)).not.toContain('已经开学');
  });
  it('Activate 在 scope 内设 current 并 demote 旧当前；重复幂等无事件', () => {
    const cur = userCtx(null, { content: '当前' }).objects[0];
    const other = userCtx(null, { content: '另一条', make_current: false }).objects[0];
    const r = buildActivateContextInput(other, cur, { context_id: (other as { id: string }).id });
    expect((r.objects.find((o) => (o as Record<string, unknown>).id === other.id) as Record<string, unknown>).is_current).toBe(true);
    const again = buildActivateContextInput(r.objects.find((o) => (o as Record<string, unknown>).id === other.id), null, { context_id: (other as { id: string }).id });
    expect(again.events).toHaveLength(0);
  });
  it('归档取消 current，重复幂等', () => {
    const u = userCtx(null).objects[0];
    const id = (u as { id: string }).id;
    const a = buildArchiveContextInput(u, { context_id: id });
    expect((a.objects[0] as Record<string, unknown>).status).toBe('archived');
    expect(buildArchiveContextInput(a.objects[0], { context_id: id }).events).toHaveLength(0);
  });
  it('expires_at 早于 effective_from 报错（到期不自动删，仅校验时间窗）', () => {
    expect(() => userCtx(null, { effective_from: '2026-09-07T10:00:00.000Z', expires_at: '2026-09-01T10:00:00.000Z' })).toThrow();
  });
});

describe('从消息建情境（正文由主进程解析，provenance 不可被 renderer 改写）', () => {
  const mid = '11111111-1111-4111-8111-111111111111';
  it('用户消息 → user_statement、active、逐字引用，默认设为该 scope 当前', () => {
    const r = buildCreateContextFromSelectedSource(null, {
      scope_ref: GLOBAL, source_ref: mid, source_role: 'user', source_content: '我说的处境',
    });
    const o = r.objects[0] as Record<string, unknown>;
    expect(o.origin).toBe('user_statement');
    expect(o.status).toBe('active');
    expect(o.is_current).toBe(true);
    expect(o.reference_kind).toBe('verbatim');
    expect(o.source_ref).toBe(mid);
    expect(o.content).toBe('我说的处境');
  });
  it('assistant 消息 → 保持 AI 来源、强制 proposed 候选、非 current，须再 Confirm', () => {
    const r = buildCreateContextFromSelectedSource(null, {
      scope_ref: GLOBAL, source_ref: mid, source_role: 'assistant', source_content: 'AI 说你在期中周',
      provider: 'p', model: 'm', make_current: true, // 即使要求 current 也被强制 false
    });
    const o = r.objects[0] as Record<string, unknown>;
    expect(o.origin).toBe('ai_extract');
    expect(o.status).toBe('proposed');
    expect(o.is_current).toBe(false);
    expect(o.memory_policy).toBe('candidate');
    expect(o.provider).toBe('p');
    expect(o.source_ref).toBe(mid);
  });
});
