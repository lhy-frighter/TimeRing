/**
 * ActionBackflowPanel — W2 时之环回流。
 *
 * 在工作台回看上一次：这次做了什么（行动状态）、实际发生了什么（完成说明）、
 * 自己留下了什么判断（复盘正文）。只读既有 Action/Reflection 读模型，
 * 按 action_ref_id 取回；W1 已落库的旧行动用手动选择入口接回（按 ID 读）。
 * 直接完成（无独立复盘）只显示完成事实，判断位显示「尚未记录判断」。
 * 本面板只做本地界面回看，不创建/修改任何正式对象。
 */
import { useEffect, useMemo, useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { timeAgo } from '../lib/format';
import {
  buildActionBackflow,
  completedAtLabel,
  completionModeLabel,
  completionStateLabel,
  sameNameSuffix,
  type BackflowRecord,
} from '../lib/action-backflow';

/* W3 视觉精修：对齐 tokens.css 语义令牌（原引用不存在的 --color-surface 等
   变量，fallback=transparent 致卡片透明、沙漏背景透出压正文）。 */
const cardStyle: React.CSSProperties = {
  border: '1px solid var(--hairline-color)',
  borderRadius: 'var(--radius-card)',
  padding: 'var(--spacing-lg)',
  background: 'var(--surface-card)',
  boxShadow: 'inset 0 1px 0 var(--card-edge-highlight)',
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-sm)',
};

const sectionTitleStyle: React.CSSProperties = {
  fontSize: 'var(--font-size-section-title)',
  fontWeight: 600,
  color: 'var(--color-ink)',
  margin: 0,
};

const mutedStyle: React.CSSProperties = {
  color: 'var(--color-text-muted)',
  fontSize: 'var(--font-size-aux)',
  lineHeight: 1.6,
};

const chipStyle: React.CSSProperties = {
  fontSize: 'var(--font-size-micro)',
  padding: '1px 8px',
  borderRadius: 'var(--radius-tag)',
  border: '1px solid var(--color-divider)',
  color: 'var(--color-text-muted)',
  whiteSpace: 'nowrap',
};

const ghostButtonStyle: React.CSSProperties = {
  alignSelf: 'flex-start',
};

const blockStyle: React.CSSProperties = {
  border: '1px dashed var(--color-divider)',
  borderRadius: 'var(--radius-card)',
  padding: '8px 10px',
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  background: 'var(--surface-sunken)',
};

const labelStyle: React.CSSProperties = {
  fontSize: 'var(--font-size-micro)',
  letterSpacing: '0.04em',
  color: 'var(--color-text-muted)',
};

function objectTitle(record: BackflowRecord | null | undefined): string {
  const title = typeof record?.title === 'string' ? record.title.trim() : '';
  if (title) return title;
  const content = typeof record?.content === 'string' ? record.content.trim() : '';
  return content ? content.slice(0, 24) : '未命名行动';
}

export function ActionBackflowPanel({ savedActionId }: { savedActionId?: string | null }) {
  const { kernel, version } = useKernel();
  void version;
  const [selectedId, setSelectedId] = useState('');
  const [showSource, setShowSource] = useState(false);

  const actions = useMemo<BackflowRecord[]>(() => {
    try {
      const raw = kernel.queryContext({ type: 'action', status: 'active' });
      const list = (Array.isArray(raw) ? raw : []) as unknown as BackflowRecord[];
      return list.filter((a) => !!a && typeof a.id === 'string');
    } catch {
      return [];
    }
  }, [kernel, version]);

  const reflections = useMemo<BackflowRecord[]>(() => {
    try {
      const raw = kernel.queryContext({ type: 'reflection', status: 'active' });
      return (Array.isArray(raw) ? raw : []) as unknown as BackflowRecord[];
    } catch {
      return [];
    }
  }, [kernel, version]);

  // 新创建的行动（W1 创建回执 createdObjectId）自动成为回看对象；W1 已有旧行动走手动选择。
  useEffect(() => {
    if (savedActionId) setSelectedId(savedActionId);
  }, [savedActionId]);

  const effectiveId = selectedId || (typeof savedActionId === 'string' ? savedActionId : '');
  const selectedAction = effectiveId
    ? actions.find((a) => String(a.id) === effectiveId) ?? null
    : null;
  const backflow = useMemo(
    () => buildActionBackflow(selectedAction, reflections),
    [selectedAction, reflections],
  );

  if (actions.length === 0) return null;

  return (
    <section style={cardStyle} data-test-id="gp-backflow-panel">
      <h2 style={sectionTitleStyle}>回看上一次</h2>
      <p style={mutedStyle}>
        选择一次行动，回看结果和当时的判断。
      </p>

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <select
          data-test-id="gp-backflow-select"
          value={effectiveId}
          onChange={(e) => setSelectedId(e.target.value)}
          style={{ padding: '6px 10px', fontSize: '13px', maxWidth: 320 }}
          aria-label="选择要回看的行动"
        >
          {!selectedAction && <option value="">选择一条过往行动…</option>}
          {actions.map((a) => {
            const id = String(a.id);
            return (
              <option key={id} value={id}>
                {objectTitle(a)}（{sameNameSuffix(id)}）
              </option>
            );
          })}
        </select>
        {selectedAction && (
          <button
            type="button"
            data-test-id="gp-backflow-review"
            className="gp-btn-ghost"
            style={ghostButtonStyle}
            onClick={() => setShowSource((v) => !v)}
          >
            {showSource ? '收起出处' : '点回原行动'}
          </button>
        )}
      </div>

      {/* W3 卡住出路：指定的回看对象已不在当前档案（被擦除/维护收敛/未同步）时如实提示，
          不再静默退化成空选择。 */}
      {!selectedAction && effectiveId && actions.length > 0 && (
        <span
          data-test-id="gp-backflow-stale"
          style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}
        >
          原行动已不在当前档案（可能已被擦除或维护收敛）——可从上面重新选择一条行动回看。
        </span>
      )}

      {selectedAction && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '13.5px' }}>{objectTitle(selectedAction)}</strong>
            <span style={chipStyle}>{completionStateLabel(selectedAction)}</span>
            <span style={chipStyle}>{completionModeLabel(selectedAction)}</span>
            {completedAtLabel(selectedAction) && (
              <span style={chipStyle}>{timeAgo(completedAtLabel(selectedAction))}</span>
            )}
          </div>

          <div style={blockStyle} data-test-id="gp-backflow-result">
            <span style={labelStyle}>实际发生了什么（完成说明）</span>
            <span style={{ fontSize: '13px', whiteSpace: 'pre-wrap' }}>
              {backflow.resultNote || '直接完成，没有单独写下完成说明。'}
            </span>
          </div>

          <div style={blockStyle} data-test-id="gp-backflow-judgment">
            <span style={labelStyle}>自己留下了什么判断（复盘）</span>
            <span style={{ fontSize: '13px', whiteSpace: 'pre-wrap' }}>
              {backflow.judgment || '尚未记录判断'}
            </span>
          </div>

          {showSource && (
            <div style={blockStyle} data-test-id="gp-backflow-source">
              <span style={labelStyle}>出处（原行动记录）</span>
              <span style={{ ...mutedStyle, wordBreak: 'break-all' }}>
                行动 ID：{String(selectedAction.id)}
              </span>
              <span style={mutedStyle}>
                状态：{completionStateLabel(selectedAction)} · {completionModeLabel(selectedAction)}
                {backflow.hasResultRecord ? ' · 有完成说明' : ' · 无完成说明'}
                {backflow.hasJudgmentRecord ? ' · 有个人判断' : ' · 无个人判断'}
              </span>
              <span style={mutedStyle}>正文留在原事实源（行动与复盘记录），这里只做回看。</span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
