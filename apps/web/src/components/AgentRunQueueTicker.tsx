import { useEffect } from 'react';
import { pumpQueue, readQueuedRuns, scheduleQueuePump } from '../lib/agent-run-queue';

/**
 * 队列的心跳。
 *
 * 为什么需要它：队列只在「有人入队 / 有人点启动」时被推一下。应用重载（或长时间
 * 停在页面上）之后，排在后面的那件会一直停在 pending —— 用户以为它在跑，实际没动。
 * 这里只做一件事：只要队列里还有活着的条目，就按固定间隔推一拍。
 *
 * 不做的事：不代替用户确认（needs_confirm 的条目由 pump 判定，不会自动外发），
 * 不重放旧票据，不写任何业务数据。
 */
const TICK_MS = 5000;

export function AgentRunQueueTicker() {
  useEffect(() => {
    let timer: number | null = null;
    let stopped = false;

    const tick = () => {
      if (stopped) return;
      try {
        const entries = readQueuedRuns();
        const live = entries.some((e) => e.status === 'pending' || e.status === 'running' || e.status === 'starting');
        if (live) {
          scheduleQueuePump(0);
          void pumpQueue();
        }
      } catch {
        // 读不到队列就等下一拍：不猜、不动数据。
      }
      timer = window.setTimeout(tick, TICK_MS);
    };

    timer = window.setTimeout(tick, 1200);
    return () => {
      stopped = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);
  return null;
}