/**
 * M3·D4-3 导入 UI：选文件 → 只读预览 → 确认导入 → 结果展示。
 *
 * 设计纪律（对齐既有产品约束）：
 *  - **三阶段显式状态机**：idle → previewing → previewed → committing → done/failed。
 *    不允许"点了就直接写"——确认必须发生在用户看过预览之后。
 *  - **renderer 拿不到路径、原文、内部存储对象**：只消费主进程下发的摘要投影。
 *  - **预览绑定会话**：preview_id 是不透明句柄；重选文件、失败、完成后都必须丢弃，
 *    避免"用旧预览导入"（主进程侧还有字节摘要与内容摘要双重核对）。
 *  - **冲突策略只有 abort**：不渲染 skip/clone/overwrite 任何控件（D-2 裁决）。
 *  - **如实措辞**：portable 包缺 present 正文是**格式特性**，不能称为"完整备份恢复"。
 *  - 所有错误只显示主进程给的固定文案（已脱敏），本组件不拼接任何 err.message。
 */
import { useCallback, useMemo, useState } from 'react';
import { Card } from './Card';

/** 主进程下发的预览摘要投影（不含正文/路径/内部对象） */
export interface ImportPreviewView {
  schema_version: number | null;
  export_format_version: number;
  export_format_source: 'explicit' | 'legacy_absent';
  export_mode: 'portable' | 'full_audit';
  import_id: string | null;
  objects_to_insert: number;
  objects_skipped_same: number;
  events_to_append: number;
  events_skipped_same: number;
  content_bodies_to_restore?: number;
  proposal_records_to_upsert: number;
  content_body_omitted: number;
  counts_by_type: Array<{ type: string; count: number }>;
  conflict_policy: 'abort';
  content_digest: string;
}

interface PreviewOk {
  ok: true;
  canceled: false;
  preview_id: string;
  file: { name: string; size: number; byte_sha256: string };
  preview: ImportPreviewView;
}
interface PreviewCanceled { ok: true; canceled: true }
interface PreviewFail { ok: false; code: string; message: string }

interface CommitOk {
  ok: true;
  summary: {
    objects_inserted: number;
    objects_skipped_same: number;
    events_appended: number;
    events_skipped_same: number;
    proposal_records_upserted: number;
    content_bodies_restored: number;
    content_body_omitted: number;
    source_schema_version: number | null;
    source_export_format_version: number | null;
    import_id: string | null;
  };
  file: { name: string; size: number; byte_sha256: string };
}
interface CommitFail { ok: false; code: string; message: string }

type GpBridge = {
  importPreview?(): Promise<PreviewOk | PreviewCanceled | PreviewFail>;
  importCommit?(previewId: string): Promise<CommitOk | CommitFail>;
  // D4-5：Markdown 目录导入（与 JSON 共用预览记录与安全门）
  importMarkdownPreview?(): Promise<PreviewOk | PreviewCanceled | PreviewFail>;
  importMarkdownCommit?(previewId: string): Promise<CommitOk | CommitFail>;
};

function bridge(): GpBridge | undefined {
  return (window as unknown as { electronAPI?: { gpData?: GpBridge } }).electronAPI?.gpData;
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'previewing' }
  | { kind: 'previewed'; previewId: string; file: PreviewOk['file']; preview: ImportPreviewView }
  | { kind: 'committing'; previewId: string; file: PreviewOk['file']; preview: ImportPreviewView }
  | { kind: 'done'; result: CommitOk }
  | { kind: 'failed'; message: string; code?: string; canRetryPreview: boolean };

const TYPE_LABEL: Record<string, string> = {
  goal: '目标', action: '行动', commitment: '承诺', reflection: '反思',
  insight: '认识', note: '笔记', question: '问题', value: '价值',
  model: '模型', document: '文档', conversation_thread: '对话线程',
  message: '消息', conversation_turn: '对话轮次', context_input: '情境输入',
  event: '事件', derived_artifact: '派生制品', erasure_request: '擦除请求',
  data_consent: '数据授权', memory_policy: '记忆策略', exit_choice: '退出选择',
  migration_ledger: '迁移台账', proposal_record: '候选记录',
};

function typeLabel(type: string): string {
  return TYPE_LABEL[type] ?? type;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

const muted = (): React.CSSProperties => ({
  fontSize: 'var(--font-size-caption)',
  color: 'var(--color-text-muted)',
  lineHeight: 1.7,
  margin: 0,
});

const statBox = (): React.CSSProperties => ({
  flex: 1,
  textAlign: 'center',
  padding: 'var(--spacing-sm)',
  border: '1px solid var(--color-divider)',
  borderRadius: 'var(--radius-tag)',
});

export function ImportSettings() {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const api = bridge();
  const available = !!api?.importPreview && !!api?.importCommit;
  const mdAvailable = !!api?.importMarkdownPreview && !!api?.importMarkdownCommit;

  /** 当前来源：决定调用哪一对端口（JSON 单文件 / Markdown 目录） */
  const [source, setSource] = useState<'json' | 'markdown'>('json');

  /** 丢弃当前预览句柄并回到初始态（重选文件/取消/完成后都走这里） */
  const reset = useCallback(() => { setPhase({ kind: 'idle' }); }, []);

  const startPreview = useCallback(async (kind: 'json' | 'markdown' = source) => {
    const fn = kind === 'markdown' ? api?.importMarkdownPreview : api?.importPreview;
    if (!fn) return;
    setSource(kind);
    setPhase({ kind: 'previewing' });
    let res: PreviewOk | PreviewCanceled | PreviewFail;
    try {
      res = await fn();
    } catch {
      // renderer 侧异常不展开细节（主进程已做脱敏；这里只给一句可读说明）
      setPhase({ kind: 'failed', message: '无法完成预览，请重试', canRetryPreview: true });
      return;
    }
    if (res.ok && 'canceled' in res && res.canceled) {
      // 取消是正常结果，不上屏为错误
      setPhase({ kind: 'idle' });
      return;
    }
    if (!res.ok) {
      setPhase({ kind: 'failed', message: res.message, code: res.code, canRetryPreview: true });
      return;
    }
    setPhase({
      kind: 'previewed',
      previewId: res.preview_id,
      file: res.file,
      preview: res.preview,
    });
  }, [api, source]);

  const confirmImport = useCallback(async () => {
    const commitFn = source === 'markdown' ? api?.importMarkdownCommit : api?.importCommit;
    if (!commitFn) return;
    if (phase.kind !== 'previewed') return; // 只允许从"已预览"进入
    const { previewId, file, preview } = phase;
    setPhase({ kind: 'committing', previewId, file, preview });
    let res: CommitOk | CommitFail;
    try {
      res = await commitFn(previewId);
    } catch {
      // 本地异常：预览句柄仍可能有效，但为安全起见一律要求重新预览
      setPhase({ kind: 'failed', message: '导入未完成，请重新预览后再试', canRetryPreview: true });
      return;
    }
    if (!res.ok) {
      // 主进程已给出固定脱敏文案；STALE/EXPIRED 都要求重新预览
      setPhase({
        kind: 'failed',
        message: res.message,
        code: res.code,
        canRetryPreview: true,
      });
      return;
    }
    setPhase({ kind: 'done', result: res });
  }, [api, phase]);

  const p = useMemo(() => (phase.kind === 'previewed' || phase.kind === 'committing'
    ? phase.preview : null), [phase]);

  if (!available) {
    return (
      <Card ariaLabel="导入">
        <p style={muted()}>
          当前运行方式不支持从文件导入（需要桌面应用且数据已完成迁移与激活）。
        </p>
      </Card>
    );
  }

  return (
    <Card ariaLabel="导入">
      <p style={{ ...muted(), marginBottom: 'var(--spacing-sm)' }}>
        从「便携导出」生成的 JSON 文件恢复记录。导入会先显示预览，你确认后才会写入；
        整个过程不会删除现有内容，遇到冲突会整体取消。
      </p>

      {/* ── idle / failed：入口 ── */}
      {(phase.kind === 'idle' || phase.kind === 'failed') && (
        <>
          {phase.kind === 'failed' && (
            <div style={{
              marginBottom: 'var(--spacing-sm)',
              padding: 'var(--spacing-sm) var(--spacing-md)',
              borderLeft: '3px solid var(--color-accent)',
              borderRadius: 'var(--radius-card)',
              fontSize: 'var(--font-size-caption)',
              color: 'var(--color-text-muted)',
              lineHeight: 1.7,
            }}>
              <div>{phase.message}</div>
              {phase.code && (
                <div style={{ marginTop: '4px', opacity: 0.75 }}>错误码：{phase.code}</div>
              )}
            </div>
          )}
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginBottom: 'var(--spacing-sm)' }}>
            <button
              type="button"
              onClick={() => void startPreview('json')}
              className="gp-btn-primary"
              style={{ flex: 1, padding: 'var(--spacing-sm)' }}
            >
              {phase.kind === 'failed' && phase.canRetryPreview ? '重新选择文件' : '选择文件并预览'}
            </button>
            {mdAvailable && (
              <button
                type="button"
                onClick={() => void startPreview('markdown')}
                className="gp-btn-secondary"
                style={{ flex: 1, padding: 'var(--spacing-sm)' }}
              >
                从 Markdown 文件夹导入
              </button>
            )}
          </div>
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
            {phase.kind === 'failed' && (
              <button
                type="button"
                onClick={reset}
                className="gp-btn-secondary"
                style={{ flex: 1, padding: 'var(--spacing-sm)' }}
              >
                取消
              </button>
            )}
          </div>
        </>
      )}

      {/* ── previewing ── */}
      {phase.kind === 'previewing' && (
        <p style={muted()}>正在读取并校验文件…</p>
      )}

      {/* ── previewed / committing：预览详情 ── */}
      {p && (phase.kind === 'previewed' || phase.kind === 'committing') && (
        <>
          <div style={{
            marginBottom: 'var(--spacing-sm)',
            padding: 'var(--spacing-sm) var(--spacing-md)',
            border: '1px solid var(--color-divider)',
            borderRadius: 'var(--radius-card)',
          }}>
            <div style={{ fontSize: 'var(--font-size-aux)', fontWeight: 600, marginBottom: '4px' }}>
              {phase.file.name}
            </div>
            <div style={{ ...muted(), display: 'flex', gap: 'var(--spacing-md)', flexWrap: 'wrap' }}>
              <span>{formatBytes(phase.file.size)}</span>
              <span>格式版本 v{p.export_format_version}</span>
              <span>数据模型 v{p.schema_version ?? '—'}</span>
              <span>{p.export_mode === 'full_audit' ? '完整审计档' : '便携档'}</span>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginBottom: 'var(--spacing-sm)' }}>
            <div style={statBox()}>
              <div className="gp-num" style={{ fontSize: 'var(--font-size-stat)', fontFamily: 'var(--font-family-display)' }}>
                {p.objects_to_insert}
              </div>
              <div className="gp-section-label">将新增</div>
            </div>
            <div style={statBox()}>
              <div className="gp-num" style={{ fontSize: 'var(--font-size-stat)', fontFamily: 'var(--font-family-display)' }}>
                {p.objects_skipped_same}
              </div>
              <div className="gp-section-label">已存在（跳过）</div>
            </div>
            <div style={statBox()}>
              <div className="gp-num" style={{ fontSize: 'var(--font-size-stat)', fontFamily: 'var(--font-family-display)' }}>
                {p.events_to_append}
              </div>
              <div className="gp-section-label">新事件</div>
            </div>
          </div>

          <ul style={{ ...muted(), margin: '0 0 var(--spacing-sm)', paddingLeft: 'var(--spacing-md)' }}>
            <li>事件重复跳过 {p.events_skipped_same} 条</li>
            {(p.content_bodies_to_restore ?? 0) > 0 && (
              <li>补回正文 {p.content_bodies_to_restore} 条（此前是省略占位）</li>
            )}
            {p.proposal_records_to_upsert > 0 && (
              <li>候选记录 {p.proposal_records_to_upsert} 条</li>
            )}
          </ul>

          {p.counts_by_type.length > 0 && (
            <div style={{ marginBottom: 'var(--spacing-sm)' }}>
              <div className="gp-section-label" style={{ marginBottom: '4px' }}>按类型</div>
              <ul style={{ ...muted(), margin: 0, paddingLeft: 'var(--spacing-md)' }}>
                {p.counts_by_type.map((c) => (
                  <li key={c.type}>{typeLabel(c.type)} {c.count} 条</li>
                ))}
              </ul>
            </div>
          )}

          {/* 如实措辞：portable 缺正文是格式特性，不是"完整备份" */}
          {p.export_mode === 'portable' && (
            <p style={{ ...muted(), marginBottom: 'var(--spacing-sm)' }}>
              这是便携档：导出的文件本就不含事件正文原文，因此导入后正文仍为「已省略」状态，
              不会因导入而补回。这不代表文件损坏，也不是完整备份恢复。
            </p>
          )}

          <p style={{ ...muted(), marginBottom: 'var(--spacing-sm)' }}>
            若与现有数据冲突，本次导入会整体取消，不会写入一部分。
          </p>

          <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
            <button
              type="button"
              onClick={() => void confirmImport()}
              disabled={phase.kind === 'committing'}
              className="gp-btn-primary"
              style={{ flex: 1, padding: 'var(--spacing-sm)' }}
            >
              {phase.kind === 'committing' ? '导入中…' : '确认导入'}
            </button>
            <button
              type="button"
              onClick={reset}
              disabled={phase.kind === 'committing'}
              className="gp-btn-secondary"
              style={{ flex: 1, padding: 'var(--spacing-sm)' }}
            >
              取消
            </button>
          </div>
        </>
      )}

      {/* ── done：结果 ── */}
      {phase.kind === 'done' && (
        <>
          <div style={{
            marginBottom: 'var(--spacing-sm)',
            padding: 'var(--spacing-sm) var(--spacing-md)',
            border: '1px solid var(--color-divider)',
            borderRadius: 'var(--radius-card)',
          }}>
            <div style={{ fontSize: 'var(--font-size-aux)', fontWeight: 600, marginBottom: '4px' }}>
              导入完成
            </div>
            <div style={muted()}>{phase.result.file.name}</div>
          </div>
          <ul style={{ ...muted(), margin: '0 0 var(--spacing-sm)', paddingLeft: 'var(--spacing-md)' }}>
            <li>新增对象 {phase.result.summary.objects_inserted} 条</li>
            <li>已存在跳过 {phase.result.summary.objects_skipped_same} 条</li>
            <li>新增事件 {phase.result.summary.events_appended} 条</li>
            <li>事件重复跳过 {phase.result.summary.events_skipped_same} 条</li>
            {phase.result.summary.content_bodies_restored > 0 && (
              <li>补回正文 {phase.result.summary.content_bodies_restored} 条</li>
            )}
            {phase.result.summary.proposal_records_upserted > 0 && (
              <li>候选记录 {phase.result.summary.proposal_records_upserted} 条</li>
            )}
          </ul>
          <button
            type="button"
            onClick={reset}
            className="gp-btn-secondary"
            style={{ width: '100%', padding: 'var(--spacing-sm)' }}
          >
            完成
          </button>
        </>
      )}
    </Card>
  );
}

export default ImportSettings;
