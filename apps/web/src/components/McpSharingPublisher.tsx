import { useEffect } from 'react';
import { useKernel } from '../lib/kernel-context';
import {
  MCP_SHARING_EVENT,
  buildActionsPublish,
  buildExperiencePublish,
  buildKnowledgePublish,
  buildTodayPublish,
  buildWeekPublish,
  loadMcpSharing,
  sharingHealth,
  systemTimeZone,
} from '../lib/mcp-sharing';

/**
 * 把「每条连接各自被授权的数据」推到主进程内存，供 MCP 工具读取。
 *
 * 为什么要按连接推、而不是推一份全局快照：
 *  - 每个 AI 客户端是独立授权（工具、对象范围、期限都不同）。若只有一份全局快照，
 *    一个连接能读到什么就取决于「最近一次推送」，A 的范围会被 B 覆盖 —— 这正是
 *    「A 失败不能把 B 数据发给 A」要防的事故。
 *  - 这里按连接组装：pool 模式拿授权池全部；selected 模式只拿主进程记录的 id 白名单。
 *    服务端 tools/call 还会再核一次（对象范围在服务端执行，客户端不能自行扩大）。
 *
 * 新鲜度与失败：
 *  - 10 秒心跳 + 授权/排期变化即推；主进程 90 秒判过期 → 客户端得到「桌面未就绪」。
 *  - 写盘失败（授权范围不可靠）→ 每条连接都推 degraded，主进程立即作废快照，
 *    客户端得到「共享已停止」，而不是旧范围或「今天没有排期」。
 */
interface McpClientRow {
  id: string;
  enabled?: boolean;
  tools?: string[];
  scope_mode?: 'pool' | 'selected';
  action_ids?: string[];
  reflection_ids?: string[];
  knowledge_unit_ids?: string[];
  expires_at?: string | null;
}

interface McpPublishBridge {
  mcpClients?: () => Promise<{ ok?: boolean; clients?: McpClientRow[] }>;
  mcpClientPublish?: (arg: unknown) => Promise<{ ok?: boolean }>;
  mcpPublish?: (arg: unknown) => Promise<{ ok?: boolean }>;
  mcpUnpublish?: () => Promise<{ ok?: boolean }>;
}

function bridge(): McpPublishBridge | null {
  const gp = (window as unknown as { electronAPI?: { gpData?: McpPublishBridge } }).electronAPI?.gpData;
  return gp || null;
}

function pick<T>(rows: T[], mode: 'pool' | 'selected', allow: Set<string>, readId: (row: T) => string | null | undefined): T[] {
  if (mode === 'pool') return rows;
  return rows.filter((r) => {
    const id = readId(r);
    return typeof id === 'string' && allow.has(id);
  });
}

export function McpSharingPublisher() {
  const { kernel } = useKernel();

  useEffect(() => {
    let alive = true;

    const publish = async () => {
      if (!alive) return;
      const api = bridge();
      if (!api?.mcpClients || !api?.mcpClientPublish) return;
      try {
        const sharing = loadMcpSharing();
        const health = sharingHealth();
        const timeZone = systemTimeZone();
        const now = Date.now();
        const actions = kernel.queryContext({ type: 'action', status: 'active' }) as Array<Record<string, unknown>>;
        const reflections = kernel.queryContext({ type: 'reflection', status: 'active' }) as Array<Record<string, unknown>>;
        const units = kernel.queryContext({ type: 'knowledge_unit' }) as Array<Record<string, unknown>>;

        const listed = await api.mcpClients();
        if (!alive) return;
        const clients = Array.isArray(listed?.clients) ? listed.clients : [];
        if (clients.length === 0) {
          // 一条连接都没有：把旧快照收掉，避免残留「上次推送」被读到。
          try { await api.mcpUnpublish?.(); } catch { /* ignore */ }
          return;
        }

        const degraded = !health.ok;
        for (const client of clients) {
          if (!alive) return;
          if (client.enabled === false) continue;
          if (client.expires_at && Date.parse(client.expires_at) <= now) continue;
          const mode = client.scope_mode === 'pool' ? 'pool' : 'selected';
          const actionAllow = new Set(client.action_ids || []);
          const reflectionAllow = new Set(client.reflection_ids || []);
          const unitAllow = new Set(client.knowledge_unit_ids || []);
          const plans = degraded
            ? []
            : pick(
                buildTodayPublish({ now, timeZone, actions, shares: sharing.shares }),
                mode,
                actionAllow,
                (r) => r.action_id,
              );
          // 周视图单独一份：只来自「本周」授权清单，不从今天的清单派生（今日授权不自动扩成整周）。
          const weekPlans = degraded
            ? []
            : pick(
                buildWeekPublish({ now, timeZone, actions, shares: sharing.week || [] }),
                mode,
                actionAllow,
                (r) => r.action_id,
              );
          const actionRows = degraded
            ? []
            : pick(buildActionsPublish({ actions, shares: sharing.shares }), mode, actionAllow, (r) => r.action_id);
          const experienceRows = degraded
            ? []
            : pick(
                buildExperiencePublish({ reflections, shares: sharing.experiences }),
                mode,
                reflectionAllow,
                (r) => r.reflection_id,
              );
          const knowledgeRows = degraded
            ? []
            : pick(
                buildKnowledgePublish({ units, shares: sharing.knowledge }),
                mode,
                unitAllow,
                (r) => r.knowledge_unit_id,
              );
          try {
            await api.mcpClientPublish({
              id: client.id,
              time_zone: timeZone,
              plans,
              week_plans: weekPlans,
              actions: actionRows,
              experiences: experienceRows,
              knowledge: knowledgeRows,
              degraded,
            });
          } catch {
            /* 单条连接推送失败不影响其它连接；主进程会按过期判定它不可用 */
          }
        }
      } catch {
        /* 读取失败时不推，主进程会按过期判定不可用 */
      }
    };

    void publish();
    const timer = window.setInterval(() => { void publish(); }, 10_000);
    const onChange = () => { void publish(); };
    window.addEventListener(MCP_SHARING_EVENT, onChange);
    window.addEventListener('gp:action-schedule-changed', onChange);
    window.addEventListener('gp:action-estimate-hint-changed', onChange);
    window.addEventListener('gp:mcp-clients-changed', onChange);
    window.addEventListener('focus', onChange);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener(MCP_SHARING_EVENT, onChange);
      window.removeEventListener('gp:action-schedule-changed', onChange);
      window.removeEventListener('gp:action-estimate-hint-changed', onChange);
      window.removeEventListener('gp:mcp-clients-changed', onChange);
      window.removeEventListener('focus', onChange);
      try { void bridge()?.mcpUnpublish?.().catch(() => {}); } catch { /* ignore */ }
    };
  }, [kernel]);

  return null;
}
