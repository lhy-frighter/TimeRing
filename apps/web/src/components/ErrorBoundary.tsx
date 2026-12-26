// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage/IndexedDB），不具 hard-delete 资格。
// 复判裁决：Browser 持久化整组豁免，逐写点不接入 PersistenceGate。

/**
 * ErrorBoundary — 渲染错误兜底。
 * 白屏是最坏的失败模式：用户应当至少看到"发生了什么 + 数据还在 + 怎么办"。
 */
import React from 'react';

interface Props { children: React.ReactNode }
interface State { error: Error | null }

export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // 控制台留痕（桌面版 main.cjs 会把 renderer error 转发到主进程日志）
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{
          minHeight: '100vh',
          display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
          gap: 'var(--spacing-md)',
          padding: 'var(--spacing-xl)',
          backgroundColor: 'var(--color-paper)',
          color: 'var(--color-ink)',
          fontFamily: 'var(--font-family-body)',
          textAlign: 'center',
        }}>
          <h1 style={{ margin: 0, fontFamily: 'var(--font-family-display)', fontWeight: 400, fontSize: 'var(--font-size-page-title)' }}>
            界面出了点问题，但你的数据还在
          </h1>
          <p style={{ margin: 0, fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', maxWidth: 480, lineHeight: 1.7 }}>
            所有记录都安全地保存在本机。这个错误通常是应用版本与本地缓存不同步导致的。
          </p>
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)', flexWrap: 'wrap', justifyContent: 'center' }}>
            <button
              onClick={() => {
                // 清除派生视图缓存（非事实来源，可安全重建）——修复多数"旧缓存 vs 新版本"问题
                try { localStorage.removeItem('gp:view-cache'); } catch { /* ignore */ }
                window.location.reload();
              }}
              className="gp-btn-primary"
              style={{ minHeight: '36px', padding: '0 var(--spacing-lg)' }}
            >
              清除界面缓存并重试
            </button>
            <button
              onClick={() => this.setState({ error: null })}
              className="gp-btn-secondary"
              style={{ minHeight: '36px', padding: '0 var(--spacing-lg)' }}
            >
              直接重试
            </button>
          </div>
          <details style={{ maxWidth: 640, width: '100%', textAlign: 'left' }}>
            <summary style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', cursor: 'pointer' }}>
              技术详情（反馈问题时请附上）
            </summary>
            <pre style={{
              marginTop: 'var(--spacing-sm)', padding: 'var(--spacing-sm)',
              backgroundColor: 'var(--color-washi)', borderRadius: 'var(--radius-tag)',
              fontSize: 'var(--font-size-micro)', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
              color: 'var(--color-text-muted)',
            }}>
              {String(this.state.error && this.state.error.stack ? this.state.error.stack : this.state.error)}
            </pre>
          </details>
        </div>
      );
    }
    return this.props.children;
  }
}
