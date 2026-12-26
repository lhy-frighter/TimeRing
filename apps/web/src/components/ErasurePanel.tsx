import { useCallback, useEffect, useState } from 'react';
import { Card } from './Card';
import { routeAfterExecute, routeAfterPoll } from '../lib/erasure-routing';
import { captureErasureTargets, requestLocalErasureConverge } from '../lib/local-erasure';

/**
 * M3·D3b-5 彻底删除 UI（设计稿 v1.0 S1–S6）。
 *
 * 纪律：
 * - 措辞即语义：hard_delete=true 才允许"不可恢复/彻底删除"；子集擦除只说
 *   "已擦除/已 redact"；HMAC 一律称"完整性验证"；失败只给脱敏诊断与重新登记。
 * - 危险分级：global+hard_delete 需要短语确认（S3-b）；其余一次明确确认。
 * - 确认键永不与预览同屏竞争注意力：预览页按钮只进入确认页。
 * - 本组件经 preload 白名单桥调用程序：新增 execute-erasure / erasure-abort
 *   两个**受限写通道**（request_id+确认票据+保守选项），不暴露 plan/DEK/票据/
 *   HMAC 密钥底层原语。withdraw 通道在 recorded→withdrawn 状态转移落地前不存在。
 * - 双主题令牌化：全部表面用语义令牌（--color-danger 仅 hard_delete 强调与
 *   failed 徽标；虚线卡=治理区）。
 */

/* ── 投影类型（与程序 requestToView / buildErasurePreview / readReceiptView 对应）── */

interface ErasureRequestView {
  id: string;
  scope_kind: 'single_object' | 'conversation_thread' | 'global' | 'time_range';
  subject_ref: string | null;
  request_status: 'recorded' | 'withdrawn' | 'processing' | 'completed' | 'failed';
  execution_state: string | null;
  execution_availability: 'ready' | 'requires_migration_and_activation'
    | 'time_range_policy_v2_unavailable' | 'unavailable_until_d3b' | string;
  execution_note: string | null;
  execution_version: number;
  hard_delete: boolean;
  requested_at: string;
  cutoff_generation: number | null;
  cutoff_event_seq: number | null;
  has_reason: boolean;
  completed_at: string | null;
  withdrawn_at: string | null;
  receipt_ref: string | null;
  journal_phase?: string;
  current_stage?: string | null;
  recovery_required?: boolean;
  bootstrap_decision?: string | null;
  background_error_code?: string | null;
}

interface ErasurePreviewData {
  scope_kind: string;
  hard_delete: boolean;
  subject_ref: string;
  cutoff_generation: number | null;
  cutoff_event_seq: number | null;
  member_object_count: number;
  referencing_event_count: number;
  inbound_reference_unlink_count: number;
  inbound_reference_blocking_count: number;
  active_backup_count: number | null;
  quarantine_locator_count: number | null;
  command_tombstone_count: number;
  command_blocking_count: number;
  command_keep_governance_count: number;
  matrix_requires_reconfirm: boolean;
  matrix_missing_kinds: string[];
}

/** D3b-6-3：确认绑定用的预览引用（程序下发并重算核对） */
interface ErasurePreviewRef {
  schema: string;
  request_id: string;
  execution_version: number;
  scope_kind: string;
  hard_delete: boolean;
  matrix_version: string;
  plan_commitment: string;
}

/** D3b-6-3：hard 13 组真实能力报告（只读投影；技术 evidence code 仅诊断用） */
interface HardCapabilityView {
  groups: Array<{
    group: string;
    scanner_present: boolean;
    executor_present: boolean;
    verifier_present: boolean;
    plan_bound: boolean;
    evidence_code: string;
  }>;
  external_residue?: unknown;
}

interface ErasureReceiptData {
  receipt: {
    id: string;
    created_at: string;
    erasure_request_id: string;
    scope_kind: string;
    hard_delete: boolean;
    completed_at: string;
    groups: Array<{ group: string; kind: string; result: string; counts?: Record<string, number> }>;
    credential: { alg: string; key_id: string; issued_at: string };
  };
  verification: { ok: true; state: string } | { ok: false; reason: string };
}

interface ErasureError {
  code: string;
  message: string;
}

interface ElectronGpData {
  erasureRequests?: () => Promise<{ ok: boolean; requests?: ErasureRequestView[]; code?: string; message?: string }>;
  erasureStatus?: (requestId: string) => Promise<{ ok: boolean; request?: ErasureRequestView; receipt?: ErasureReceiptData | null; receipt_error?: { code: string; message: string } | null; code?: string; message?: string }>;
  erasurePreview?: (requestId: string) => Promise<{
    ok: boolean; preview?: ErasurePreviewData; preview_ref?: ErasurePreviewRef | null;
    capability?: HardCapabilityView | null; code?: string; message?: string;
  }>;
  executeErasure?: (arg: {
    requestId: string; confirmation: string; unmappedKeysPolicy?: string; previewRef?: ErasurePreviewRef | null;
  }) => Promise<{
    ok: boolean; action?: string; error?: ErasureError | null; stages?: string[]; request?: ErasureRequestView; receipt?: ErasureReceiptData | null;
    code?: string; message?: string;
  }>;
  erasureAbort?: (arg: { requestId: string; to: string }) => Promise<{ ok: boolean; request?: ErasureRequestView; code?: string; message?: string }>;
}

function gpData(): ElectronGpData | undefined {
  return (window as unknown as { electronAPI?: { gpData?: ElectronGpData } }).electronAPI?.gpData;
}

/* ── 文案（措辞纪律表 §5）── */

const SCOPE_LABEL: Record<string, string> = {
  single_object: '单条记录',
  conversation_thread: '对话线程',
  global: '全局',
  time_range: '按时间范围',
};

function scopeTitle(v: ErasureRequestView): string {
  if (v.scope_kind === 'global') return '全部成长内容';
  return SCOPE_LABEL[v.scope_kind] ?? v.scope_kind;
}

function availabilityText(v: ErasureRequestView): { title: string; body: string; kind: 'info' | 'ready' | 'blocked' } {
  const a = v.execution_availability;
  if (a === 'ready' || a === 'available') {
    return { title: '执行准备就绪', body: '可以预览将擦除什么并继续执行。', kind: 'ready' };
  }
  if (a === 'time_range_policy_v2_unavailable') {
    return {
      title: '按时间范围的删除将在后续版本支持',
      body: '请求会一直保留；该能力开放后这里会出现"继续执行"入口。',
      kind: 'blocked',
    };
  }
  // requires_migration_and_activation / unavailable_until_d3b 视同
  return {
    title: '本地数据尚未完成迁移与激活',
    body: '此请求暂时只能登记。完成迁移与激活后这里会出现"继续执行"入口。（不催促：不显示"还差几步"）',
    kind: 'blocked',
  };
}

const STATUS_LABEL: Record<string, string> = {
  recorded: '已登记',
  withdrawn: '已撤回',
  processing: '执行中',
  completed: '已完成',
  failed: '已失败',
};

/* D3b-6-3：13 组覆盖的用户可读名称（技术组名/evidence code 只留诊断） */
const GROUP_LABEL: Record<string, string> = {
  authoritative_business_content: '主数据与业务内容',
  workspace_content: '对话与工作空间',
  drafts_and_temp: '草稿',
  event_content: '事件内容',
  governance_erasable_content: '可擦治理内容',
  derived_index_and_cache: '缓存与派生索引',
  backup_and_recovery: '加密备份',
  idempotency_and_execution_ledger: '命令执行记录',
  candidate_domain: '待确认候选',
  workspace_derived: '工作空间派生',
  erasure_maintenance: '擦除事务收尾',
  activation_archive: '激活归档',
  quarantine: '迁移隔离区',
};

/** 组状态的用户可读说明（evidence code → 说明；诊断码保留在 title/技术行） */
const GROUP_STATE_TEXT: Record<string, string> = {
  adapters_complete: '将处理',
  mixed_materialized_and_not_materialized: '部分清理；当前版本不产生的部分无副本可清',
  non_copy_group_bound: '属事务收尾义务，随执行完成',
  materialized: '将处理',
  not_materialized: '当前版本不产生此类副本',
};

/** 组就绪判定：adapters_complete=正常物化组；其余按逐类义务立法码放行展示 */
function groupReady(g: { evidence_code: string }): boolean {
  return g.evidence_code === 'adapters_complete'
    || g.evidence_code === 'mixed_materialized_and_not_materialized'
    || g.evidence_code === 'non_copy_group_bound';
}

/** 冻结确认短语（仅 global+hard；程序逐字校验，前端只作输入交互） */
const HARD_DELETE_CONFIRM_PHRASE = '永久删除全部数据';

function statusColor(s: string): string {
  switch (s) {
    case 'processing': return 'var(--color-accent)';
    case 'completed': return 'var(--color-text-muted)';
    case 'failed': return 'var(--color-danger)';
    case 'withdrawn': return 'var(--color-text-muted)';
    default: return 'var(--color-text-muted)';
  }
}

/* ── 工具样式（内联令牌，无裸 hex）── */

const cardStyle: React.CSSProperties = {
  border: 'var(--stroke-thin) solid var(--color-divider)',
  borderRadius: 'var(--radius-card)',
  padding: 'var(--spacing-sm) var(--spacing-md)',
  marginBottom: 'var(--spacing-sm)',
};

const muted = (): React.CSSProperties => ({
  fontSize: 'var(--font-size-caption)',
  color: 'var(--color-text-muted)',
  lineHeight: 1.6,
  margin: '2px 0 0',
});

function StateBadge({ status, verified }: { status: string; verified?: boolean }) {
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: '6px',
      fontSize: 'var(--font-size-aux)', color: statusColor(status),
      border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-tag)',
      padding: '2px 8px', whiteSpace: 'nowrap',
    }}>
      <span aria-hidden="true" style={{
        width: '6px', height: '6px', borderRadius: '50%',
        backgroundColor: statusColor(status), display: 'inline-block',
      }} />
      {STATUS_LABEL[status] ?? status}
      {status === 'completed' && verified ? <span>· 已验证</span> : null}
    </span>
  );
}

/* ── S1 列表 ── */

function ErasureRequestsCard({
  requests, onOpen, loading,
}: { requests: ErasureRequestView[] | null; onOpen: (r: ErasureRequestView) => void; loading: boolean }) {
  return (
    <Card dashed ariaLabel="彻底删除">
      <div style={{ marginBottom: 'var(--spacing-sm)' }}>
        <span style={{
          fontSize: 'var(--font-size-aux)', fontWeight: 600,
          color: 'var(--color-ink)', textTransform: 'uppercase', letterSpacing: 'var(--letter-spacing-wide)',
        }}>
          彻底删除
        </span>
      </div>
      <p style={{ ...muted(), marginBottom: 'var(--spacing-sm)' }}>
        登记过的删除请求都会在这里。执行前你会先看到完整预览并再次确认；系统不会自动执行。
      </p>
      {loading && requests === null ? (
        <p style={muted()}>读取中…</p>
      ) : requests === null || requests.length === 0 ? (
        <p style={muted()}>
          还没有登记过删除请求。删除某条记录或全部数据时，请求会先登记在这里——
          什么时候执行、要不要执行，由你决定。
        </p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
          {requests.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => onOpen(r)}
              disabled={r.request_status === 'withdrawn'}
              style={{
                display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 'var(--spacing-sm)',
                width: '100%', textAlign: 'left', background: 'transparent', border: 'none', cursor: r.request_status === 'withdrawn' ? 'default' : 'pointer',
                padding: 'var(--spacing-sm)', borderRadius: 'var(--radius-tag)',
                opacity: r.request_status === 'withdrawn' ? 0.55 : 1,
              }}
            >
              <span style={{ minWidth: 0 }}>
                <span style={{ display: 'block', fontSize: 'var(--font-size-aux)', color: 'var(--color-ink)', fontWeight: 600 }}>
                  {scopeTitle(r)}
                </span>
                <span style={{ display: 'block', ...muted() }}>
                  {SCOPE_LABEL[r.scope_kind] ?? r.scope_kind} · {new Date(r.requested_at).toLocaleDateString('zh-CN')}
                </span>
              </span>
              <StateBadge status={r.request_status} />
            </button>
          ))}
        </div>
      )}
    </Card>
  );
}

/* ── S2 详情 ── */

function ErasureRequestDetail({
  request, onBack, onPreview, onAbort, onResume,
}: {
  request: ErasureRequestView;
  onBack: () => void;
  onPreview: () => void;
  onAbort: (to: 'recorded' | 'withdrawn') => void;
  onResume: () => void;
}) {
  const avail = availabilityText(request);
  const cut = request.cutoff_event_seq != null
    ? `cutoff seq ${request.cutoff_event_seq}` : 'cutoff 未冻结';
  return (
    <Card dashed ariaLabel="请求详情">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 'var(--spacing-sm)', marginBottom: 'var(--spacing-sm)' }}>
        <span style={{ fontSize: 'var(--font-size-aux)', fontWeight: 600, color: 'var(--color-ink)' }}>
          {scopeTitle(request)}
        </span>
        <StateBadge status={request.request_status} />
      </div>
      <p style={muted()}>
        登记 {new Date(request.requested_at).toLocaleDateString('zh-CN')} · 范围 {SCOPE_LABEL[request.scope_kind] ?? request.scope_kind} · {cut}
      </p>

      <div style={{ marginTop: 'var(--spacing-md)', ...cardStyle, borderLeft: `3px solid ${avail.kind === 'ready' ? 'var(--color-accent)' : 'var(--color-divider)'}` }}>
        <p style={{ margin: 0, fontSize: 'var(--font-size-aux)', color: avail.kind === 'ready' ? 'var(--color-accent)' : 'var(--color-text-muted)', fontWeight: 600 }}>
          ── 执行状态 ──
        </p>
        <p style={{ margin: '4px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.6 }}>
          <span style={{ fontWeight: 600, color: 'var(--color-ink)' }}>{avail.title}</span>
          <br />
          {avail.body}
        </p>
        {request.execution_note ? (
          <p style={{ ...muted(), marginTop: '4px' }}>{request.execution_note}</p>
        ) : null}
        {request.recovery_required ? (
          <p style={{ margin: '4px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-danger)', lineHeight: 1.6 }}>
            执行中断后处于恢复状态：进度冻结在断点，需继续修复。
          </p>
        ) : null}
        {/* D3b-6-3 缺口修复：崩溃重启后请求可能停在 processing 且未标
            recovery_required=true（bootstrap_decision=resume_or_repair_only）。
            此时 availabilityText 仍返回 ready，旧逻辑会渲染"预览执行闭包…"——
            而 preview 对 processing 请求必然抛 ERR_ERASURE_PHASE，用户没有任何
            合法恢复入口。执行中的请求只能"继续修复"（走 execute→resume），
            不给第二入口。 */}
        {request.request_status === 'processing' || request.recovery_required ? (
          <button type="button" onClick={onResume} className="gp-btn-primary" style={{ marginTop: 'var(--spacing-sm)', minHeight: '30px', fontSize: 'var(--font-size-caption)' }}>
            继续修复
          </button>
        ) : avail.kind === 'ready' ? (
          <button type="button" onClick={onPreview} className="gp-btn-primary" style={{ marginTop: 'var(--spacing-sm)', minHeight: '30px', fontSize: 'var(--font-size-caption)' }}>
            预览执行闭包…
          </button>
        ) : null}
      </div>

      <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginTop: 'var(--spacing-md)' }}>
        <button type="button" onClick={onBack} className="gp-btn-secondary" style={{ flex: 1, minHeight: '30px', fontSize: 'var(--font-size-caption)' }}>
          返回
        </button>
        {request.request_status === 'processing' && request.journal_phase === 'prepared' ? (
          <button
            type="button"
            onClick={() => onAbort('recorded')}
            className="gp-btn-secondary"
            style={{ flex: 1, minHeight: '30px', fontSize: 'var(--font-size-caption)' }}
          >
            放弃执行
          </button>
        ) : null}
      </div>
    </Card>
  );
}

/* ── S3-a 闭包预览 ── */

type Q9Policy = 'blocking' | 'tombstone_all_confirmed';

function ErasureExecutionPreview({
  request, preview, capability, q9Policy, setQ9Policy, onBack, onConfirm,
}: {
  request: ErasureRequestView;
  preview: ErasurePreviewData;
  capability: HardCapabilityView | null;
  q9Policy: Q9Policy;
  setQ9Policy: (p: Q9Policy) => void;
  onBack: () => void;
  onConfirm: () => void;
}) {
  const hard = request.hard_delete;
  // D3b-6-3：hard 13 组能力报告——任一组未就绪（扫描失败/缺适配器/计划未绑定）即不可确认
  const hardGroups = capability && hard ? capability.groups : null;
  const hardGroupsBlocked = !!hardGroups && hardGroups.some((g) => !groupReady(g));
  // P0-3/P1：缺组/矩阵差异，或 Q9 存在无法归属键且用户仍选"阻断"时，确认按钮不出现。
  // 撤回功能（recorded→withdrawn）尚未实现，因此不展示"撤回并重新登记"死入口，
  // 只如实说明当前不可执行（不声称存在不可达出路）。
  const blocked = preview.active_backup_count === null
    || preview.quarantine_locator_count === null
    || preview.matrix_requires_reconfirm
    || hardGroupsBlocked
    || (preview.command_blocking_count > 0 && q9Policy === 'blocking');
  return (
    <Card dashed ariaLabel="执行预览">
      <p style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-aux)', fontWeight: 600, color: 'var(--color-ink)' }}>
        执行预览：将擦除什么
      </p>
      <p style={muted()}>
        scope：{SCOPE_LABEL[request.scope_kind] ?? request.scope_kind}
        {hard ? ' · hard_delete：开' : ''}
      </p>

      <div style={{ marginTop: 'var(--spacing-sm)', ...cardStyle }}>
        <p style={{ margin: '0 0 4px', fontSize: 'var(--font-size-caption)', color: 'var(--color-ink)', fontWeight: 600 }}>将擦除的目标</p>
        <ul style={{ ...muted(), margin: 0, paddingLeft: 'var(--spacing-md)' }}>
          <li>成长对象 {preview.member_object_count} 条{hard ? '（含内容正文）' : ''}</li>
          <li>关联的事件内容与附带数据（cutoff seq {preview.cutoff_event_seq ?? '—'} 前，{preview.referencing_event_count} 个引用事件）</li>
          <li>
            入向引用清洗：{preview.inbound_reference_unlink_count} 条引用将被解除
            {preview.inbound_reference_blocking_count > 0 ? `，${preview.inbound_reference_blocking_count} 条将阻断链接` : ''}
            （引用不会被复制或改写）
          </li>
        </ul>
      </div>

      <div style={{ marginTop: 'var(--spacing-sm)', ...cardStyle }}>
        <p style={{ margin: '0 0 4px', fontSize: 'var(--font-size-caption)', color: 'var(--color-ink)', fontWeight: 600 }}>系统可控副本</p>
        <ul style={{ ...muted(), margin: 0, paddingLeft: 'var(--spacing-md)' }}>
          <li>主要内容与事件内容：将被删除</li>
          <li>
            自动备份：{preview.active_backup_count == null ? '不可扫描（缺组即不可执行）' : `${preview.active_backup_count} 份将吊销密钥并删除`}
          </li>
          <li>{hard ? '归档的解密密钥将被销毁，原归档将无法恢复' : '归档将以新密钥重新密封（不再包含已擦内容）'}</li>
          <li>命令记录（用于防止重复）：将标记为已删除</li>
          <li>隔离区：{preview.quarantine_locator_count == null ? '不可扫描（缺组即不可执行）' : '将清理'}</li>
          <li>缓存与索引：将清除</li>
        </ul>
        {preview.active_backup_count === null || preview.quarantine_locator_count === null ? (
          <p style={{ ...muted(), marginTop: '4px', color: 'var(--color-danger)' }}>
            ⚠ 缺组即不可执行：任一组暂不可用。
          </p>
        ) : null}
      </div>

      <div style={{ marginTop: 'var(--spacing-sm)', ...cardStyle }}>
        <p style={{ ...muted(), margin: 0 }}>
          备份保守策略：执行期间禁止新建备份；将吊销计划快照中全部 {preview.active_backup_count ?? 0} 份 active 备份的密钥（保守策略，防止任何备份保留可恢复副本）。
        </p>
      </div>

      {/* D3b-6-3：hard 13 组真实覆盖（生产动态报告；技术 evidence code 仅诊断） */}
      {hard && hardGroups ? (
        <div style={{ marginTop: 'var(--spacing-sm)', ...cardStyle }}>
          <p style={{ margin: '0 0 4px', fontSize: 'var(--font-size-caption)', color: 'var(--color-ink)', fontWeight: 600 }}>
            删除覆盖（{hardGroups.length} 组，全部经真实能力检查）
          </p>
          <ul style={{ ...muted(), margin: 0, paddingLeft: 'var(--spacing-md)' }}>
            {hardGroups.map((g) => (
              <li key={g.group}>
                {GROUP_LABEL[g.group] ?? g.group}：
                {groupReady(g)
                  ? (GROUP_STATE_TEXT[g.evidence_code] ?? '将处理')
                  : `暂不可执行（${g.evidence_code}）`}
              </li>
            ))}
          </ul>
          {hardGroupsBlocked ? (
            <p style={{ ...muted(), marginTop: '4px', color: 'var(--color-danger)' }}>
              ⚠ 存在未就绪的覆盖组，本请求当前不能执行。
            </p>
          ) : null}
        </div>
      ) : null}

      {/* D3b-6-3：外部副本边界声明（hard 必须明确告知） */}
      {hard ? (
        <div style={{ marginTop: 'var(--spacing-sm)', ...cardStyle }}>
          <p style={{ ...muted(), margin: 0 }}>
            边界：产品管理的本地数据与备份将按上述覆盖处理；你此前手动保存到本产品之外
            的导出文件不受本产品控制，不会被删除。
          </p>
        </div>
      ) : null}

      {/* Q9：范围擦除时才出现；默认阻断，一并墓碑化需明确选择（P0-3） */}
      {preview.command_blocking_count > 0 ? (
        <div style={{ marginTop: 'var(--spacing-sm)', ...cardStyle }}>
          <p style={{ margin: '0 0 4px', fontSize: 'var(--font-size-caption)', color: 'var(--color-ink)', fontWeight: 600 }}>
            {preview.command_blocking_count} 个无法归属到所选对象的命令记录键
          </p>
          <label style={{ display: 'flex', gap: '6px', alignItems: 'flex-start', ...muted() }}>
            <input
              type="radio"
              name="q9-policy"
              checked={q9Policy === 'blocking'}
              onChange={() => setQ9Policy('blocking')}
              disabled={hard}
            />
            <span>阻断执行（默认·保守）——不墓碑化这些键，本次执行中止</span>
          </label>
          <label style={{ display: 'flex', gap: '6px', alignItems: 'flex-start', ...muted(), marginTop: '4px' }}>
            <input
              type="radio"
              name="q9-policy"
              checked={q9Policy === 'tombstone_all_confirmed'}
              onChange={() => setQ9Policy('tombstone_all_confirmed')}
              disabled={hard}
            />
            <span>一并墓碑化（需我明确选择）</span>
          </label>
        </div>
      ) : null}

      {preview.matrix_requires_reconfirm ? (
        <div style={{ marginTop: 'var(--spacing-sm)', ...cardStyle, borderLeft: '3px solid var(--color-danger)' }}>
          <p style={{ ...muted(), margin: 0, color: 'var(--color-danger)' }}>
            ⚠ 自登记以来安全下限发生变化（新增残留位置：{preview.matrix_missing_kinds.join('、')}）。为防漏擦，本请求不能直接执行。
          </p>
        </div>
      ) : null}

      <p style={{ ...muted(), marginTop: 'var(--spacing-sm)' }}>
        你手动复制出去的导出文件不在本系统可控范围内，系统无法替你删除它们。
      </p>

      <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginTop: 'var(--spacing-md)' }}>
        <button type="button" onClick={onBack} className="gp-btn-secondary" style={{ flex: 1, minHeight: '30px', fontSize: 'var(--font-size-caption)' }}>
          返回
        </button>
        {blocked ? (
          // P0-3：确认按钮**不出现**。撤回功能（recorded→withdrawn）尚未实现，
          // 因此不展示"撤回并重新登记"死入口——如实说明不可执行，不声称存在出路。
          <span style={{ flex: 2, ...muted(), alignSelf: 'center', textAlign: 'right' }}>
            当前无法执行：请返回列表；撤回与重新登记能力将在后续版本支持。
          </span>
        ) : (
          <button
            type="button"
            onClick={onConfirm}
            className="gp-btn-primary"
            style={{ flex: 1, minHeight: '30px', fontSize: 'var(--font-size-caption)' }}
          >
            我已了解，进入确认 →
          </button>
        )}
      </div>
    </Card>
  );
}

/* ── S3-b 确认步 ── */

function ErasureConfirmStep({
  request, onBack, onExecute, phrase, setPhrase, busy, blockedMessage,
}: {
  request: ErasureRequestView;
  onBack: () => void;
  onExecute: () => void;
  phrase: string;
  setPhrase: (s: string) => void;
  busy: boolean;
  blockedMessage: string | null;
}) {
  const hard = request.hard_delete;
  // D3b-6-3：冻结短语固定（仅 global+hard）；程序逐字校验，此处仅驱动按钮交互
  const expectPhrase = hard ? HARD_DELETE_CONFIRM_PHRASE : '';
  const canConfirm = hard ? phrase === expectPhrase : true;
  return (
    <Card dashed ariaLabel="确认执行">
      <p style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-aux)', fontWeight: 600, color: hard ? 'var(--color-danger)' : 'var(--color-ink)' }}>
        {hard ? 'global + 彻底删除（hard_delete）——此操作不可恢复。' : '确认执行此彻底删除？'}
      </p>
      {hard ? (
        <>
          <p style={muted()}>请手动输入以下短语以确认（须逐字匹配）：</p>
          <input
            value={phrase}
            onChange={(e) => setPhrase(e.target.value)}
            disabled={busy}
            placeholder={expectPhrase}
            style={{
              width: '100%', boxSizing: 'border-box', margin: 'var(--spacing-sm) 0',
              padding: 'var(--spacing-sm)', borderRadius: 'var(--radius-input)',
              border: '1px solid var(--color-divider)', background: 'var(--color-bg)',
              color: 'var(--color-ink)', fontFamily: 'var(--font-family-ui)', fontSize: 'var(--font-size-aux)',
            }}
          />
        </>
      ) : (
        <p style={muted()}>子集擦除为单次确认；执行后目标记录将被擦除（已擦除/已 redact）。</p>
      )}
      {blockedMessage ? (
        <p style={{ ...muted(), color: 'var(--color-danger)', marginTop: 'var(--spacing-sm)' }}>{blockedMessage}</p>
      ) : null}
      <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginTop: 'var(--spacing-md)' }}>
        <button type="button" onClick={onBack} disabled={busy} className="gp-btn-secondary" style={{ flex: 1, minHeight: '30px', fontSize: 'var(--font-size-caption)' }}>
          返回预览
        </button>
        <button
          type="button"
          onClick={onExecute}
          disabled={!canConfirm || busy}
          className="gp-btn-primary"
          style={{ flex: 1, minHeight: '30px', fontSize: 'var(--font-size-caption)' }}
        >
          {busy ? '执行中…' : hard ? '确认执行' : '确认执行'}
        </button>
      </div>
    </Card>
  );
}

/* ── S4 执行中 ── */

function ErasureProgressView({
  request, onAbort, onResume, receiptPending,
}: {
  request: ErasureRequestView;
  onAbort: () => void;
  onResume: () => void;
  receiptPending: boolean;
}) {
  const stage = request.current_stage ? request.current_stage.replace(/_/g, ' ') : '准备中';
  const recovery = request.recovery_required === true;
  return (
    <Card dashed ariaLabel="正在执行">
      <p style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-aux)', fontWeight: 600, color: recovery ? 'var(--color-danger)' : 'var(--color-accent)' }}>
        {recovery ? '执行中断（可继续修复）' : '正在执行'}
      </p>
      {/* 只显示真实阶段名与计数；不伪造百分比/倒计时（设计稿明禁） */}
      <p style={muted()}>当前阶段：{stage}</p>
      {receiptPending ? (
        <p style={{ ...muted(), marginTop: '4px' }}>已完成，正在生成记录…</p>
      ) : null}
      <p style={muted()}>
        执行期间：新备份、导出、向模型发送内容都会暂时停用——这不是故障，是防止数据在擦除中被带出。
      </p>
      {recovery ? (
        <button type="button" onClick={onResume} className="gp-btn-primary" style={{ marginTop: 'var(--spacing-sm)', minHeight: '30px', fontSize: 'var(--font-size-caption)' }}>
          继续修复
        </button>
      ) : request.journal_phase === 'prepared' ? (
        <button type="button" onClick={onAbort} className="gp-btn-secondary" style={{ marginTop: 'var(--spacing-sm)', minHeight: '30px', fontSize: 'var(--font-size-caption)' }}>
          放弃执行
        </button>
      ) : null}
    </Card>
  );
}

/* ── S5 回执 ── */

function ErasureReceiptView({ receipt, onClose }: { receipt: ErasureReceiptData; onClose: () => void }) {
  const v = receipt.verification;
  const stateText: Record<string, string> = {
    verified: '签名有效且证据在场',
    evidence_revoked: '证据已随彻底删除一起撤销（记录本身仍可验证）',
    evidence_absent: '证据缺失（说明含义，不渲染恐慌）',
    key_unavailable: '密钥丢失，无法验签（不提示重新生成）',
  };
  const state = v.ok ? v.state : ('receipt_' + v.reason);
  return (
    <Card dashed ariaLabel="擦除完成回执">
      <p style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-aux)', fontWeight: 600, color: 'var(--color-ink)' }}>
        擦除完成 · 回执
      </p>
      <p style={muted()}>
        请求 {SCOPE_LABEL[receipt.receipt.scope_kind] ?? receipt.receipt.scope_kind} ·{' '}
        {receipt.receipt.hard_delete ? 'hard_delete' : '已擦除'} · {new Date(receipt.receipt.completed_at).toLocaleDateString('zh-CN')} 完成
      </p>
      <div style={{ marginTop: 'var(--spacing-sm)', ...cardStyle }}>
        <p style={{ margin: '0 0 4px', fontSize: 'var(--font-size-caption)', color: 'var(--color-ink)', fontWeight: 600 }}>逐组结果</p>
        <ul style={{ ...muted(), margin: 0, paddingLeft: 'var(--spacing-md)' }}>
          {receipt.receipt.groups.map((g) => (
            <li key={g.group}>{g.group}：{g.result === 'revoked' ? '密钥已吊销' : g.result === 'cleaned' ? '已擦除' : g.result === 'already_empty' ? '本为空' : g.result === 'retained_minimal' ? '保留最小残留' : g.result}</li>
          ))}
        </ul>
      </div>
      <div style={{ marginTop: 'var(--spacing-sm)', ...cardStyle }}>
        <p style={{ margin: '0 0 4px', fontSize: 'var(--font-size-caption)', color: 'var(--color-ink)', fontWeight: 600 }}>删除记录 · 完整性验证</p>
        <p style={muted()}>
          {v.ok ? `[${v.state}] ${stateText[v.state] ?? ''}` : `[不可验证] ${stateText[state] ?? v.reason}`}
        </p>
        <p style={muted()}>
          算法 {receipt.receipt.credential.alg} · key_id {receipt.receipt.credential.key_id.slice(0, 4)}…
          <br />
          此验证只证明"在本机由本应用签发且未被篡改"，不是第三方证明或法律凭证。
        </p>
      </div>
      <p style={{ ...muted(), marginTop: 'var(--spacing-sm)' }}>
        手动复制出去的导出文件不在可控范围。回执只读，不提供分享/导出。
      </p>
      <button type="button" onClick={onClose} className="gp-btn-secondary" style={{ marginTop: 'var(--spacing-sm)', minHeight: '30px', fontSize: 'var(--font-size-caption)' }}>
        关闭
      </button>
    </Card>
  );
}

/* ── S6 失败 ── */

function ErasureFailureView({
  error, request, onBack, onClose,
}: {
  error: ErasureError;
  request?: ErasureRequestView | null;
  onBack: () => void;
  onClose: () => void;
}) {
  // hardening-4 P1：按实际请求状态展示——completed+回执损坏时"failed/维护锁保持"
  // 两项都不真实；只有真正 failed 请求才写维护锁语义。
  const isCompletedCorrupt = request?.request_status === 'completed';
  const statusLine = isCompletedCorrupt
    ? `状态：completed（已完成），但删除记录异常（${error.code}）——账实不一致，请勿继续执行新擦除`
    : `状态：${request ? STATUS_LABEL[request.request_status] ?? request.request_status : 'failed'}（已停止；维护锁保持）`;
  return (
    <Card dashed ariaLabel="执行未完成">
      <p style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-aux)', fontWeight: 600, color: 'var(--color-danger)' }}>
        {isCompletedCorrupt ? '删除记录异常' : '执行未完成'}
      </p>
      <p style={muted()}>{statusLine}</p>
      <p style={muted()}>脱敏诊断：{error.code} — {error.message}</p>
      <p style={{ ...muted(), marginTop: 'var(--spacing-sm)' }}>
        你可以：重新登记请求（指引，不一键代劳）。
      </p>
      <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginTop: 'var(--spacing-md)' }}>
        <button type="button" onClick={onBack} className="gp-btn-secondary" style={{ flex: 1, minHeight: '30px', fontSize: 'var(--font-size-caption)' }}>
          返回
        </button>
        <button type="button" onClick={onClose} className="gp-btn-secondary" style={{ flex: 1, minHeight: '30px', fontSize: 'var(--font-size-caption)' }}>
          关闭
        </button>
      </div>
    </Card>
  );
}

/* ── 容器（状态机 S1→S2→S3-a→S3-b→S4→S5/S6）── */

export function ErasurePanel() {
  const [requests, setRequests] = useState<ErasureRequestView[] | null>(null);
  const [selected, setSelected] = useState<ErasureRequestView | null>(null);
  const [preview, setPreview] = useState<ErasurePreviewData | null>(null);
  // D3b-6-3：hard 确认绑定（预览引用 + 13 组能力报告），随每次成功预览刷新
  const [previewRef, setPreviewRef] = useState<ErasurePreviewRef | null>(null);
  const [capability, setCapability] = useState<HardCapabilityView | null>(null);
  const [step, setStep] = useState<'list' | 'detail' | 'preview' | 'confirm' | 'progress' | 'receipt' | 'failed'>('list');
  const [receipt, setReceipt] = useState<ErasureReceiptData | null>(null);
  const [error, setError] = useState<ErasureError | null>(null);
  const [phrase, setPhrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [blockedMessage, setBlockedMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Q9（P0-3）：无法归属命令键策略，默认阻断；一并墓碑化需用户明确选择
  const [q9Policy, setQ9Policy] = useState<'blocking' | 'tombstone_all_confirmed'>('blocking');
  // P1：completed 但回执暂缺时保持 progress 并提示，避免进入空白回执页
  const [receiptPending, setReceiptPending] = useState(false);

  const refreshRequests = useCallback(async () => {
    const api = gpData();
    if (!api?.erasureRequests) { setRequests([]); setLoading(false); return; }
    try {
      const res = await api.erasureRequests();
      const list = res.ok && Array.isArray(res.requests) ? res.requests : [];
      // 请求还认得目标（recorded/processing）时记下 request_id → action_id，
      // 完成后才能精确收敛本机排期覆盖层（完成后 subject_ref 会被治理自清理抹成 null）。
      if (list.length) captureErasureTargets(list);
      setRequests(list);
    } catch {
      setRequests([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refreshRequests(); }, [refreshRequests]);

  const openDetail = (r: ErasureRequestView) => {
    setSelected(r);
    setStep('detail');
  };

  const openPreview = async () => {
    if (!selected) return;
    const api = gpData();
    if (!api?.erasurePreview) return;
    setBusy(true);
    try {
      const res = await api.erasurePreview(selected.id);
      if (res.ok && res.preview) {
        setPreview(res.preview);
        // D3b-6-3：hard 确认绑定的预览引用与 13 组能力报告（软为 null）
        setPreviewRef(res.preview_ref ?? null);
        setCapability(res.capability ?? null);
        setStep('preview');
      } else {
        setError({ code: res.code ?? 'ERR_PREVIEW', message: res.message ?? '无法生成预览' });
        setStep('failed');
      }
    } catch (e) {
      setError({ code: 'ERR_PREVIEW', message: e instanceof Error ? e.message : String(e) });
      setStep('failed');
    } finally {
      setBusy(false);
    }
  };

  const execute = async () => {
    if (!selected) return;
    const api = gpData();
    if (!api?.executeErasure) return;
    setBusy(true);
    setBlockedMessage(null);
    try {
      // P0-3：Q9 策略必须来自预览页的明确选择（默认 blocking），不得硬编码墓碑化
      const res = await api.executeErasure({
        requestId: selected.id,
        confirmation: selected.hard_delete ? phrase : 'gp-erasure-confirm-v1',
        unmappedKeysPolicy: q9Policy,
        // D3b-6-3：hard 确认绑定的预览引用（程序重算核对，漂移即过期拒绝）
        previewRef: selected.hard_delete ? previewRef : undefined,
      });
      if (res.ok) {
        if (res.request) setSelected(res.request);
        // hardening-6 P0：按 action 路由——abort_cleanup 表示协调器已幂等续完 abort
        //（请求恢复 recorded/withdrawn，无后续执行阶段），返回详情页；**不得按 started
        // 判断**（already_running 时 started 也为 false，但应进 progress 轮询真实阶段）。
        const target = routeAfterExecute(res.action ?? 'prepare');
        if (target === 'detail') {
          setStep('detail');
        } else {
          setStep('progress');
        }
        void refreshRequests();
      } else {
        if (res.code === 'ERR_ERASURE_HARD_DELETE_BLOCKED') {
          setBlockedMessage(res.message ?? 'hardDelete 仍 BLOCKED');
          setStep('confirm');
        } else {
          // P0-4：程序已脱敏（稳定码 + 安全文案），直接展示
          setError({ code: res.code ?? 'ERR_EXECUTE', message: res.message ?? '执行未完成' });
          setStep('failed');
        }
      }
    } catch (e) {
      setError({ code: 'ERR_EXECUTE', message: e instanceof Error ? e.message : String(e) });
      setStep('failed');
    } finally {
      setBusy(false);
    }
  };

  const abort = async (to: 'recorded' | 'withdrawn') => {
    if (!selected) return;
    const api = gpData();
    if (!api?.erasureAbort) return;
    try {
      const res = await api.erasureAbort({ requestId: selected.id, to });
      if (res.ok && res.request) {
        setSelected(res.request);
        void refreshRequests();
        setStep('detail');
      } else {
        // hardening-3 P1：abort 失败必须留在当前页并显示脱敏错误——执行并未放弃，
        // 静默切回详情会让用户误以为已停止。
        setError({ code: res.code ?? 'ERR_ERASURE_ABORT', message: res.message ?? '放弃执行未成功' });
        setStep('failed');
      }
    } catch (e) {
      setError({ code: 'ERR_ERASURE_ABORT', message: e instanceof Error ? e.message : String(e) });
      setStep('failed');
    }
  };

  // P1-3：progress 视图轮询真实阶段（每 600ms）。只依赖 selected.id，避免
  // 每次对象更新都重建定时器。completed 但回执暂缺时保持 progress（receiptPending），
  // 不进入空白回执页；recovery_required 保持 progress 并显示"继续修复"。
  useEffect(() => {
    if (step !== 'progress' || !selected) return undefined;
    const api = gpData();
    if (!api?.erasureStatus) return undefined;
    const requestId = selected.id;
    setReceiptPending(false);
    const timer = setInterval(() => {
      void (async () => {
        try {
          const res = await api.erasureStatus!(requestId);
          if (res.ok && res.request) {
            setSelected(res.request);
            // hardening-6 P0：轮询终止分支按 routeAfterPoll 状态机——recorded/withdrawn
            //（执行 runner 停止后请求被 abort 恢复）也是终止态：退出执行中页回详情，
            // 不再无限显示"正在执行"。
            const route = routeAfterPoll(res.request.request_status);
            if (route === 'receipt') {
              if (res.receipt) {
                setReceipt(res.receipt);
                setStep('receipt');
                void refreshRequests();
                // 擦除刚刚完成：立刻让本机排期覆盖层收敛，不必等下一次轮询。
                requestLocalErasureConverge();
              } else if (res.receipt_error) {
                // hardening-3 P0-3：completed+回执缺失/损坏是账实不一致的稳定错误，
                // 立即进入失败视图停止轮询——绝不无限"回执生成中"。
                setError({ code: res.receipt_error.code, message: res.receipt_error.message });
                setStep('failed');
              } else {
                // 无 receipt 且无 receipt_error 且无 receipt_ref：同样视为账实不一致
                setError({ code: 'ERR_ERASURE_RECEIPT_MISSING', message: '请求已标记完成但删除记录缺失（账实不一致）' });
                setStep('failed');
              }
            } else if (route === 'failed') {
              setError({ code: res.request.background_error_code ?? 'ERR_ERASURE_STAGE', message: '执行未完成（已停止）' });
              setStep('failed');
            } else if (route === 'detail') {
              // abort cleanup / 状态机恢复 recorded/withdrawn：退出执行中页
              setStep('detail');
              void refreshRequests();
            } else if (res.request.recovery_required) {
              // 保持 progress（恢复视图由 ErasureProgressView 呈现"继续修复"）
              setSelected(res.request);
            }
          }
        } catch {
          // 轮询失败保持当前页
        }
      })();
    }, 600);
    return () => clearInterval(timer);
  }, [step, selected?.id, refreshRequests]);

  const close = () => {
    setSelected(null);
    setPreview(null);
    setPreviewRef(null);
    setCapability(null);
    setReceipt(null);
    setError(null);
    setBlockedMessage(null);
    setPhrase('');
    setQ9Policy('blocking');
    setReceiptPending(false);
    setStep('list');
    void refreshRequests();
  };

  if (loading && requests === null) {
    return <p style={muted()}>读取彻底删除…</p>;
  }

  if (!gpData()) {
    return (
      <Card dashed ariaLabel="彻底删除">
        <p style={{ margin: 0, fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.6 }}>
          彻底删除在桌面端可用；当前浏览器环境不提供擦除执行。
        </p>
      </Card>
    );
  }

  return (
    <div style={{ marginTop: 'var(--spacing-lg)' }}>
      {step === 'list' ? (
        <ErasureRequestsCard requests={requests} loading={loading} onOpen={openDetail} />
      ) : null}

      {step === 'detail' && selected ? (
        <ErasureRequestDetail
          request={selected}
          onBack={close}
          onPreview={() => void openPreview()}
          onAbort={(to) => void abort(to)}
          onResume={() => void execute()}
        />
      ) : null}

      {step === 'preview' && selected && preview ? (
        <ErasureExecutionPreview
          request={selected}
          preview={preview}
          capability={capability}
          q9Policy={q9Policy}
          setQ9Policy={setQ9Policy}
          onBack={() => setStep('detail')}
          onConfirm={() => { setBlockedMessage(null); setStep('confirm'); }}
        />
      ) : null}

      {step === 'confirm' && selected ? (
        <ErasureConfirmStep
          request={selected}
          onBack={() => setStep('preview')}
          onExecute={() => void execute()}
          phrase={phrase}
          setPhrase={setPhrase}
          busy={busy}
          blockedMessage={blockedMessage}
        />
      ) : null}

      {step === 'progress' && selected ? (
        <ErasureProgressView
          request={selected}
          onAbort={() => void abort('recorded')}
          onResume={() => void execute()}
          receiptPending={receiptPending}
        />
      ) : null}

      {step === 'receipt' && receipt ? (
        <ErasureReceiptView receipt={receipt} onClose={close} />
      ) : null}

      {step === 'failed' && error ? (
        <ErasureFailureView error={error} request={selected} onBack={() => setStep('detail')} onClose={close} />
      ) : null}
    </div>
  );
}