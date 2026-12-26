import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { migrateLegacyKey } from './lib/secure-keys';
import { applyPendingRestore } from './lib/restore-boot';
import { recoverQueuedRuns, startQueueHeartbeat } from './lib/agent-run-queue';
import { resetMcpSharingSession } from './lib/mcp-sharing';
import './styles/global.css';
import './styles/reading.css';

// M0.5：启动即迁移旧明文密钥（失败保留明文并报错，绝不静默删除）
void migrateLegacyKey();

// A2：运行队列在本进程里重新开始。上一次没跑完的排队项一律标成「需要重新确认」——
// 旧票据、旧预览承诺都随进程消失，绝不能让它们自动重发。
recoverQueuedRuns();
startQueueHeartbeat();

// TimeRing MCP：重启默认关闭并清掉临时授权（共享清单只活在这一次会话里）。
resetMcpSharingSession();

// B 包：备份恢复在本机覆盖层与正式档案两侧一起落地，必须在任何内核读取之前完成。
// 主进程已在启动时把备份档案放进 staging，这里写覆盖层；两侧都成功才切换。
void (async () => {
  const result = await applyPendingRestore();
  (window as unknown as { __gpRestoreResult?: unknown }).__gpRestoreResult = result;
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>,
  );
})();
