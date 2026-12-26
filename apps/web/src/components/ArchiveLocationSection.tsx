/**
 * ArchiveLocationSection — 「我的 → 模型与数据 → 档案位置」（S5 只读投影 + S6 迁移执行）。
 *
 * 四态视图（与 docs/ROUND-1-EXPERIENCE-CLOSURE-DESIGN.md §1.2 对齐）：
 *  1. 未迁移 —— 可以生成预览（只读扫描，不写任何东西）；
 *  2. 预览中 —— 分级展示阻断项/待接受项，逐条接受后才能开始；
 *  3. 迁移中 —— 全屏遮罩 + 进度 + 「不要关闭应用」，此期间业务写被程序拒绝；
 *  4. 需重启 —— 凭证已保存，重启后启用正式档案。
 *
 * 边界：renderer 只上报本地存储内容与接受项 id，不接触文件路径、不接触明文密钥；
 * 保存、加密备份、记录推进全部由程序执行。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  buildLegacyMigrationPayload,
  hasMigrationBridge,
  hasMigrationWriteBridge,
  isConvergingStage,
  isMaintenanceStage,
  migrationErrorMessage,
  migrationSessionToken,
  migrationStageCopy,
  readMigrationState,
  readMigrationStatus,
  runMigrationAbort,
  runMigrationBackup,
  runMigrationCommit,
  runMigrationPreview,
  runMigrationVerify,
  acceptMigrationItems,
  beginMigration,
  stageMigrationChunks,
  type MigrationStateView,
  type MigrationStatusView,
} from '../services/migration-bridge';

const CUTOVER_COPY: Record<string, string> = {
  none: '还没换过',
  committed: '已换到正式档案',
  invalid: '换档记录不可信，需要恢复',
  unknown: '状态读不出来',
};

const MANIFEST_COPY: Record<string, string> = {
  absent: '凭证文件不存在',
  unreadable: '凭证文件读不出来',
  bad_envelope: '凭证封套格式不对',
  bad_manifest_schema: '凭证内容不是本版本格式',
  undigestable: '凭证无法计算摘要',
  digest_mismatch: '凭证摘要与内容对不上（可能被改动）',
};

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 'var(--spacing-md)', alignItems: 'baseline', padding: '6px 0' }}>
      <span style={{ minWidth: 132, color: 'var(--color-text-muted)', fontSize: '0.86rem' }}>{label}</span>
      <span style={{ fontSize: '0.86rem', color: 'var(--color-ink)', wordBreak: 'break-word' }}>{children}</span>
    </div>
  );
}

function Button({
  children,
  onClick,
  disabled,
  testid,
  tone = 'primary',
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  testid?: string;
  tone?: 'primary' | 'ghost' | 'danger';
}) {
  return (
    <button
      type="button"
      className={`gp-btn ${tone === 'primary' ? 'gp-btn-primary' : 'gp-btn-ghost'}`}
      data-testid={testid}
      onClick={onClick}
      disabled={disabled}
      style={{
        fontSize: '0.86rem',
        marginRight: 8,
        marginTop: 8,
        ...(tone === 'danger' ? { color: 'var(--danger, #c0392b)' } : null),
      }}
    >
      {children}
    </button>
  );
}

export function ArchiveLocationSection() {
  const [state, setState] = useState<MigrationStateView | null>(null);
  const [status, setStatus] = useState<MigrationStatusView | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [migrationRunning, setMigrationRunning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [message, setMessage] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [acceptedIds, setAcceptedIds] = useState<string[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    const [next, nextStatus] = await Promise.all([readMigrationState(), readMigrationStatus()]);
    setState(next);
    setStatus(nextStatus);
    setFailed(!next);
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  const writeReady = hasMigrationWriteBridge();
  const stage = String(status?.stage || state?.stage || 'unknown');
  // 已是文件模式时迁移没有意义：本区块退回只读展示，不显示任何迁移动作。
  const fileMode = state?.storage_mode === 'file';
  const baseCopy = migrationStageCopy(stage);
  const copy = fileMode
    ? { title: '正式档案（文件模式）', hint: '数据直接存在这台电脑的文件档案里。' }
    : baseCopy;
  const converging = isConvergingStage(stage);
  const maintenance = isMaintenanceStage(stage);
  // 首次点击「开始迁移」时阶段还是 previewed，不能等 load() 回来才判断维护态；
  // migrationRunning 在点击的同一事件里置真，保证遮罩立刻出现且无法重复操作。
  const activeMigration = migrationRunning || (busy !== null && (converging || maintenance));
  const admission = status?.admission || null;
  const grade = admission?.grade || (state?.can_migrate ? 'ready' : null);
  const pendingAccept = useMemo(
    () => (admission?.user_accept_required || []).filter((item) => !item.accepted),
    [admission],
  );

  const runStep = useCallback(
    async (label: string, fn: () => Promise<Record<string, unknown>>) => {
      setBusy(label);
      setMessage(null);
      try {
        const res = await fn();
        if (res && res.ok === false) setMessage({ kind: 'error', text: migrationErrorMessage(res) });
        await load();
        return res;
      } catch (err) {
        setMessage({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
        return { ok: false };
      } finally {
        setBusy(null);
      }
    },
    [load],
  );

  const onPreview = useCallback(async () => {
    setAcceptedIds([]);
    await runStep('preview', async () => runMigrationPreview());
  }, [runStep]);

  const onAccept = useCallback(async () => {
    const ids = acceptedIds.length ? acceptedIds : pendingAccept.map((item) => item.id);
    if (!ids.length) return;
    await runStep('accept', async () => acceptMigrationItems(ids));
  }, [acceptedIds, pendingAccept, runStep]);

  const onBegin = useCallback(async () => {
    setMigrationRunning(true);
    setProgress({ done: 0, total: 0 });
    try {
      await runStep('begin', async () => {
        const payload = await buildLegacyMigrationPayload();
        const begin = await beginMigration(payload);
        if (begin.ok === false) return begin;
        const token = migrationSessionToken(begin);
        if (!token) return { ok: false, code: 'ERR_MIGRATION_TOKEN_MISSING', message: '迁移会话令牌缺失，请刷新后重试' };
        // 维护态已生效：一次性把四个通道全部上报，再走备份/校验。
        const staged = await stageMigrationChunks(payload, token, (done, total) => setProgress({ done, total }));
        if (!staged.ok) return { ok: false, code: 'ERR_MIGRATION_STAGE_FAILED', message: '分块装载失败', ...staged.failed };
        const backup = await runMigrationBackup();
        if (backup.ok === false) return backup;
        return runMigrationVerify();
      });
    } finally {
      setProgress(null);
      setMigrationRunning(false);
    }
  }, [runStep]);

  const onResume = useCallback(async () => {
    setMigrationRunning(true);
    setProgress({ done: 0, total: 0 });
    try {
      await runStep('resume', async () => {
        if (stage === 'maintenance_entered' || stage === 'source_frozen') {
          const payload = await buildLegacyMigrationPayload();
          const begin = await beginMigration(payload);
          if (begin.ok === false) return begin;
          const token = migrationSessionToken(begin);
          if (!token) return { ok: false, code: 'ERR_MIGRATION_TOKEN_MISSING', message: '迁移会话令牌缺失，请刷新后重试' };
          const staged = await stageMigrationChunks(payload, token, (done, total) => setProgress({ done, total }));
          if (!staged.ok) return { ok: false, code: 'ERR_MIGRATION_STAGE_FAILED', message: '分块装载失败', ...staged.failed };
        }
        if (!status?.backup?.verified) {
          const backup = await runMigrationBackup();
          if (backup.ok === false) return backup;
        }
        return runMigrationVerify();
      });
    } finally {
      setProgress(null);
      setMigrationRunning(false);
    }
  }, [runStep, stage, status]);

  const onCommit = useCallback(async () => {
    await runStep('commit', async () => runMigrationCommit());
  }, [runStep]);

  const onAbort = useCallback(async () => {
    await runStep('abort', async () => runMigrationAbort('用户取消'));
  }, [runStep]);

  if (!hasMigrationBridge()) {
    return (
      <p style={{ fontSize: '0.86rem', color: 'var(--color-text-muted)', margin: 0 }}>
        档案状态只在桌面端可读（浏览器预览没有文件档案）。
      </p>
    );
  }

  if (loading) {
    return <p style={{ fontSize: '0.86rem', color: 'var(--color-text-muted)', margin: 0 }}>读取档案状态…</p>;
  }

  if (failed || !state) {
    return (
      <p style={{ fontSize: '0.86rem', color: 'var(--color-text-muted)', margin: 0 }}>
        暂时读不到档案状态。
        <button type="button" className="gp-btn gp-btn-ghost" style={{ marginLeft: 8 }} onClick={() => void load()}>
          重试
        </button>
      </p>
    );
  }

  const finalEmpty = state.final.empty;
  const canPreview = writeReady && (stage === 'not_started' || stage === 'previewed' || stage === 'failed' || stage === 'rolled_back');
  const canBegin = writeReady && (stage === 'previewed' || stage === 'awaiting_confirmation') && grade !== 'blocked';
  const canCommit = writeReady && stage === 'verification_passed';
  const canAbort = writeReady && ['previewed', 'awaiting_confirmation', 'maintenance_entered', 'source_frozen',
    'snapshot_received', 'backup_verified', 'staging_ready'].includes(stage);
  const canResume = writeReady && ['maintenance_entered', 'source_frozen', 'snapshot_received', 'backup_verified', 'staging_ready']
    .includes(stage);

  return (
    <div data-testid="gp-archive-location">
      {activeMigration ? (
        <div
          data-testid="gp-migration-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="档案迁移进行中"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            background: 'rgba(15, 20, 28, 0.72)',
            color: '#fff',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 12,
            textAlign: 'center',
            padding: 24,
          }}
        >
          <strong style={{ fontSize: 20 }}>档案迁移进行中</strong>
          <span style={{ fontSize: 14, opacity: 0.9 }}>
            {maintenance ? copy.hint : '正在把本地记录装入正式档案，期间会暂停其它写入。'}
          </span>
          <span style={{ fontSize: 13, opacity: 0.8 }}>
            {progress && progress.total > 0
              ? `已装载 ${progress.done} / ${progress.total} 块`
              : busy === 'begin' || busy === 'resume'
                ? '正在进入维护态并准备装载…'
                : '正在处理，请稍候…'}
          </span>
          <span style={{ fontSize: 13, color: '#ffd166' }}>不要关闭应用</span>
        </div>
      ) : null}

      <div style={{ display: 'flex', alignItems: 'baseline', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: '1rem' }} data-testid="gp-archive-stage">{copy.title}</strong>
        {maintenance ? (
          <span
            style={{
              fontSize: '0.78rem',
              color: 'var(--danger, #c0392b)',
              border: '1px solid currentColor',
              borderRadius: 999,
              padding: '1px 8px',
            }}
          >
            {activeMigration ? '迁移进行中 · 不要关闭应用' : '维护态'}
          </span>
        ) : null}
        {state.can_migrate && !fileMode ? (
          <span style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>可以迁移</span>
        ) : null}
      </div>

      <p style={{ fontSize: '0.86rem', color: 'var(--color-text-muted)', margin: '6px 0 var(--spacing-sm)' }}>
        {copy.hint}
      </p>

      <Row label="档案位置">
        <span title={state.data_dir_exists ? undefined : '目录还不存在，首次写入时创建'}>
          {state.data_dir_exists ? '已建立' : '尚未建立（首次写入时创建）'}
        </span>
      </Row>
      <Row label="正式档案内容">
        {finalEmpty === true
          ? '空档案，可以安全迁入'
          : finalEmpty === false
            ? `已有内容（${state.final.objectCount ?? '?'} 条记录 / ${state.final.eventCount ?? '?'} 条事件）`
            : '读不到（' + state.final.code + '）'}
      </Row>
      <Row label="切换档案">{CUTOVER_COPY[state.cutover_state] || state.cutover_state}</Row>
      {state.cutover && state.cutover.present && !state.cutover.ok ? (
        <Row label="凭证问题">
          <span style={{ color: 'var(--danger, #c0392b)' }}>
            {MANIFEST_COPY[state.cutover.reason || ''] || state.cutover.reason || '未知'}
          </span>
        </Row>
      ) : null}
      {state.ledger ? (
        <Row label="迁移进度">
          {state.ledger.current_stage || '迁移记录没有阶段'}
          {state.ledger.terminal ? '（已终结）' : ''}
          {state.ledger.updated_at ? ` · 更新于 ${new Date(state.ledger.updated_at).toLocaleString()}` : ''}
          {state.ledger.error ? ` · 停在 ${state.ledger.error.step}` : ''}
        </Row>
      ) : null}
      {status?.backup ? (
        <Row label="加密备份">
          {status.backup.verified ? '已通过恢复演练' : '待校验'}
          {status.backup.backup_ref ? ` · ${status.backup.backup_ref.slice(0, 8)}` : ''}
        </Row>
      ) : null}
      {status && !Array.isArray(status.missing) && Object.keys(status.missing || {}).length > 0 ? (
        <Row label="待装载分块">
          {Object.entries(status.missing).map(([key, idx]) => `${key}#${(idx as number[]).join(',')}`).join('；')}
        </Row>
      ) : null}

      {state.legacy ? (
        <Row label="浏览器旧数据">
          {state.legacy.presentCount === 0
            ? '没有业务数据留在浏览器里'
            : `${state.legacy.presentCount} 项 · 约 ${Math.round(state.legacy.totalBytes / 1024)} KB 待迁移`}
        </Row>
      ) : null}
      {state.legacy && state.legacy.unknownKeys.length > 0 ? (
        <Row label="未登记键">
          <span title={state.legacy.unknownKeys.join('\n')} style={{ color: 'var(--warning, #b7791f)' }}>
            {state.legacy.unknownKeys.length} 个（{state.legacy.unknownKeys.slice(0, 3).join('、')}
            {state.legacy.unknownKeys.length > 3 ? '…' : ''}）需要先登记
          </span>
        </Row>
      ) : null}
      {state.legacy && state.legacy.parseErrors.length > 0 ? (
        <Row label="解析失败">
          <span title={state.legacy.parseErrors.join('\n')} style={{ color: 'var(--warning, #b7791f)' }}>
            {state.legacy.parseErrors.length} 个键的内容无法识别（迁移时会单独存放）
          </span>
        </Row>
      ) : null}

      {!fileMode && state.blockers.length > 0 ? (
        <div style={{ marginTop: 'var(--spacing-sm)' }} data-testid="gp-archive-blockers">
          {state.blockers.map((b) => (
            <p
              key={b.code}
              style={{ fontSize: '0.86rem', color: 'var(--danger, #c0392b)', margin: '2px 0' }}
            >
              · {b.message}
            </p>
          ))}
        </div>
      ) : null}

      {admission && admission.blocking.length > 0 ? (
        <div data-testid="gp-migration-blocking" style={{ marginTop: 'var(--spacing-sm)' }}>
          {admission.blocking.map((item) => (
            <p key={item.id} style={{ fontSize: '0.86rem', color: 'var(--danger, #c0392b)', margin: '2px 0' }}>
              · 阻断：{item.message}
            </p>
          ))}
        </div>
      ) : null}

      {admission && admission.user_accept_required.length > 0 ? (
        <div data-testid="gp-migration-accept-list" style={{ marginTop: 'var(--spacing-sm)' }}>
          <div style={{ fontSize: '0.86rem', color: 'var(--color-text-muted)', marginBottom: 4 }}>
            需要你逐条确认（{admission.summary.accepted} / {admission.summary.user_accept_required} 已接受）：
          </div>
          {admission.user_accept_required.map((item) => (
            <label
              key={item.id}
              style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '3px 0', fontSize: '0.86rem' }}
            >
              <input
                type="checkbox"
                data-testid={`gp-migration-accept-${item.id}`}
                checked={item.accepted || acceptedIds.includes(item.id)}
                disabled={item.accepted || busy !== null}
                onChange={(ev) => {
                  setAcceptedIds((prev) => (ev.target.checked ? [...prev, item.id] : prev.filter((x) => x !== item.id)));
                }}
              />
              <span>{item.message}</span>
            </label>
          ))}
        </div>
      ) : null}

      {message ? (
        <p
          data-testid="gp-migration-message"
          style={{
            fontSize: '0.86rem',
            margin: '8px 0 0',
            color: message.kind === 'error' ? 'var(--danger, #c0392b)' : 'var(--color-text-muted)',
          }}
        >
          {message.text}
        </p>
      ) : null}

      {!fileMode ? (
      <div style={{ marginTop: 'var(--spacing-sm)' }}>
        <Button testid="gp-migration-preview" onClick={() => void onPreview()} disabled={!canPreview || busy !== null}>
          {busy === 'preview' ? '正在生成预览…' : '生成迁移预览'}
        </Button>
        {pendingAccept.length > 0 ? (
          <Button testid="gp-migration-accept" onClick={() => void onAccept()} disabled={busy !== null}>
            {busy === 'accept' ? '正在接受…' : `接受所选（${acceptedIds.length || pendingAccept.length} 项）`}
          </Button>
        ) : null}
        <Button testid="gp-migration-begin" onClick={() => void onBegin()} disabled={!canBegin || busy !== null || pendingAccept.length > 0}>
          {busy === 'begin' ? '正在迁移…' : '开始迁移'}
        </Button>
        {canResume ? (
          <Button testid="gp-migration-resume" onClick={() => void onResume()} disabled={busy !== null}>
            {busy === 'resume' ? '正在继续…' : '继续未完成步骤'}
          </Button>
        ) : null}
        <Button testid="gp-migration-commit" onClick={() => void onCommit()} disabled={!canCommit || busy !== null}>
          {busy === 'commit' ? '正在提交…' : '提交切换'}
        </Button>
        <Button testid="gp-migration-abort" tone="danger" onClick={() => void onAbort()} disabled={!canAbort || busy !== null}>
          取消迁移
        </Button>
        <Button testid="gp-migration-refresh" tone="ghost" onClick={() => void load()} disabled={busy !== null}>
          刷新
        </Button>
      </div>
      ) : null}

      {fileMode ? null : (
        <p style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)', marginTop: 'var(--spacing-sm)' }}>
          {maintenance
            ? '迁移期间已暂停写入，避免两套档案同时改动同一份数据。'
            : stage === 'restart_required'
              ? '换档已经写好了。请重启应用完成切换：重启时会再核一次，通过后才启用正式档案。'
              : '预览只读，不会改动任何数据；只有你点「开始迁移」后，才会真正写入正式档案。'}
        </p>
      )}
    </div>
  );
}
