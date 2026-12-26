/**
 * DocumentImport — 文档导入模态框
 *
 * Phase 6：外部信息进入内核的受控链路。
 * - 支持 Word(.docx) / PDF / Excel(.xlsx/.xls) / .md / .txt / .html / .rtf 等（services/document-parse 本地解码，全程不联网）
 * - 大小两阶段预检（services/import-size-guard）：解析前按文件字节、解析后按文本长度+当前已用量，
 *   block 明确拦截并给可操作提示，warn 放行但行内提醒，避免 localStorage 溢出时只报笼统"导入失败"
 * - 原始资料入库为 Document 对象（source_type=imported）
 * - 通过模型网关提取候选目标/行动，生成提案
 * - 提案进入确认门，用户确认后才写入内核
 * - Level 0（无模型）下只入库，不自动提取
 *
 * S3 统一导入：解析链已抽到 `lib/document-intake.ts`，本组件与 `SyllabusCandidates` 共用同一份
 * 「选文件 → 预检 → 解码」实现。第三个 tab「提取行动安排」是同一份解析的另一个出口——
 * 它**不入库**，只把纯文本交给主进程的大纲通道，由那边提取可确认的行动候选。
 */
import { useState, useRef, type DragEvent, type ChangeEvent } from 'react';
import { useKernel } from '../lib/kernel-context';
import { IconImport, IconDoc } from '../components/icons';
import { ModelLevel } from '@growth-partner/model-gateway';
import { extractFromDocument } from '../services/extraction';
import { intakeFile,
  intakeText,
  toSyllabusFormat,
  INTAKE_ACCEPT_ATTR,
  INTAKE_ACCEPT_HINT,
  INTAKE_EXTENSIONS, FILE_INPUT_STYLE } from '../lib/document-intake';

/** 「提取行动安排」出口的载荷：只是纯文本 + 展示信息，不含路径。 */
export interface ScheduleIntake {
  fileName: string;
  format: string;
  text: string;
  note?: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** 第三个 tab 的出口：交给 App 打开课程大纲面板消费这份文本。 */
  onExtractSchedule?: (intake: ScheduleIntake) => void;
}

interface ImportedDoc {
  id: string;
  title: string;
  format: string;
  size: number;
  contentLength: number;
  note?: string;
  /** 大小预检软提醒（不阻止导入） */
  warning?: string;
}

type Tab = 'file' | 'paste' | 'schedule';

export function DocumentImport({ open, onClose, onExtractSchedule }: Props) {
  const { kernel, gateway, modelLevel, commit } = useKernel();
  const [dragOver, setDragOver] = useState(false);
  const [importing, setImporting] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [imported, setImported] = useState<ImportedDoc[]>([]);
  const [error, setError] = useState('');
  const [extractionMsg, setExtractionMsg] = useState('');
  const [tab, setTab] = useState<Tab>('file');
  const [pasteTitle, setPasteTitle] = useState('');
  const [pasteContent, setPasteContent] = useState('');
  // 第三个 tab 的独立拖拽态与选择器（与「文件导入」互不干扰）
  const [scheduleDragOver, setScheduleDragOver] = useState(false);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scheduleInputRef = useRef<HTMLInputElement>(null);

  if (!open) return null;

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files);
    void importFiles(files);
  }

  function handleFileSelect(e: ChangeEvent<HTMLInputElement>) {
    const files = e.target.files ? Array.from(e.target.files) : [];
    void importFiles(files);
    // 重置 input 以便重复选择同一文件
    e.target.value = '';
  }

  async function importFiles(files: File[]) {
    setError('');
    setExtractionMsg('');

    for (const file of files) {
      // 解析前预检 / 解码 / 解析后预检全部收在 intakeFile 里，两个出口共用同一套判定
      setImporting(true);
      try {
        const intake = await intakeFile(file);
        if (!intake.ok) {
          setError(intake.message);
          continue;
        }
        const content = intake.text;
        const title = intake.fileName.replace(/\.[^.]+$/, '');

        // 原始资料入库（使用 importDocument 保留可解析结构，v2 预留①）
        const doc = kernel.importDocument({
          title,
          content,
          original_format: intake.format,
          file_size: intake.bytes,
          metadata: {
            filename: intake.fileName,
            imported_at: new Date().toISOString(),
            decode_note: intake.note ?? null,
          },
        });

        setImported((prev) => [...prev, {
          id: doc.id,
          title,
          format: intake.format,
          size: intake.bytes,
          contentLength: content.length,
          note: intake.note,
          warning: intake.warning,
        }]);

        // 尝试通过模型网关提取提案（服务层：提示词收敛 + zod 校验 + 失败降级）
        if (modelLevel > ModelLevel.Level0 && content.trim().length > 50) {
          setExtracting(true);
          setExtractionMsg(`正在分析《${title}》…`);
          try {
            const outcome = await extractFromDocument(kernel, gateway, {
              title, content, docId: doc.id, modelLevel,
            });
            setExtractionMsg(outcome.message);
          } catch (err) {
            setExtractionMsg(`《${title}》已入库，但提取提案失败：${err instanceof Error ? err.message : '未知错误'}`);
          } finally {
            setExtracting(false);
          }
        } else if (modelLevel === ModelLevel.Level0) {
          setExtractionMsg('当前无模型连接，文档已入库。连接 AI 后可对文档进行分析提取。');
        }

        commit();
      } catch (err) {
        setError(`导入失败：${err instanceof Error ? err.message : '未知错误'}`);
      } finally {
        setImporting(false);
      }
    }
  }

  async function importPaste() {
    // 粘贴文本无原始字节，只走解析后文本长度预检（intakeText 内部已处理）
    const intake = intakeText(pasteContent);
    if (!intake.ok) {
      setError(intake.message);
      return;
    }
    const content = intake.text;
    const title = pasteTitle.trim() || `粘贴文档 ${new Date().toLocaleDateString('zh-CN')}`;

    setError('');
    setExtractionMsg('');
    setImporting(true);

    try {
      const doc = kernel.importDocument({
        title,
        content,
        original_format: 'txt',
        metadata: { imported_via: 'paste', imported_at: new Date().toISOString() },
      });

      setImported((prev) => [...prev, {
        id: doc.id, title, format: 'txt', size: content.length, contentLength: content.length, warning: intake.warning,
      }]);
      setPasteTitle('');
      setPasteContent('');

      if (modelLevel > ModelLevel.Level0 && content.length > 50) {
        setExtracting(true);
        setExtractionMsg(`正在分析《${title}》…`);
        try {
          const outcome = await extractFromDocument(kernel, gateway, {
            title, content, docId: doc.id, modelLevel,
          });
          setExtractionMsg(outcome.message);
        } catch (err) {
          setExtractionMsg(`《${title}》已入库，但提取提案失败：${err instanceof Error ? err.message : '未知错误'}`);
        } finally {
          setExtracting(false);
        }
      } else if (modelLevel === ModelLevel.Level0) {
        setExtractionMsg('当前无模型连接，文档已入库。连接 AI 后可对文档进行分析提取。');
      }
      commit();
    } catch (err) {
      setError(`导入失败：${err instanceof Error ? err.message : '未知错误'}`);
    } finally {
      setImporting(false);
    }
  }

  /**
   * 第三个 tab：同一份解析，另一个出口。
   * 不入库、不写 kernel —— 只把纯文本交给大纲通道提取行动候选（那边才落盘，且需要用户再点「保存来源」）。
   */
  async function handleScheduleFile(file: File) {
    if (!onExtractSchedule) {
      setError('当前环境未提供行动安排提取入口。');
      return;
    }
    setError('');
    setExtractionMsg('');
    setScheduleBusy(true);
    try {
      // 大纲文本不进 kernel、占的是主进程文件，不套 localStorage 的 5MB 预算
      const intake = await intakeFile(file, { checkCapacity: false });
      if (!intake.ok) {
        setError(intake.message);
        return;
      }
      onExtractSchedule({
        fileName: intake.fileName,
        format: toSyllabusFormat(intake.format),
        text: intake.text,
        note: intake.note,
      });
      onClose();
    } catch (err) {
      setError(`提取失败：${err instanceof Error ? err.message : '未知错误'}`);
    } finally {
      setScheduleBusy(false);
    }
  }

  const tabStyle = (active: boolean) => ({
    padding: 'var(--spacing-sm) var(--spacing-md)',
    border: 'none' as const,
    borderBottom: active ? 'var(--stroke-heavy) solid var(--color-accent)' : 'var(--stroke-heavy) solid transparent',
    background: 'none',
    cursor: 'pointer' as const,
    fontSize: 'var(--font-size-aux)',
    color: active ? 'var(--color-ink)' : 'var(--color-text-muted)',
    fontFamily: 'var(--font-family-body)',
    marginBottom: '-1px',
  });

  return (
    <div
      className="gp-scrim"
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 'var(--z-overlay)',
        backgroundColor: 'color-mix(in srgb, var(--color-ink) 25%, transparent)',
        backdropFilter: 'blur(6px)',
        WebkitBackdropFilter: 'blur(6px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 'var(--spacing-xl)',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="gp-panel-frosted gp-panel-enter"
        style={{
          width: '100%', maxWidth: '560px',
          maxHeight: '80vh', overflowY: 'auto',
          padding: 'var(--spacing-xl)',
        }}
      >
        {/* 头部 */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--spacing-lg)' }}>
          <h2 style={{ margin: 0, fontSize: 'var(--font-size-section-title)', fontFamily: 'var(--font-family-display)', fontWeight: 400 }}>
            导入文档
          </h2>
          <button onClick={onClose} className="gp-btn-ghost" style={{ fontSize: 'var(--font-size-page-title)', padding: '4px 8px', lineHeight: 1 }}>×</button>
        </div>

        {/* Tab 切换 */}
        <div style={{ display: 'flex', gap: '2px', marginBottom: 'var(--spacing-md)', borderBottom: '1px solid var(--color-divider)' }}>
          <button onClick={() => setTab('file')} aria-pressed={tab === 'file'} style={tabStyle(tab === 'file')}>
            文件导入
          </button>
          <button onClick={() => setTab('paste')} aria-pressed={tab === 'paste'} style={tabStyle(tab === 'paste')}>
            粘贴文本
          </button>
          {onExtractSchedule && (
            <button onClick={() => setTab('schedule')} aria-pressed={tab === 'schedule'} style={tabStyle(tab === 'schedule')}>
              提取行动安排
            </button>
          )}
        </div>

        {/* 拖拽区 */}
        {tab === 'file' && (
        <div
          onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={handleDrop}
          onClick={() => fileInputRef.current?.click()}
          style={{
            border: `var(--stroke-heavy) ${dragOver ? 'solid' : 'dashed'} ${dragOver ? 'var(--color-accent)' : 'var(--color-divider)'}`,
            borderRadius: 'var(--radius-card)',
            padding: 'var(--spacing-xl) var(--spacing-lg)',
            textAlign: 'center',
            cursor: 'pointer',
            backgroundColor: dragOver ? 'var(--color-accent-wash)' : 'transparent',
            transition: 'all 180ms ease-out',
            marginBottom: 'var(--spacing-md)',
          }}
        >
          <IconImport size={40} style={{ color: 'var(--color-text-muted)', marginBottom: 'var(--spacing-sm)' }} />
          <p style={{ margin: '0 0 4px', fontSize: 'var(--font-size-body)', color: 'var(--color-ink)' }}>
            拖拽文件到此处，或点击选择
          </p>
          <p style={{ margin: 0, fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
            {INTAKE_ACCEPT_HINT}
          </p>
          <input
            ref={fileInputRef}
            type="file"
            accept={INTAKE_ACCEPT_ATTR}
            multiple
            onChange={handleFileSelect}
            style={FILE_INPUT_STYLE}
          />
        </div>
        )}

        {/* 粘贴文本 */}
        {tab === 'paste' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
            <input
              type="text"
              placeholder="文档标题（可选）"
              value={pasteTitle}
              onChange={(e) => setPasteTitle(e.target.value)}
              style={{
                padding: 'var(--spacing-sm) var(--spacing-md)',
                border: '1px solid var(--color-divider)',
                borderRadius: 'var(--radius-input)',
                fontSize: 'var(--font-size-aux)',
                fontFamily: 'var(--font-family-body)',
                background: 'var(--color-paper)',
                color: 'var(--color-ink)',
                outline: 'none',
              }}
            />
            <textarea
              placeholder="粘贴文档内容…（PDF 可复制文字后粘贴到此处）"
              value={pasteContent}
              onChange={(e) => setPasteContent(e.target.value)}
              rows={8}
              style={{
                padding: 'var(--spacing-sm) var(--spacing-md)',
                border: '1px solid var(--color-divider)',
                borderRadius: 'var(--radius-input)',
                fontSize: 'var(--font-size-aux)',
                fontFamily: 'var(--font-family-body)',
                background: 'var(--color-paper)',
                color: 'var(--color-ink)',
                outline: 'none',
                resize: 'vertical',
                lineHeight: 1.6,
              }}
            />
            <button
              onClick={() => void importPaste()}
              disabled={importing || !pasteContent.trim()}
              className="gp-btn-primary"
              style={{ alignSelf: 'flex-start', padding: 'var(--spacing-xs) var(--spacing-lg)' }}
            >
              {importing ? '导入中…' : '导入'}
            </button>
          </div>
        )}

        {/* 提取行动安排（S3 第三出口：不入库，只提取候选） */}
        {tab === 'schedule' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
            <div
              onDragOver={(e) => { e.preventDefault(); setScheduleDragOver(true); }}
              onDragLeave={() => setScheduleDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setScheduleDragOver(false);
                const file = e.dataTransfer.files?.[0];
                if (file) void handleScheduleFile(file);
              }}
              onClick={() => scheduleInputRef.current?.click()}
              style={{
                border: `var(--stroke-heavy) ${scheduleDragOver ? 'solid' : 'dashed'} ${scheduleDragOver ? 'var(--color-accent)' : 'var(--color-divider)'}`,
                borderRadius: 'var(--radius-card)',
                padding: 'var(--spacing-xl) var(--spacing-lg)',
                textAlign: 'center',
                cursor: scheduleBusy ? 'default' : 'pointer',
                backgroundColor: scheduleDragOver ? 'var(--color-accent-wash)' : 'transparent',
                transition: 'all 180ms ease-out',
              }}
            >
              <IconImport size={40} style={{ color: 'var(--color-text-muted)', marginBottom: 'var(--spacing-sm)' }} />
              <p style={{ margin: '0 0 4px', fontSize: 'var(--font-size-body)', color: 'var(--color-ink)' }}>
                {scheduleBusy ? '正在提取…' : '选择计划、清单或课表'}
              </p>
              <p style={{ margin: 0, fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
                {INTAKE_ACCEPT_HINT}
              </p>
              <input
                ref={scheduleInputRef}
                type="file"
                accept={INTAKE_ACCEPT_ATTR}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void handleScheduleFile(file);
                }}
                style={FILE_INPUT_STYLE}
              />
            </div>
            <p style={{ margin: 0, fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.6 }}>
              这条路径不会把文件存进资料库。它会找出里面写明的作业、测验、考试和截止时间，
              逐条给你确认——只有你点了确认的那条才会变成行动。
            </p>
          </div>
        )}

        {/* 状态提示 */}
        {(importing || extracting) && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', padding: 'var(--spacing-sm) 0', color: 'var(--color-text-muted)', fontSize: 'var(--font-size-aux)' }}>
            <span style={{
              width: 14, height: 14, border: 'var(--stroke-heavy) solid var(--color-divider)',
              borderTopColor: 'var(--color-accent)', borderRadius: '50%',
              animation: 'spin 0.8s linear infinite', display: 'inline-block',
            }} />
            {importing ? '正在导入…' : extractionMsg}
          </div>
        )}

        {error && (
          <p style={{ color: 'var(--color-accent)', fontSize: 'var(--font-size-aux)', margin: 'var(--spacing-sm) 0', lineHeight: 1.6 }}>{error}</p>
        )}

        {!importing && !extracting && extractionMsg && (
          <p style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', margin: 'var(--spacing-sm) 0' }}>{extractionMsg}</p>
        )}

        {/* 已导入列表 */}
        {imported.length > 0 && (
          <div style={{ marginTop: 'var(--spacing-md)' }}>
            <div className="gp-section-label" style={{ marginBottom: 'var(--spacing-sm)' }}>
              已导入 ({imported.length})
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
              {imported.map((doc) => (
                <div key={doc.id} style={{ borderRadius: 'var(--radius-input)', border: '1px solid var(--color-divider)', padding: 'var(--spacing-sm) var(--spacing-md)' }}>
                  <div className="gp-row" style={{ alignItems: 'center' }}>
                    <IconDoc size={16} style={{ color: 'var(--color-accent)', flexShrink: 0 }} />
                    <span className="gp-row-title" style={{ fontSize: 'var(--font-size-aux)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{doc.title}</span>
                    <span className="gp-row-meta" style={{ color: 'var(--color-text-disabled)', fontFamily: 'var(--font-family-mono)', textTransform: 'none', letterSpacing: 0 }}>
                      {doc.format.toUpperCase()} · {doc.contentLength} 字{doc.note ? ` · ${doc.note}` : ''}
                    </span>
                  </div>
                  {doc.warning && (
                    <p style={{ margin: '4px 0 0 24px', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.5 }}>
                      容量提示：{doc.warning}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 底部说明 */}
        <div style={{
          marginTop: 'var(--spacing-lg)', padding: 'var(--spacing-sm) var(--spacing-md)',
          borderLeft: '3px solid var(--color-accent)',
          fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)',
          lineHeight: 1.6,
        }}>
          {tab === 'schedule'
            ? '先在安排表预览。保存来源后，逐条确认才会加入行动。'
            : `文档将作为原始资料保存，带来源和时间标记。当前版本保存在本地存储（约 5MB 全应用共享），过大文件会被拦截并提示；AI 提取的目标和行动只会生成提案，不会自动写入内核——你确认后才生效。可导入格式：${INTAKE_EXTENSIONS.length} 种，含 Word / PDF / Excel / Markdown / 纯文本。`}
        </div>
      </div>
    </div>
  );
}
