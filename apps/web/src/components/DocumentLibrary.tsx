/**
 * DocumentLibrary — 文档库视图
 *
 * Phase 6：展示已导入文档列表、摘要、结构信息，支持删除（派生删除）。
 * v2 方向（不实现）：三栏工作台、五视图、目录树、思维图、知识点逐条确认。
 */
import { useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { IconDoc } from '../components/icons';
import { timeAgo } from '../lib/format';
import type { Document, DerivedArtifact } from '@growth-partner/kernel';

interface Props {
  onClose: () => void;
}

export function DocumentLibrary({ onClose }: Props) {
  const { kernel, commit } = useKernel();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [, forceUpdate] = useState(0);

  const documents = kernel.listDocuments() as Document[];
  const selected = selectedId ? (kernel.readContext(selectedId) as Document | null) : null;
  const artifacts = selectedId ? kernel.getDocumentArtifacts(selectedId) as DerivedArtifact[] : [];

  function handleDelete(docId: string) {
    kernel.deleteDocumentWithArtifacts(docId, false);
    commit();
    setConfirmDelete(null);
    setSelectedId(null);
    forceUpdate(n => n + 1);
  }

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
          width: '100%', maxWidth: '720px',
          maxHeight: '80vh', overflow: 'hidden',
          display: 'flex', flexDirection: 'column',
        }}
      >
        {/* 头部 */}
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          padding: 'var(--spacing-lg) var(--spacing-xl)',
          borderBottom: '1px solid var(--color-divider)',
        }}>
          <h2 style={{ margin: 0, fontSize: 'var(--font-size-section-title)', fontFamily: 'var(--font-family-display)', fontWeight: 400 }}>
            资料库
          </h2>
          <button onClick={onClose} className="gp-btn-ghost" style={{ fontSize: 'var(--font-size-page-title)', padding: '4px 8px', lineHeight: 1 }}>×</button>
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: 'var(--spacing-lg) var(--spacing-xl)' }}>
          {documents.length === 0 ? (
            <div style={{ textAlign: 'center', padding: 'var(--spacing-xl) 0', color: 'var(--color-text-muted)' }}>
              <p style={{ fontSize: 'var(--font-size-body)', marginBottom: 'var(--spacing-sm)' }}>
                资料库还是空的
              </p>
              <p style={{ fontSize: 'var(--font-size-aux)' }}>
                在知识页点「导入文档」，添加笔记、项目资料或计划。
              </p>
            </div>
          ) : selected ? (
            /* 文档详情 */
            <div>
              <button
                onClick={() => setSelectedId(null)}
                className="gp-btn-ghost"
                style={{ fontSize: 'var(--font-size-aux)', padding: '4px 0', marginBottom: 'var(--spacing-md)' }}
              >
                ← 返回列表
              </button>

              <h3 style={{ margin: '0 0 var(--spacing-xs)', fontSize: 'var(--font-size-card-title)', fontFamily: 'var(--font-family-display)', fontWeight: 400 }}>
                {selected.title}
              </h3>
              <div className="gp-row-meta" style={{ marginBottom: 'var(--spacing-md)', display: 'flex', gap: 'var(--spacing-md)', textTransform: 'none', letterSpacing: '0.06em' }}>
                <span>{(selected.original_format || 'txt').toUpperCase()}</span>
                <span>{selected.file_size ? `${Math.round(selected.file_size / 1024)} KB` : `${selected.content.length} 字`}</span>
                <span>{timeAgo(selected.created_at)}</span>
                {selected.structure?.headings.length ? <span>{selected.structure.headings.length} 个标题</span> : null}
                {selected.structure?.paragraphs.length ? <span>{selected.structure.paragraphs.length} 段</span> : null}
              </div>

              {/* 摘要 */}
              {artifacts.filter(a => (a as DerivedArtifact).artifact_type === 'summary').map(summary => (
                <div key={summary.id} className="gp-quote" style={{
                  fontSize: 'var(--font-size-aux)',
                  lineHeight: 1.6,
                  marginBottom: 'var(--spacing-md)',
                  fontStyle: 'normal',
                  fontFamily: 'var(--font-family-body)',
                }}>
                  <div className="gp-section-label" style={{ marginBottom: '4px' }}>
                    AI 摘要 · {summary.model_used || '规则'} · v{summary.version}
                  </div>
                  {summary.content}
                </div>
              ))}

              {/* 原稿预览 */}
              <div style={{
                padding: 'var(--spacing-md)',
                border: '1px solid var(--color-divider)',
                borderRadius: 'var(--radius-card)',
                backgroundColor: 'var(--color-paper)',
                maxHeight: '300px', overflowY: 'auto',
                fontSize: 'var(--font-size-aux)',
                lineHeight: 1.7,
                whiteSpace: 'pre-wrap',
                fontFamily: 'var(--font-family-body)',
                color: 'var(--color-ink)',
                marginBottom: 'var(--spacing-md)',
              }}>
                {selected.content.slice(0, 2000)}
                {selected.content.length > 2000 && '\n\n…（内容已截断，完整内容已保存）'}
              </div>

              {/* 删除按钮 */}
              {confirmDelete === selected.id ? (
                <div style={{
                  padding: 'var(--spacing-md)',
                  border: 'var(--stroke-main) solid var(--color-accent)',
                  borderRadius: 'var(--radius-tag)',
                  backgroundColor: 'var(--color-accent-wash)',
                }}>
                  <p style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-aux)' }}>
                    确认删除《{selected.title}》？关联的 {artifacts.length} 个派生物（摘要等）将同步删除，此操作不可撤销。
                  </p>
                  <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
                    <button
                      onClick={() => handleDelete(selected.id)}
                      className="gp-btn-primary"
                      style={{ padding: '4px 16px', fontSize: 'var(--font-size-aux)' }}
                    >
                      确认删除
                    </button>
                    <button
                      onClick={() => setConfirmDelete(null)}
                      className="gp-btn-secondary"
                      style={{ padding: '4px 16px', fontSize: 'var(--font-size-aux)' }}
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  onClick={() => setConfirmDelete(selected.id)}
                  className="gp-btn-ghost"
                  style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-accent)' }}
                >
                  删除此文档
                </button>
              )}
            </div>
          ) : (
            /* 文档列表 — 编辑型目录行（编号 + 衬线标题 + 右侧元信息） */
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              {documents.map((doc, idx) => {
                const docArtifacts = kernel.getDocumentArtifacts(doc.id);
                const hasSummary = docArtifacts.some(a => (a as DerivedArtifact).artifact_type === 'summary');
                return (
                  <button
                    key={doc.id}
                    onClick={() => setSelectedId(doc.id)}
                    className="gp-row"
                    style={{ alignItems: 'center', cursor: 'pointer', width: '100%' }}
                  >
                    <span className="gp-row-index">{String(idx + 1).padStart(2, '0')}</span>
                    <IconDoc size={16} style={{ color: 'var(--color-accent)', flexShrink: 0, alignSelf: 'center' }} />
                    <span className="gp-row-title" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {doc.title}
                    </span>
                    <span className="gp-row-meta" style={{ textTransform: 'none', letterSpacing: '0.06em' }}>
                      {(doc.original_format || 'txt').toUpperCase()} · {timeAgo(doc.created_at)}
                      {hasSummary && ' · 有摘要'}
                      {doc.structure?.headings.length ? ` · ${doc.structure.headings.length} 标题` : ''}
                    </span>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--color-text-muted)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, alignSelf: 'center' }}>
                      <polyline points="9 18 15 12 9 6" />
                    </svg>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
