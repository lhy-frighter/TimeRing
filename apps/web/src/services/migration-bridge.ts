/**
 * migration-bridge — S5/S6 档案迁移桥（D2·M0 只读投影 + M1 迁移执行）。
 *
 * 事实源只有主进程：凭证（gp-cutover-manifest.json）、迁移台账（migration_ledger 对象）、
 * 正式档案是否为空、dataDir 是否存在。
 *
 * 职责分两半：
 *  - 读：上报**本地存储键摘要**（键 + 字节 + 可否解析，绝不上报值），把阶段名翻成人话；
 *  - 写：M1 起提供 `gp:migration:{preview,accept,begin,stage,backup,verify,commit,abort}`
 *    八条通道。renderer 只在用户明确点击后调用，且**永远不接触文件路径与明文密钥**：
 *    分块内容由用户自己的本地存储读出、原样上报，落盘/加密/台账全部在主进程。
 *
 * 阶段词汇必须与内核 `MIGRATION_MAIN_STAGES` 一致（旧词汇 preflight_previewed /
 * staging_in_progress / verified 已废弃，会造成阶段显示落到 unknown）。
 */

export type MigrationStage =
  | 'not_started'
  | 'previewed'
  | 'awaiting_confirmation'
  | 'maintenance_entered'
  | 'source_frozen'
  | 'snapshot_received'
  | 'backup_verified'
  | 'staging_ready'
  | 'verification_passed'
  | 'cutover_manifest_committed'
  | 'restart_required'
  | 'cutover_verified'
  | 'legacy_retention'
  | 'completed'
  | 'failed'
  | 'rollback_required'
  | 'rolled_back'
  | 'recovery'
  | 'unknown';

export interface MigrationBlocker {
  code: string;
  message: string;
}

export interface MigrationStateView {
  schema: string;
  stage: MigrationStage | string;
  cutover_state: 'none' | 'committed' | 'invalid' | 'unknown' | string;
  can_migrate: boolean;
  converging: boolean;
  /** 进程级存储模式：file 表示已经是正式档案，不再提供迁移入口 */
  storage_mode?: 'file' | 'legacy' | string;
  blockers: MigrationBlocker[];
  ledger: {
    migration_id: string | null;
    current_stage: string | null;
    expected_version: number | null;
    terminal: boolean;
    started_at: string | null;
    updated_at: string | null;
    completed_at: string | null;
    retries: number;
    error: { code: string; step: string; resume_to: string | null } | null;
  } | null;
  cutover: {
    present: boolean;
    ok: boolean;
    reason: string | null;
    migration_id?: string;
    object_count?: number;
    event_count?: number;
    committed_at?: string | null;
  } | null;
  final: { empty: boolean | null; code: string; objectCount: number | null; eventCount: number | null };
  legacy: {
    scanned: boolean;
    presentCount: number;
    knownCount: number;
    unknownKeys: string[];
    parseErrors: string[];
    backupSnapshotCount: number;
    totalBytes: number;
    plaintextSecrets: { scanned: boolean; found: boolean | null; count: number | null };
  } | null;
  data_dir_exists: boolean;
  checked_at: string;
}

/** 本地存储项的**摘要**（键 + 字节数 + 是否可解析），不含任何值 */
export interface LegacyKeyDigest {
  key: string;
  bytes: number;
  parseOk: boolean;
}

/** M1 迁移总览（主进程 gp:migration:status 的投影；比 state 多会话/备份/准入事实） */
export interface MigrationStatusView {
  schema: string;
  stage: string;
  migration_id: string | null;
  maintenance: boolean;
  session_active: boolean;
  has_preview: boolean;
  backup: { backup_ref: string; verified: boolean; created_at: string | null; content_bytes: number | null; content_sha256?: string } | null;
  admission: {
    grade: 'blocked' | 'awaiting_user_acceptance' | 'ready' | string;
    summary: { blocking: number; user_accept_required: number; accepted: number; non_blocking: number; total: number };
    blocking: Array<{ id: string; code: string; message: string; source_key?: string | null }>;
    user_accept_required: Array<{ id: string; code: string; message: string; accepted: boolean; source_key?: string | null }>;
    non_blocking: Array<{ id: string; code: string; message: string }>;
  } | null;
  missing: Record<string, number[]> | [];
  complete: boolean;
  business_writes_allowed?: boolean;
  expires_at?: string | null;
  data_dir_exists?: boolean;
}

/** 一条待迁移的本地存储内容（只在本进程内存里流转） */
export interface LegacyChunk {
  key: string;
  chunk_index: number;
  chunk_total: number;
  items: unknown[];
  checksum: string;
  /** 迁移会话令牌（仅运行时注入；不属于本地快照，不落盘） */
  token?: string;
}

export interface LegacyMigrationPayload {
  plan: Array<{ key: string; chunk_total: number }>;
  chunks: LegacyChunk[];
  /** 键摘要，仅用于 preview 的 legacy 计数（不含值） */
  digests: LegacyKeyDigest[];
  /** 计划外但存在于本地存储的 gp: 键（交给主进程判定未登记） */
  extraKeys: string[];
}

interface MigrationApi {
  state?: (legacyKeys: LegacyKeyDigest[]) => Promise<{ ok?: boolean; state?: MigrationStateView; code?: string }>;
  status?: () => Promise<{ ok?: boolean; status?: MigrationStatusView; code?: string }>;
  preview?: (legacyKeys: LegacyKeyDigest[]) => Promise<Record<string, unknown>>;
  accept?: (ids: string[]) => Promise<Record<string, unknown>>;
  begin?: (input: { windows?: string[]; plan?: Array<{ key: string; chunk_total: number }> }) => Promise<Record<string, unknown>>;
  stage?: (chunk: LegacyChunk) => Promise<Record<string, unknown>>;
  backup?: () => Promise<Record<string, unknown>>;
  verify?: () => Promise<Record<string, unknown>>;
  commit?: () => Promise<Record<string, unknown>>;
  abort?: (reason?: string) => Promise<Record<string, unknown>>;
}

interface ElectronShape {
  electronAPI?: { gpMigration?: MigrationApi };
}

function gpMigration(): MigrationApi | undefined {
  return typeof window !== 'undefined' ? (window as unknown as ElectronShape).electronAPI?.gpMigration : undefined;
}

/** 只读通道是否可用（S5 起的桌面端判据） */
export function hasMigrationBridge(): boolean {
  return typeof gpMigration()?.state === 'function';
}

/** M1 写通道是否齐备（八条全在才允许显示迁移按钮） */
export function hasMigrationWriteBridge(): boolean {
  const api = gpMigration();
  return Boolean(
    api &&
      typeof api.preview === 'function' &&
      typeof api.accept === 'function' &&
      typeof api.begin === 'function' &&
      typeof api.stage === 'function' &&
      typeof api.backup === 'function' &&
      typeof api.verify === 'function' &&
      typeof api.commit === 'function' &&
      typeof api.abort === 'function',
  );
}

/**
 * 枚举本机 legacy 存储的键摘要。只读 localStorage，不读业务正文之外的东西，
 * 计算字节数用 UTF-8（与主进程 Buffer.byteLength 同口径）。
 */
export function readLegacyKeyDigests(): LegacyKeyDigest[] {
  if (typeof localStorage === 'undefined') return [];
  const out: LegacyKeyDigest[] = [];
  let raw: string[] = [];
  try { raw = Object.keys(localStorage); } catch { return []; }
  for (const key of raw) {
    if (!key.startsWith('gp:')) continue;
    let value: string | null = null;
    try { value = localStorage.getItem(key); } catch { value = null; }
    if (typeof value !== 'string' || value.length === 0) continue;
    let bytes = 0;
    try {
      bytes = typeof TextEncoder !== 'undefined'
        ? new TextEncoder().encode(value).length
        : value.length * 3;
    } catch { bytes = value.length * 3; }
    let parseOk = true;
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { JSON.parse(trimmed); } catch { parseOk = false; }
    }
    out.push({ key, bytes, parseOk });
    if (out.length >= 400) break;
  }
  return out;
}

/** 读一次档案迁移状态。环境不支持时返回 null（UI 显示"桌面端才可读"） */
export async function readMigrationState(): Promise<MigrationStateView | null> {
  const api = gpMigration();
  if (typeof api?.state !== 'function') return null;
  try {
    const res = await api.state(readLegacyKeyDigests());
    return res && res.ok !== false && res.state ? res.state : null;
  } catch {
    return null;
  }
}

/** 读 M1 迁移总览（含准入分级/会话/备份/缺块）。失败返回 null。 */
export async function readMigrationStatus(): Promise<MigrationStatusView | null> {
  const api = gpMigration();
  if (typeof api?.status !== 'function') return null;
  try {
    const res = await api.status();
    return res && res.ok !== false && res.status ? res.status : null;
  } catch {
    return null;
  }
}

// ───────────────────────────── 本地快照 → 分块 ─────────────────────────────

/** 可迁移的四条通道（与主进程 MIGRATION_STAGE_KEYS 一致） */
export const MIGRATION_KEYS = ['gp:raw-materials', 'gp:chat-threads', 'gp:context-snapshot', 'gp:event-ledger'] as const;

/** 每块条数上限 / 每块字节软上限（主进程单块硬上限 5000 条、8MB） */
const CHUNK_ITEM_LIMIT = 200;
const CHUNK_BYTE_SOFT_LIMIT = 512 * 1024;

/** 与内核 `canonicalJson` 同口径的稳定序列化：对象键递归排序，数组保序 */
export function canonicalJson(value: unknown): string {
  const sort = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(sort);
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(node as Record<string, unknown>).sort()) {
        out[k] = sort((node as Record<string, unknown>)[k]);
      }
      return out;
    }
    return node;
  };
  return JSON.stringify(sort(value));
}

/** SHA-256 hex（WebCrypto；不可用时报错而不是静默放过） */
export async function sha256Hex(text: string): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) throw new Error('SHA256_UNAVAILABLE');
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function readRaw(key: string): string | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const v = localStorage.getItem(key);
    return typeof v === 'string' && v.length ? v : null;
  } catch {
    return null;
  }
}

/**
 * 解析一个本地存储值。两种信封：
 *  - `{v:2,data:[...]}` / `{version:2,data:[...]}` —— 存储层信封，取 data；
 *  - 裸数组；
 *  - `gp:chat-threads` 可能是 `{threads:[...],activeId}`；
 *  - `gp:context-snapshot` 是**裸字符串**（不是 JSON）。
 * 解析不了返回 null（由 preview 的 parseErrors 先行暴露，stage 时跳过而不是塞坏数据）。
 */
function unwrapValue(key: string, raw: string): unknown[] | null {
  if (key === 'gp:context-snapshot') {
    const text = raw.trim();
    if (!text) return [];
    try {
      const parsed = JSON.parse(text);
      // 兼容历史上被 JSON 序列化过的快照（"..." 字符串 / {text} 对象）
      if (typeof parsed === 'string') return parsed.trim() ? [parsed] : [];
      if (parsed && typeof parsed === 'object' && typeof (parsed as { text?: unknown }).text === 'string') {
        const t = String((parsed as { text: string }).text).trim();
        return t ? [t] : [];
      }
    } catch {
      return [raw];
    }
    return [raw];
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.data)) return obj.data;
    if (key === 'gp:chat-threads' && Array.isArray(obj.threads)) return obj.threads;
    if (key === 'gp:context-snapshot' && typeof obj.text === 'string') {
      const t = obj.text.trim();
      return t ? [t] : [];
    }
  }
  return null;
}

function chunkItems(items: unknown[]): unknown[][] {
  const out: unknown[][] = [];
  let current: unknown[] = [];
  let bytes = 0;
  for (const item of items) {
    let size = 0;
    try { size = new TextEncoder().encode(JSON.stringify(item) ?? '').length; } catch { size = 0; }
    if (current.length > 0 && (current.length >= CHUNK_ITEM_LIMIT || bytes + size > CHUNK_BYTE_SOFT_LIMIT)) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0 || out.length === 0) out.push(current);
  return out;
}

/**
 * 从本地存储构造一次完整的迁移载荷（计划 + 全部分块 + 键摘要）。
 *
 * 只读 localStorage —— 不改任何数据；返回值只交给主进程。
 * 四个通道即使没有数据也会各给一个空块，保证「计划 = 全部通道」，主进程不会因为
 * 首个键先到就误判已齐（staging-store.declarePlan 的存在理由）。
 */
export async function buildLegacyMigrationPayload(): Promise<LegacyMigrationPayload> {
  const digests = readLegacyKeyDigests();
  const chunks: LegacyChunk[] = [];
  const plan: Array<{ key: string; chunk_total: number }> = [];
  const knowable = new Set<string>(MIGRATION_KEYS);
  const extraKeys = digests.map((d) => d.key).filter((k) => !knowable.has(k) && !k.startsWith('gp:backup-'));

  for (const key of MIGRATION_KEYS) {
    const raw = readRaw(key);
    const items = raw === null ? [] : unwrapValue(key, raw);
    if (items === null) continue; // 坏 JSON：preview 会列 parseErrors，这里不塞半截数据
    const groups = chunkItems(items);
    plan.push({ key, chunk_total: groups.length });
    for (let i = 0; i < groups.length; i += 1) {
      chunks.push({
        key,
        chunk_index: i,
        chunk_total: groups.length,
        items: groups[i],
        checksum: await sha256Hex(canonicalJson(groups[i])),
      });
    }
  }
  return { plan, chunks, digests, extraKeys };
}

// ───────────────────────────── M1 写动作 ─────────────────────────────

function asRecord(res: unknown): Record<string, unknown> {
  return res && typeof res === 'object' ? (res as Record<string, unknown>) : { ok: false, code: 'ERR_MIGRATION_NO_RESPONSE' };
}

export function migrationErrorMessage(res: Record<string, unknown>): string {
  const code = typeof res.code === 'string' ? res.code : '';
  const message = typeof res.message === 'string' ? res.message : '';
  return message || code || '迁移操作失败';
}

/** 1) 预览：扫描本地存储 + 目标档案，返回准入分级（不写任何东西） */
export async function runMigrationPreview(): Promise<Record<string, unknown>> {
  const api = gpMigration();
  if (typeof api?.preview !== 'function') return { ok: false, code: 'ERR_MIGRATION_BRIDGE_MISSING' };
  return asRecord(await api.preview(readLegacyKeyDigests()));
}

/** 2) 逐条接受需要用户确认的项（隔离区/可重建数据等） */
export async function acceptMigrationItems(ids: string[]): Promise<Record<string, unknown>> {
  const api = gpMigration();
  if (typeof api?.accept !== 'function') return { ok: false, code: 'ERR_MIGRATION_BRIDGE_MISSING' };
  return asRecord(await api.accept(ids));
}

/**
 * 迁移会话令牌只从 begin 的返回值中取，且只在本进程内存里流转。
 * 令牌是 32 字节随机数的 hex（64 字符）；主进程侧仍是唯一校验方，这里只做形状守卫，
 * 不放宽任何校验。绝不写入日志、localStorage、sessionStorage 或任何持久化位置。
 */
export function migrationSessionToken(res: Record<string, unknown>): string | null {
  const token = res && typeof res.token === 'string' ? res.token : '';
  return /^[0-9a-f]{64}$/i.test(token) ? token : null;
}

/** 3) 开始迁移：进维护态（此调用成功后所有业务写被主进程拒绝），返回本次会话令牌 */
export async function beginMigration(payload?: LegacyMigrationPayload): Promise<Record<string, unknown>> {
  const api = gpMigration();
  if (typeof api?.begin !== 'function') return { ok: false, code: 'ERR_MIGRATION_BRIDGE_MISSING' };
  return asRecord(await api.begin({ windows: ['source-freeze'], plan: payload?.plan }));
}

/**
 * 4) 逐块上报快照；返回每块结果。任何一块失败即中止后续上报。
 *
 * `token` 必须来自同一次 `beginMigration()` 的返回值，并且**每一块都携带**。
 * 首次迁移与中断续跑都走这里：续跑时 begin 会重新签发会话，旧令牌随之作废。
 */
export async function stageMigrationChunks(
  payload: LegacyMigrationPayload,
  token: string,
  onProgress?: (done: number, total: number, key: string) => void,
): Promise<{ ok: boolean; staged: number; total: number; failed?: Record<string, unknown> }> {
  const api = gpMigration();
  if (typeof api?.stage !== 'function') return { ok: false, staged: 0, total: payload.chunks.length, failed: { code: 'ERR_MIGRATION_BRIDGE_MISSING' } };
  if (!/^[0-9a-f]{64}$/i.test(String(token || ''))) {
    return { ok: false, staged: 0, total: payload.chunks.length, failed: { code: 'ERR_MIGRATION_TOKEN_MISSING', message: '迁移会话令牌缺失，请刷新后重试' } };
  }
  let staged = 0;
  for (const chunk of payload.chunks) {
    const res = asRecord(await api.stage({ ...chunk, token }));
    if (res.ok === false) return { ok: false, staged, total: payload.chunks.length, failed: res };
    staged += 1;
    onProgress?.(staged, payload.chunks.length, chunk.key);
  }
  return { ok: true, staged, total: payload.chunks.length };
}

/** 5) 加密备份 + 恢复演练 */
export async function runMigrationBackup(): Promise<Record<string, unknown>> {
  const api = gpMigration();
  if (typeof api?.backup !== 'function') return { ok: false, code: 'ERR_MIGRATION_BRIDGE_MISSING' };
  return asRecord(await api.backup());
}

/** 6) 校验：准入必须 ready、备份必须已验证、计数必须一致 */
export async function runMigrationVerify(): Promise<Record<string, unknown>> {
  const api = gpMigration();
  if (typeof api?.verify !== 'function') return { ok: false, code: 'ERR_MIGRATION_BRIDGE_MISSING' };
  return asRecord(await api.verify());
}

/** 7) 提交切换（原子写凭证 → restart_required，本会话不切模式） */
export async function runMigrationCommit(): Promise<Record<string, unknown>> {
  const api = gpMigration();
  if (typeof api?.commit !== 'function') return { ok: false, code: 'ERR_MIGRATION_BRIDGE_MISSING' };
  return asRecord(await api.commit());
}

/** 8) 中止：撤销会话并回滚（仅 source_frozen 之前可用） */
export async function runMigrationAbort(reason?: string): Promise<Record<string, unknown>> {
  const api = gpMigration();
  if (typeof api?.abort !== 'function') return { ok: false, code: 'ERR_MIGRATION_BRIDGE_MISSING' };
  return asRecord(await api.abort(reason));
}

// ───────────────────────────── 文案表 ─────────────────────────────

const STAGE_COPY: Record<string, { title: string; hint: string }> = {
  not_started: {
    title: '未迁移',
    hint: '数据还在本地存储里，正式档案是空的。迁移开始前会先给你一份分项预览。',
  },
  previewed: {
    title: '预览已生成',
    hint: '已经生成迁移预览，等你逐条确认后再继续。',
  },
  awaiting_confirmation: {
    title: '等你确认',
    hint: '预览里还有需要你逐条接受的项；接受完才能开始迁移。',
  },
  maintenance_entered: {
    title: '迁移中',
    hint: '已进入迁移维护态：期间所有业务写入与数据外发都已关闭。不要关闭应用。',
  },
  source_frozen: {
    title: '迁移中',
    hint: '数据源已冻结，正在分块装载你的记录。不要关闭应用。',
  },
  snapshot_received: {
    title: '迁移中',
    hint: '快照已收齐，正在生成加密备份。不要关闭应用。',
  },
  backup_verified: {
    title: '迁移中',
    hint: '加密备份已通过恢复演练，正在核对准入条件。不要关闭应用。',
  },
  staging_ready: {
    title: '迁移中',
    hint: '装载完成，正在做切换前校验。不要关闭应用。',
  },
  verification_passed: {
    title: '迁移中',
    hint: '校验通过，正在原子提交切换凭证。不要关闭应用。',
  },
  cutover_manifest_committed: {
    title: '迁移中',
    hint: '切换凭证已写盘，正在收尾。不要关闭应用。',
  },
  restart_required: {
    title: '需重启',
    hint: '切换凭证已安全落盘，重启应用后才启用正式档案（现在不会改任何数据）。',
  },
  cutover_verified: {
    title: '正式档案已启用',
    hint: '重启校验通过，数据已在新档案里；旧存储保留一段时间以便回退。',
  },
  legacy_retention: {
    title: '正式档案已启用',
    hint: '新的正式档案正在使用；旧的本地存储仅保留待清理，不再是事实源。',
  },
  completed: {
    title: '正式档案',
    hint: '当前使用正式档案（文件权威），本地存储只作历史留存。',
  },
  failed: {
    title: '迁移失败',
    hint: '迁移停在失败现场，已有数据不会被自动覆盖。先看阻断与错误码，再决定续跑还是回滚。',
  },
  rollback_required: {
    title: '需回滚',
    hint: '迁移需要回滚补偿才能继续使用；先看错误码与保留策略。',
  },
  rolled_back: {
    title: '已回滚',
    hint: '迁移已回滚，数据仍以本地存储为准；重新迁移会生成新的迁移编号。',
  },
  recovery: {
    title: '需恢复',
    hint: '迁移停在需要处理的现场。数据不会被自动覆盖，先看阻断项再决定下一步。',
  },
  unknown: {
    title: '状态不可读',
    hint: '暂时读不到档案状态。这不影响现有数据，可以重试。',
  },
};

/** 阶段 → 用户可读文案（唯一口径，徽标与设置页共用） */
export function migrationStageCopy(stage: string | null | undefined): { title: string; hint: string } {
  return STAGE_COPY[String(stage || 'unknown')] || STAGE_COPY.unknown;
}

/** 迁移进行中/待收敛的阶段（决定是否提示「不要关闭应用」并锁 UI） */
export const CONVERGING_STAGES = [
  'maintenance_entered',
  'source_frozen',
  'snapshot_received',
  'backup_verified',
  'staging_ready',
  'verification_passed',
  'cutover_manifest_committed',
] as const;

export function isConvergingStage(stage: string | null | undefined): boolean {
  return (CONVERGING_STAGES as readonly string[]).includes(String(stage || ''));
}

/** 是否处于维护态（业务写会被主进程拒绝）—— UI 用来说明"为什么点不动" */
export function isMaintenanceStage(stage: string | null | undefined): boolean {
  const s = String(stage || '');
  return isConvergingStage(s) || s === 'restart_required';
}
