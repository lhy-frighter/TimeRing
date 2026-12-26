// @persistence-group: browser_storage
/**
 * 备份恢复的 renderer 半边：在应用第一段脚本里、任何内核读取之前执行。
 *
 * 主进程在启动时已把备份的正式档案写进 growth-data.restore-staging-*，正式档案
 * 一个字节都没动。这里负责另一半：把备份里的本机受管设置写入 localStorage，
 * 逐键回读校验。两侧都成功才让主进程 swap；任何一侧失败，主进程丢弃 staging，
 * 这里再把覆盖层写回恢复前的值——用户不会得到「档案是旧的、排期是新的」的半截状态。
 *
 * 受管键白名单由主进程下发（不在这里重复维护），范围外的键（缓存、密钥、旧会话）一律不碰。
 */

interface RestoreBridge {
  restoreBootPlan?: () => Promise<{
    ok?: boolean; pending?: boolean;
    overlay?: Record<string, string>;
    previous_overlay?: Record<string, string>;
    managed_keys?: string[];
    applied_at?: string;
    files?: number;
  }>;
  restoreBootCommit?: (arg: { ok: boolean; failed_keys: string[] }) => Promise<{
    ok?: boolean; code?: string; restored_files?: number; previous_overlay?: Record<string, string>;
  }>;
}

function bridge(): RestoreBridge | null {
  const gp = (window as unknown as { electronAPI?: { gpData?: RestoreBridge } }).electronAPI?.gpData;
  return gp || null;
}

function writeOverlay(values: Record<string, string>, managed: string[]): string[] {
  const failed: string[] = [];
  for (const key of managed) {
    if (!Object.prototype.hasOwnProperty.call(values, key)) {
      try { localStorage.removeItem(key); } catch (_) { failed.push(key); }
    }
  }
  for (const [key, value] of Object.entries(values)) {
    if (!managed.includes(key)) continue;
    try {
      localStorage.setItem(key, value);
      if (localStorage.getItem(key) !== value) failed.push(key);
    } catch (_) {
      failed.push(key);
    }
  }
  return failed;
}

/** 返回本次启动是否发生了恢复落地，供页面顶部提示。 */
export async function applyPendingRestore(): Promise<{ restored: boolean; files?: number; rolledBack?: boolean }> {
  const api = bridge();
  if (!api?.restoreBootPlan || !api.restoreBootCommit) return { restored: false };
  let plan = null;
  try { plan = await api.restoreBootPlan(); } catch (_) { return { restored: false }; }
  if (!plan || plan.ok !== true || plan.pending !== true) return { restored: false };
  const managed = Array.isArray(plan.managed_keys) ? plan.managed_keys : [];
  const overlay = plan.overlay || {};
  const failed = writeOverlay(overlay, managed);
  let committed = null;
  try {
    committed = await api.restoreBootCommit({ ok: failed.length === 0, failed_keys: failed });
  } catch (_) {
    committed = { ok: false };
  }
  if (committed && committed.ok === true) {
    return { restored: true, files: committed.restored_files ?? plan.files ?? 0 };
  }
  // 主进程没有落地：把覆盖层还原成恢复前的样子，保证两侧仍是同一版本。
  const previous = (committed && committed.previous_overlay) || plan.previous_overlay || {};
  writeOverlay(previous, managed);
  return { restored: false, rolledBack: true };
}
