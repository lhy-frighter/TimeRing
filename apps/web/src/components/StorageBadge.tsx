/**
 * StorageBadge — W3 桌面自用验收入口（S5 扩展：档案状态）。
 *
 * 侧栏底部常驻徽标：显示当前档案的存储模式、**档案迁移状态**与 growth-data 位置，
 * 让「我打开的是哪个档案、数据写在哪里、要不要迁移」一眼可见。
 * 只读 gp:data:session 的展示字段（同一次调用里已带 migration 投影），不触碰业务数据。
 */
import { useEffect, useState } from 'react';
import {
  readLegacyKeyDigests,
  migrationStageCopy,
  type MigrationStateView,
} from '../services/migration-bridge';

type SessionInfo = {
  ok?: boolean;
  mode?: string;
  data_dir?: string;
  user_data?: string;
  migration?: MigrationStateView;
};

function baseName(p: string | undefined): string {
  if (!p) return '';
  const norm = p.replace(/[\\/]+$/, '');
  const idx = Math.max(norm.lastIndexOf('\\'), norm.lastIndexOf('/'));
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function StorageBadge({ compact = false }: { compact?: boolean }) {
  const [info, setInfo] = useState<SessionInfo | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const api = (window as unknown as {
          electronAPI?: { gpData?: { session(legacyKeys?: unknown): Promise<SessionInfo> } };
        }).electronAPI;
        // 同一次调用拿模式 + 迁移投影；键摘要只给程序判注册状态，值不出 renderer
        const s = await api?.gpData?.session(readLegacyKeyDigests());
        if (alive && s) setInfo(s);
      } catch { if (alive) setFailed(true); }
    })();
    return () => { alive = false; };
  }, []);

  // W3 验收入口口径：徽标必须直接说出"存储模式 + 档案目录"（文件模式 · growth-data），
  // 迁移状态只作补充；不要把模式名缩成"本地"，否则用户看不出数据到底写在哪套权限下。
  const mode = failed
    ? '读取失败'
    : info?.mode === 'file'
      ? '文件模式'
      : info?.mode === 'legacy'
        ? '浏览器本地'
        : '读取中…';
  const dir = baseName(info?.data_dir) || baseName(info?.user_data) || '—';
  const full = info?.data_dir || info?.user_data || '';
  const stage = info?.migration?.stage;
  const stageCopy = migrationStageCopy(stage);
  // 只有还在浏览器本地时才谈「迁移状态」；文件模式已经是正式档案，再写「未迁移」会误导。
  const showMigration = info?.mode === 'legacy' && !!info?.migration;
  const legacyCount = info?.migration?.legacy?.presentCount;
  const title = [
    full ? `档案数据目录：${full}` : null,
    showMigration ? `档案状态：${stageCopy.title}——${stageCopy.hint}` : null,
    typeof legacyCount === 'number' ? `本地数据：${legacyCount} 项尚未迁移` : null,
  ].filter(Boolean).join('\n') || undefined;

  if (compact) {
    return (
      <span className="gp-storage-compact" title={title} data-test-id="gp-storage-badge">
        {mode}
        {info?.mode === 'file' ? ' · 本机档案' : dir !== '—' ? ` · ${dir}` : ''}
        {showMigration ? ` · ${stageCopy.title}` : ''}
      </span>
    );
  }

  return (
    <div className="gp-storage-badge" title={title} data-test-id="gp-storage-badge">
      <strong>当前档案</strong>
      <span>
        {mode}
        {dir !== '—' ? ` · ${dir}` : ''}
      </span>
      {showMigration ? (
        <span data-testid="gp-storage-badge-stage">档案状态：{stageCopy.title}</span>
      ) : null}
    </div>
  );
}