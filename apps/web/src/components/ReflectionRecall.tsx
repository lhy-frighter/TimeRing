// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage/IndexedDB），不具 hard-delete 资格。
// 复判裁决：Browser 持久化整组豁免，逐写点不接入 PersistenceGate。

/**
 * ReflectionRecall — 时之环 Preview1「接上一次」最小手动选回入口（只读）。
 *
 * 目标路径中的"在下一次安排时选回一条经验"：用户在「此刻」页主动挑一条已有复盘带回，
 * 可查看原文出处、决定"参考"或"这次不用"。
 *
 * 纪律（开工卡）：
 * - 只读：仅从内核读模型取数，不产生任何写口调用；不新增行动、不改计划、不更新个人模型。
 * - 不复制正文：不写入新文件/缓存桶/独立记忆库/模型上下文，只在原位渲染。
 * - 仅列当前可读、仍有效的复盘：status='active' 且 action_ref_id 仍能解析到一条存在的
 *   行动。来源被撤销/擦除后（事务已收敛）action_ref_id 不再解析，该条不再出现。
 * - 「参考 / 这次不用」只是本次界面状态，不要求持久化"下次带回"标记。
 * - 没有可选经验时保持安静（不渲染任何入口）。
 */
import { useMemo, useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { objectTitle, timeAgo } from '../lib/format';
import { IconArrowRight } from './icons';

interface RecalledItem {
  id: string;
  content: string;
  createdAt: string;
  actionId: string;
  actionTitle: string;
  actionCompletedAt: string | null;
  actionNote: string | null;
}

const BTN: React.CSSProperties = {
  border: '1px solid var(--color-divider)', background: 'transparent', cursor: 'pointer',
  borderRadius: 'var(--radius-input)', padding: '2px 8px',
  fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)',
};

/** 出处原行动记录的可读标签（仅展示用，不影响数据） */
const ACTION_STATUS_LABEL: Record<string, string> = {
  pending: '待开始', 'in-progress': '进行中', done: '已完成', cancelled: '已取消',
};
const ACTION_KIND_LABEL: Record<string, string> = {
  task: '任务', exploration: '探索', experiment: '实验', conversation: '对话', experience: '体验',
};
const EXEC_MODE_LABEL: Record<string, string> = {
  self: '自己', collaborate: '协作', delegate: '委托',
};

export function ReflectionRecall() {
  const { kernel, version } = useKernel();
  void version; // 读模型更新（回执合并/重水合）后重算可选列表
  const [open, setOpen] = useState(false);
  const [recalledId, setRecalledId] = useState<string | null>(null);
  const [showSourceFor, setShowSourceFor] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<Record<string, boolean>>({});

  const items = useMemo<RecalledItem[]>(() => {
    const reflections = kernel.queryContext({ type: 'reflection', status: 'active' });
    const out: RecalledItem[] = [];
    for (const r of reflections) {
      const o = r as Record<string, unknown>;
      const actionRef = typeof o.action_ref_id === 'string' ? o.action_ref_id : null;
      if (!actionRef) continue;
      // 出处仍有效：行动对象仍存在且处于 active（被擦除/撤销后不再可选、不再显示）
      const action = kernel.readContext(actionRef);
      if (!action || action.status !== 'active') continue;
      const ao = action as Record<string, unknown>;
      const content = typeof o.content === 'string' ? o.content.trim() : '';
      if (!content) continue;
      out.push({
        id: r.id,
        content,
        createdAt: String(o.created_at ?? ''),
        actionId: actionRef,
        actionTitle: objectTitle(ao),
        actionCompletedAt: typeof ao.completed_at === 'string' ? ao.completed_at : null,
        actionNote: typeof ao.result_note === 'string' && ao.result_note ? ao.result_note : null,
      });
    }
    return out
      .filter((x) => !dismissed[x.id])
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 5);
  }, [kernel, version, dismissed]);

  // 没有可选经验：保持安静
  if (items.length === 0) return null;

  const recalled = recalledId ? items.find((x) => x.id === recalledId) ?? null : null;

  return (
    <div style={{ marginBottom: 'var(--spacing-md)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="gp-btn-secondary"
          style={{ padding: '3px var(--spacing-md)', minHeight: '28px', fontSize: 'var(--font-size-aux)', display: 'inline-flex', alignItems: 'center', gap: 6 }}
        >
          接上一次
          <IconArrowRight size={12} style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 160ms' }} />
        </button>
        <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
          {open ? `${items.length} 条可用经验` : '把上一次的经验带到现在（手动选）'}
        </span>
      </div>

      {/* 参考中：只改变本次考虑的材料，不落库、不生成行动 */}
      {recalled && (
        <div
          role="status"
          style={{
            marginTop: 'var(--spacing-sm)', padding: 'var(--spacing-sm) var(--spacing-md)',
            borderLeft: '3px solid var(--color-accent)', backgroundColor: 'var(--color-accent-soft)',
            borderRadius: 'var(--radius-card)', fontSize: 'var(--font-size-aux)', lineHeight: 1.6,
          }}
        >
          <span style={{ color: 'var(--color-accent-strong)', fontWeight: 600 }}>参考中</span>
          {' '}「{recalled.content}」
          <span style={{ color: 'var(--color-text-muted)' }}>—— 来自行动「{recalled.actionTitle}」</span>
        </div>
      )}

      {open && (
        <div style={{ marginTop: 'var(--spacing-sm)', display: 'flex', flexDirection: 'column', gap: 'var(--spacing-xs)' }}>
          {items.map((it) => {
            const isRecalled = recalledId === it.id;
            const showSource = showSourceFor === it.id;
            return (
              <div
                key={it.id}
                style={{
                  padding: 'var(--spacing-sm) var(--spacing-md)',
                  border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-card)',
                  backgroundColor: isRecalled ? 'var(--color-accent-soft)' : 'color-mix(in srgb, var(--color-paper) 60%, transparent)',
                }}
              >
                <p style={{ margin: 0, fontSize: 'var(--font-size-aux)', lineHeight: 1.6 }}>
                  {it.content.length > 120 ? `${it.content.slice(0, 120)}…` : it.content}
                </p>
                <p style={{ margin: '2px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                  {timeAgo(it.createdAt)}
                </p>
                <div style={{ display: 'flex', gap: 'var(--spacing-xs)', marginTop: 'var(--spacing-xs)', flexWrap: 'wrap' }}>
                  <button type="button" style={BTN} onClick={() => setRecalledId(isRecalled ? null : it.id)}>
                    {isRecalled ? '取消参考' : '参考'}
                  </button>
                  <button
                    type="button" style={BTN}
                    onClick={() => { setDismissed((m) => ({ ...m, [it.id]: true })); if (recalledId === it.id) setRecalledId(null); }}
                  >
                    这次不用
                  </button>
                  <button type="button" style={BTN} onClick={() => setShowSourceFor(showSource ? null : it.id)}>
                    {showSource ? '收起源' : '查看出处'}
                  </button>
                </div>
                {showSource && (() => {
                  // 打开原行动记录：实时从只读读模型取完整对象（不复制正文、不落盘）
                  const src = kernel.readContext(it.actionId) as unknown as Record<string, unknown> | null;
                  if (!src || src.status !== 'active') {
                    return (
                      <div style={{ marginTop: 'var(--spacing-xs)', padding: 'var(--spacing-xs) var(--spacing-sm)', borderLeft: '2px solid var(--color-divider)', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                        出处已失效（原行动已不可读）
                      </div>
                    );
                  }
                  const status = typeof src.action_status === 'string' ? src.action_status : '';
                  const kind = typeof src.action_kind === 'string' ? src.action_kind : '';
                  const mode = typeof src.execution_mode === 'string' ? src.execution_mode : '';
                  const desc = typeof src.description === 'string' && src.description ? src.description : null;
                  const note = typeof src.result_note === 'string' && src.result_note ? src.result_note : null;
                  const learn = typeof src.expected_learning === 'string' && src.expected_learning ? src.expected_learning : null;
                  const createdAt = typeof src.created_at === 'string' ? src.created_at : null;
                  const completedAt = typeof src.completed_at === 'string' ? src.completed_at : null;
                  const gap = typeof src.gap_reason === 'string' && src.gap_reason ? src.gap_reason : null;
                  const next = typeof src.next_resolution === 'string' && src.next_resolution ? src.next_resolution : null;
                  return (
                    <div style={{ marginTop: 'var(--spacing-xs)', padding: 'var(--spacing-xs) var(--spacing-sm)', borderLeft: '2px solid var(--color-divider)', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.7 }}>
                      <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>原行动记录</div>
                      <div>标题：{objectTitle(src)}</div>
                      <div>
                        状态：{ACTION_STATUS_LABEL[status] ?? (status || '—')}
                        {kind ? ` ｜ 类型：${ACTION_KIND_LABEL[kind] ?? kind}` : ''}
                        {mode ? ` ｜ 协作：${EXEC_MODE_LABEL[mode] ?? mode}` : ''}
                      </div>
                      {createdAt && <div>创建于：{new Date(createdAt).toLocaleString('zh-CN')}</div>}
                      {completedAt && <div>完成于：{new Date(completedAt).toLocaleString('zh-CN')}</div>}
                      {desc && <div>说明：{desc}</div>}
                      {note && <div>当时留下：{note}</div>}
                      {learn && <div>预期收获：{learn}</div>}
                      {gap && <div>差距类型：{gap}</div>}
                      {next && <div>下一步：{next}</div>}
                      <div>复盘时间：{new Date(it.createdAt).toLocaleString('zh-CN')}</div>
                    </div>
                  );
                })()}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
