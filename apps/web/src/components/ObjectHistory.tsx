/**
 * ObjectHistory — 对象来源追溯面板
 *
 * 验收标准 3：任一认识可展开来源链，追溯到原始经历与事件。
 * 展示对象的创建时间、来源、更新历史和关联事件。
 *
 * D3a-3-2 hardening-2 P0-1：历史自由文本（reason）不再随启动会话整库下发。
 * 打开面板时才经 kernel.fetchObjectHistory 按对象限域读取展示投影（changed_fields 取关联体、
 * reason 取 present 内容体且主进程限长，无 body_id/content_sha256/完整正文）；后端不支持三层
 * 时才回退内联 getHistory。内容体被擦除时显示“内容已擦除”，不报错、不复活。
 */
import { useEffect, useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { objectTitle, timeAgo } from '../lib/format';
import type { AnyObject, ObjectHistoryRow } from '@growth-partner/kernel';

interface Props {
  object: AnyObject;
  onClose: () => void;
}

const EVENT_LABELS: Record<string, string> = {
  created: '创建',
  updated: '更新',
  deleted: '删除',
  hard_deleted: '物理删除',
  status_changed: '状态变更',
  proposed: '提案',
  confirmed: '确认',
  rejected: '拒绝',
  deferred: '暂缓',
  exported: '导出',
};

const SOURCE_LABELS: Record<string, string> = {
  user: '用户记录',
  ai: 'AI 提案',
  tool: '工具采集',
  system: '系统',
};

/** 统一的时间线行（三层展示投影或内联回退共用一套渲染） */
interface HistoryRow {
  key: string;
  eventType: string;
  at: string;
  actor: string;
  changedFields?: string[];
  reason?: string;
  /** 内容体已被合法擦除（redacted）：只显示提示，不显示任何正文 */
  bodyRedacted: boolean;
}

export function ObjectHistory({ object, onClose }: Props) {
  const { kernel } = useKernel();
  const obj = object as unknown as Record<string, unknown>;

  // 打开时才按对象限域拉取历史展示投影（file 模式走主进程只读 IPC；本地后端同步投影）
  const [rows, setRows] = useState<HistoryRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    // hardening-3 P1：切换对象先清空上一个对象的 rows，避免请求未返回时残留旧历史
    setRows([]);
    setLoading(true);
    (async () => {
      const projected = await kernel.fetchObjectHistory(object.id);
      if (cancelled) return;
      if (projected) {
        setRows(
          projected.map((r: ObjectHistoryRow) => ({
            key: r.event_id,
            eventType: r.event_type ?? 'event',
            at: r.occurred_at,
            actor: r.actor_class,
            changedFields: r.changed_fields.length ? r.changed_fields : undefined,
            reason: r.reason ?? undefined,
            bodyRedacted: r.body_redacted,
          })),
        );
      } else {
        // 旧后端回退：内联 LedgerEvent（本地 legacy 路径，数据本就在 renderer）
        setRows(
          kernel.getHistory(object.id).map((evt) => {
            const payload = evt.payload as Record<string, unknown>;
            return {
              key: evt.id,
              eventType: evt.event_type,
              at: evt.timestamp,
              actor: evt.actor,
              changedFields: Array.isArray(payload?.changed_fields)
                ? (payload.changed_fields as string[])
                : undefined,
              reason: typeof payload?.reason === 'string' ? payload.reason : undefined,
              bodyRedacted: false,
            };
          }),
        );
      }
      setLoading(false);
    })().catch(() => {
      // 请求失败同样清空，不残留上一个对象的历史行
      if (!cancelled) { setRows([]); setLoading(false); }
    });
    return () => {
      cancelled = true;
    };
  }, [kernel, object.id]);

  return (
    <div
      className="gp-scrim"
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 'var(--z-history)',
        backgroundColor: 'color-mix(in srgb, var(--color-ink) 20%, transparent)',
        backdropFilter: 'blur(4px)',
        WebkitBackdropFilter: 'blur(4px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 'var(--spacing-xl)',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="gp-panel-frosted gp-panel-enter"
        style={{ width: 'min(480px, 100%)', maxHeight: '70vh', overflowY: 'auto', padding: 'var(--spacing-lg)' }}
      >
        {/* 头部 */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 'var(--spacing-md)' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 'var(--font-size-card-title)', fontFamily: 'var(--font-family-display)', fontWeight: 500, lineHeight: 1.4 }}>
              {objectTitle(obj)}
            </h3>
            <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginTop: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
              <span className="gp-tag-outline gp-tag" style={{ fontSize: 'var(--font-size-micro)', padding: '1px 6px' }}>
                {object.type}
              </span>
              <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                来源：{SOURCE_LABELS[obj.source as string] ?? obj.source}
              </span>
              <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                {timeAgo(object.created_at)}
              </span>
            </div>
          </div>
          <button onClick={onClose} className="gp-btn-ghost" style={{ padding: '4px 8px', lineHeight: 1, fontSize: 'var(--font-size-section-title)' }}>×</button>
        </div>

        {/* 事件历史时间线 */}
        <div className="gp-section-label" style={{ marginBottom: 'var(--spacing-sm)' }}>
          事件历史（{rows.length} 条）
        </div>

        {loading ? (
          <p style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', margin: 0 }}>
            正在读取历史……
          </p>
        ) : rows.length === 0 ? (
          <p style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', margin: 0 }}>
            暂无事件记录。
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
            {rows.map((row, i, arr) => (
              <div key={row.key} style={{ display: 'flex', gap: 'var(--spacing-sm)', alignItems: 'flex-start' }}>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flexShrink: 0, paddingTop: '4px' }}>
                  <span style={{
                    width: '8px', height: '8px', borderRadius: '50%',
                    border: 'var(--stroke-main) solid var(--color-ink)',
                    backgroundColor: row.eventType === 'created' ? 'var(--color-ink)' : 'var(--color-paper)',
                    flexShrink: 0,
                  }} />
                  {i < arr.length - 1 && (
                    <span style={{ width: '1.5px', flex: 1, minHeight: '16px', backgroundColor: 'var(--color-divider)', margin: '2px 0' }} />
                  )}
                </div>
                <div style={{ flex: 1, paddingBottom: i < arr.length - 1 ? 'var(--spacing-sm)' : 0 }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 'var(--font-size-aux)', fontWeight: 500 }}>
                      {EVENT_LABELS[row.eventType] ?? row.eventType}
                    </span>
                    <span className="gp-date-label">
                      {new Date(row.at).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>
                  {row.actor !== 'user' && (
                    <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)' }}>
                      操作者：{SOURCE_LABELS[row.actor] ?? row.actor}
                    </span>
                  )}
                  {row.bodyRedacted && (
                    <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', marginTop: '2px', fontStyle: 'italic' }}>
                      内容已擦除
                    </div>
                  )}
                  {!row.bodyRedacted && row.changedFields && row.changedFields.length > 0 && (
                    <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', marginTop: '2px' }}>
                      变更字段：{row.changedFields.join(', ')}
                    </div>
                  )}
                  {!row.bodyRedacted && typeof row.reason === 'string' && row.reason && (
                    <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', marginTop: '2px', fontStyle: 'italic' }}>
                      原因：{row.reason}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* 对象 ID */}
        <div style={{
          marginTop: 'var(--spacing-md)', paddingTop: 'var(--spacing-sm)',
          borderTop: '1px dashed var(--color-divider)',
          fontSize: 'var(--font-size-micro)', color: 'var(--color-text-disabled)',
          fontFamily: 'var(--font-family-mono)', wordBreak: 'break-all',
        }}>
          ID: {object.id}
        </div>
      </div>
    </div>
  );
}
