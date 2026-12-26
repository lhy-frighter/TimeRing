/**
 * BackupRestorePanel — 备份与恢复（B 包·数据主权）。
 *
 * 恢复拆成三段，避免「档案是旧的、本机排期是新的」半截状态：
 *   1. 选文件（程序只读预检：逐文件 sha256、覆盖层清单、排除项，零写入）
 *   2. 用户看清「会改什么」后明确确认 → 只暂存 pending，业务值一个字节不动
 *   3. 下次启动第一段脚本同时写本机覆盖层与切换正式档案；任一侧失败两侧回原状
 *
 * 导出同样把正式档案与本机受管设置一起打包，并明确写出不包含密钥与运行期缓存。
 */
import { useEffect, useState } from 'react';

interface OverlayEntry {
  key: string;
  label: string;
  group: string;
  present: boolean;
  bytes: number;
}

interface Inspection {
  token: string;
  file_name: string;
  created_at: string | null;
  app_version: string | null;
  file_count: number;
  bundle_bytes: number;
  plaintext: boolean;
  overlay: OverlayEntry[];
  overlay_dropped: string[];
  excluded: { group: string; reason: string }[];
  affected: string;
  missing: string;
}

interface LastResult {
  ok?: boolean;
  restored_files?: number;
  overlay_keys?: number;
  reason?: string;
  rolled_back?: boolean;
  applied_at?: string;
}

interface GpDataBridge {
  backupExport?: (arg: { rendererStorage: Record<string, string> }) => Promise<{
    ok?: boolean; canceled?: boolean; path?: string; file_count?: number; bytes?: number;
    renderer_keys?: number; overlay?: OverlayEntry[]; excluded?: { group: string; reason: string }[];
    code?: string; message?: string;
  }>;
  backupInspect?: () => Promise<{
    ok?: boolean; canceled?: boolean; inspection?: Inspection; code?: string; message?: string;
  }>;
  backupCommit?: (arg: { token: string; currentRendererStorage: Record<string, string> }) => Promise<{
    ok?: boolean; staged?: boolean; restart_required?: boolean; restored_files?: number;
    overlay?: OverlayEntry[]; overlay_dropped?: string[]; created_at?: string | null;
    code?: string; message?: string;
  }>;
  backupCancel?: (arg: { token: string }) => Promise<{ ok?: boolean }>;
  backupRestoreResult?: () => Promise<{ ok?: boolean; result?: LastResult | null }>;
}

function bridge(): GpDataBridge | null {
  const gp = (window as unknown as { electronAPI?: { gpData?: GpDataBridge } }).electronAPI?.gpData;
  return gp || null;
}

function rendererStorage(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith('gp:')) continue;
      const value = localStorage.getItem(key);
      if (typeof value === 'string') out[key] = value;
    }
  } catch (_) { /* 隐私模式下读不到就导出空覆盖层，仍保留档案本体 */ }
  return out;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function formatWhen(iso: string | null): string {
  if (!iso) return '未记录时间';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN');
}

const aux: React.CSSProperties = { margin: 0, fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' };
const ink: React.CSSProperties = { margin: 0, fontSize: 'var(--font-size-aux)', color: 'var(--color-ink)' };

export function BackupRestorePanel() {
  const [busy, setBusy] = useState<'export' | 'inspect' | 'commit' | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [staged, setStaged] = useState<{ files: number; overlay: OverlayEntry[]; created_at: string | null } | null>(null);
  const [lastResult, setLastResult] = useState<LastResult | null>(null);

  useEffect(() => {
    const api = bridge();
    if (!api?.backupRestoreResult) return;
    let alive = true;
    void api.backupRestoreResult().then((res) => {
      if (alive && res && res.ok && res.result) setLastResult(res.result);
    }).catch(() => { /* 读不到上次结果不影响本次操作 */ });
    return () => { alive = false; };
  }, []);

  async function onExport() {
    const api = bridge();
    if (!api?.backupExport) {
      setError('这个环境不支持本机备份（需要桌面版）。');
      return;
    }
    setBusy('export');
    setError(null);
    setStatus(null);
    try {
      const res = await api.backupExport({ rendererStorage: rendererStorage() });
      if (res.canceled) return;
      if (!res.ok) {
        setError(res.message || '导出没有完成。');
        return;
      }
      const keys = (res.overlay || []).filter((item) => item.present).length;
      setStatus(`已导出 ${res.file_count ?? 0} 个档案文件、${keys} 项本机受管设置（${formatBytes(res.bytes ?? 0)}）。备份是明文 JSON，请自行妥善保管。`);
    } catch (e) {
      setError('导出失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(null);
    }
  }

  async function onInspect() {
    const api = bridge();
    if (!api?.backupInspect) {
      setError('这个环境不支持本机恢复（需要桌面版）。');
      return;
    }
    setBusy('inspect');
    setError(null);
    setStatus(null);
    setStaged(null);
    setInspection(null);
    try {
      const res = await api.backupInspect();
      if (res.canceled) return;
      if (!res.ok || !res.inspection) {
        setError(res.message || '预检没有完成。');
        return;
      }
      setInspection(res.inspection);
    } catch (e) {
      setError('预检失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(null);
    }
  }

  async function onCancelInspection() {
    const api = bridge();
    const token = inspection?.token;
    setInspection(null);
    if (api?.backupCancel && token) {
      try { await api.backupCancel({ token }); } catch (_) { /* 取消只是清掉预检票据 */ }
    }
  }

  async function onCommit() {
    const api = bridge();
    if (!api?.backupCommit || !inspection) return;
    setBusy('commit');
    setError(null);
    try {
      const res = await api.backupCommit({ token: inspection.token, currentRendererStorage: rendererStorage() });
      if (!res.ok) {
        setError(res.message || '恢复没有完成。');
        return;
      }
      setStaged({
        files: res.restored_files ?? inspection.file_count,
        overlay: res.overlay || inspection.overlay,
        created_at: res.created_at ?? inspection.created_at,
      });
      setInspection(null);
      setStatus('已暂存恢复内容。现在还没有改动任何档案或排期；请完全退出并重新打开应用，启动时会一起写入。');
    } catch (e) {
      setError('恢复失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div data-testid="gp-backup-panel" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
      <p style={aux}>
        备份包含档案和本机设置（排期与已结算耗时、参考时长、经验召回、场景提醒、外观、模型配置；不含 API 密钥）。
        恢复前先预检，确认后才暂存；下次启动时一起生效，任一侧失败就整体还原。
      </p>
      <div style={{ display: 'flex', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
        <button
          type="button"
          className="gp-btn-secondary"
          data-testid="gp-backup-export"
          disabled={busy !== null}
          onClick={() => void onExport()}
        >
          {busy === 'export' ? '正在导出…' : '导出备份'}
        </button>
        <button
          type="button"
          className="gp-btn-secondary"
          data-testid="gp-backup-inspect"
          disabled={busy !== null}
          onClick={() => void onInspect()}
        >
          {busy === 'inspect' ? '正在预检…' : '选择备份并预检'}
        </button>
      </div>

      {inspection && (
        <div
          data-testid="gp-backup-inspection"
          style={{ border: '1px solid var(--color-line, #d9d2c7)', borderRadius: 8, padding: 'var(--spacing-sm)', display: 'flex', flexDirection: 'column', gap: 6 }}
        >
          <p style={{ ...ink, fontWeight: 600 }}>恢复预检（还没有写入任何东西）</p>
          <p style={aux} data-testid="gp-backup-inspection-summary">
            来源：{inspection.file_name} · 备份于 {formatWhen(inspection.created_at)}
            {inspection.app_version ? ` · 版本 ${inspection.app_version}` : ''} · 档案 {inspection.file_count} 个文件 · {formatBytes(inspection.bundle_bytes)}
          </p>
          <p style={aux} data-testid="gp-backup-inspection-overlay">
            会一起写回的本机设置：
            {inspection.overlay.filter((item) => item.present).map((item) => item.label).join('、') || '（这份备份里没有受管设置）'}
          </p>
          {inspection.overlay_dropped.length > 0 && (
            <p style={{ ...aux, color: 'var(--color-accent)' }} data-testid="gp-backup-inspection-drop">
              以下项超出大小限制，未被备份包含：{inspection.overlay_dropped.join('、')}
            </p>
          )}
          <p style={aux} data-testid="gp-backup-inspection-excluded">
            不包含：{inspection.excluded.map((item) => item.group).join('、')}。{inspection.missing}
          </p>
          <p style={aux} data-testid="gp-backup-inspection-affected">{inspection.affected}</p>
          <p style={{ ...aux, color: 'var(--color-accent)' }}>备份是明文 JSON，里面可能有你的行动与复盘原文，请只放在自己信任的位置。</p>
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
            <button type="button" className="gp-btn-secondary" data-testid="gp-backup-confirm" disabled={busy !== null} onClick={() => void onCommit()}>
              {busy === 'commit' ? '正在暂存…' : '确认恢复（下次启动生效）'}
            </button>
            <button type="button" className="gp-btn-secondary" data-testid="gp-backup-cancel" disabled={busy !== null} onClick={() => void onCancelInspection()}>
              先不恢复
            </button>
          </div>
        </div>
      )}

      {staged && (
        <div data-testid="gp-backup-staged" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <p style={ink}>
            已暂存 {staged.files} 个档案文件与 {staged.overlay.filter((item) => item.present).length} 项本机设置（备份于 {formatWhen(staged.created_at)}）。
          </p>
          <p style={aux}>现在还没有改动任何数据；请完全退出并重新打开应用。启动时先把当前档案整目录留底，再写入备份内容。</p>
        </div>
      )}

      {lastResult && (
        <p
          data-testid="gp-backup-last-result"
          style={{ ...aux, color: lastResult.ok ? 'var(--color-text-muted)' : 'var(--color-accent)' }}
        >
          {lastResult.ok
            ? `上次启动已恢复 ${lastResult.restored_files ?? 0} 个档案文件与 ${lastResult.overlay_keys ?? 0} 项本机设置（${formatWhen(lastResult.applied_at || null)}）。`
            : `上次恢复没有落地，已回退到恢复前的状态（原因：${lastResult.reason || '未知'}）。现有档案与排期没有被改动。`}
        </p>
      )}

      {status && <p role="status" data-testid="gp-backup-status" style={ink}>{status}</p>}
      {error && <p role="alert" data-testid="gp-backup-error" style={{ ...aux, color: 'var(--color-accent)' }}>{error}</p>}
    </div>
  );
}
