/**
 * D3a-3-3A：A 类 D2 首次 cutover 生成三层 shadow/staging（设计 v0.2.1 §5.1，只准备、不激活）。
 *
 * 输入是 D2 `prepareLegacyEvents` 产出的 live（保序最小事件，无正文）+ archive（正文归档，
 * 带 body_sha256）。本模块是**纯函数**：
 *   1) 按物理顺序把 live + archive 重组成旧内联 LedgerEvent 形状（正文只来自 archive，
 *      绝不采信 renderer/其它来源）；
 *   2) 阶段一 `projectLegacySemanticsBatch` 做身份无关的语义投影（复用唯一 EventRegistry，
 *      本模块不复制任何投影规则）；
 *   3) archive 逐条完整性对账（重算 checksumOf(payload) 必须等于归档 body_sha256），
 *      has_payload 与 archive 条目必须双射，缺失/重复/意外条目全部 blocking；
 *   4) 阶段二 `materializeSemanticsBatch` 按 IdentityContext={kind:'first_cutover',migration_id}
 *      确定性物化身份（seq 从 0 按物理序连续分配），再过 assertMaterializationGate；
 *   5) 产出文件端三层 shadow 记录（envelopes 数组 / links 按 event_id / bodies 按 body_id）。
 *
 * 边界（§9.1）：本模块**不激活**——不写 ledger_mode/激活元组、不迁在线内联桶、不生成
 * activation journal、不产生 stubs/proposals、不要求重启；三层信封 event_id 与 D2
 * buildFinalEvents 的内联 target id 用同一命名空间+name 规范派生，逐字节一致（shadow 并行态
 * 加载闭合要求二者一一对齐）。产物只供 D3a-3-4 唯一激活协调器消费。
 *
 * 失败语义：内容级问题（六类 quarantine、archive 对账失败）返回 ok:false + 封闭 blocking
 * 清单，调用方必须中止 cutover（六类全部不可用户放行）；只有编程/ staging 结构级错误
 * （migration_id 非 UUID、物理序断裂）抛 StorageError fail-closed。确定性：不读时钟、不随机。
 */
import { z } from 'zod';
import type { LedgerEvent } from './events';
import {
  projectLegacySemanticsBatch,
  materializeSemanticsBatch,
  assertMaterializationGate,
  type LegacyBatchItem,
  type SemanticsBatchResult,
  type MaterializationGateReport,
  type QuarantinedLegacyEvent,
} from './event-activation';
import type {
  EventTriple,
  MinimalEventEnvelope,
  EventLinkBody,
  EventBody,
} from './event-layers';
import { LEGACY_MIGRATION_ID_NAMESPACE } from './event-activation';
import { uuidV5 } from './name-uuid';
import { checksumOf } from '../storage/receipt';
import { StorageError } from '../storage/errors';

/** D2 prepareLegacyEvents 的 live 最小事件形状（正文已剥离到 archive） */
export interface LegacyLiveEvent {
  legacy_event_id: string;
  legacy_index: number;
  event_type: string | null;
  object_id: string | null;
  object_type: string | null;
  timestamp: string | number | null;
  actor: string | null;
  source: string | null;
  has_payload?: boolean;
  body_ref?: string | null;
}

/** D2 prepareLegacyEvents 的 archive 正文归档条目 */
export interface LegacyArchiveEntry {
  legacy_event_id: string;
  legacy_index: number;
  body_sha256: string | null;
  payload: Record<string, unknown>;
  captured_at?: string;
}

/** archive 层封闭阻断原因码（语义层六类见 event-activation.QUARANTINE_REASON_CODES） */
export const FIRST_CUTOVER_ARCHIVE_REASONS = [
  'archive_sha_mismatch',
  'archive_missing',
  'archive_duplicate',
  'archive_unexpected',
  'archive_shape_invalid',
  'live_shape_invalid',
] as const;
export type FirstCutoverArchiveReason = (typeof FIRST_CUTOVER_ARCHIVE_REASONS)[number];

export interface FirstCutoverBlocking {
  legacy_index: number;
  legacy_event_id: string | null;
  /** 问题所处阶段：semantics=语义投影六类；archive=正文归档对账；identity=身份物化/对齐 */
  stage: 'semantics' | 'archive' | 'identity';
  reason_code: string;
  /** 恒阻断（六类 quarantine 与 archive 对账均不可用户放行） */
  blocking: true;
  /** 非稳定调试细节（≤300，不含正文） */
  diagnostics: string;
}

export interface FirstCutoverReconciliation {
  legacy_event_id: string;
  legacy_index: number;
  /** archive 对**整份旧 payload** 的校验和（迁移期完整性检查，非防篡改）；无正文为 null */
  archive_body_sha256: string | null;
  /** 三层内容体对**投影后正文负载**的校验和；无内容体为 null */
  projected_content_sha256: string | null;
  has_link: boolean;
  has_body: boolean;
}

export interface FirstCutoverShadowCounts {
  envelope_count: number;
  link_count: number;
  body_count: number;
  archive_count: number;
  expected_envelopes: number;
  expected_links: number;
  expected_content_bodies: number;
}

export interface FirstCutoverShadowOk {
  ok: true;
  migration_id: string;
  /** 按 ledger_seq 物理序排列的正式信封（文件端 data 数组） */
  envelopes: MinimalEventEnvelope[];
  /** 外层键 = link.event_id */
  links: Record<string, EventLinkBody>;
  /** 外层键 = body.body_id */
  bodies: Record<string, EventBody>;
  triples: EventTriple[];
  counts: FirstCutoverShadowCounts;
  reconciliation: FirstCutoverReconciliation[];
  gate: MaterializationGateReport;
}

export interface FirstCutoverShadowFailure {
  ok: false;
  migration_id: string;
  blocking: FirstCutoverBlocking[];
}

export type FirstCutoverShadowResult = FirstCutoverShadowOk | FirstCutoverShadowFailure;

export interface BuildFirstCutoverShadowInput {
  migrationId: string;
  liveEvents: ReadonlyArray<LegacyLiveEvent>;
  archive: ReadonlyArray<LegacyArchiveEntry>;
}

const UuidSchema = z.string().uuid();
const DIAG_MAX = 300;

function clip(text: string): string {
  return text.length > DIAG_MAX ? text.slice(0, DIAG_MAX) : text;
}

/** 与 finalize-cutover.isoTimestamp 同口径：数字时间戳转 ISO，字符串原值，null/非法 fail-closed */
function normalizeTimestamp(ts: string | number | null, legacyId: string): string {
  if (typeof ts === 'number') {
    if (!Number.isFinite(ts)) {
      throw new StorageError('ERR_EVENT_CORRUPT', `旧事件 ${legacyId} 时间戳非法（非有限数字）`);
    }
    return new Date(ts).toISOString();
  }
  if (typeof ts === 'string' && z.string().datetime().safeParse(ts).success) return ts;
  throw new StorageError('ERR_EVENT_CORRUPT', `旧事件 ${legacyId} 缺少合法 ISO 时间戳`);
}

function quarantineToBlocking(q: QuarantinedLegacyEvent): FirstCutoverBlocking {
  return {
    legacy_index: q.legacy_index,
    legacy_event_id: q.legacy_event_id,
    stage: 'semantics',
    reason_code: q.reason_code,
    blocking: true,
    diagnostics: q.diagnostics,
  };
}

/**
 * A 类首次 cutover：live+archive → 三层 shadow（只准备、不激活）。
 * 纯函数、确定性；内容级阻断返回 ok:false，结构级错误抛 StorageError。
 */
export function buildFirstCutoverShadow(input: BuildFirstCutoverShadowInput): FirstCutoverShadowResult {
  const migrationId = input.migrationId;
  const idParse = UuidSchema.safeParse(migrationId);
  if (!idParse.success) {
    throw new StorageError(
      'ERR_INVALID_STATE',
      'first_cutover 的 migration_id 必须是合法 UUID（身份派生命名空间输入）',
    );
  }
  // live/archive 必须是数组：staging 结构损坏时 fail-closed，绝不静默置空（否则会丢正文/丢事件）
  if (!Array.isArray(input.liveEvents)) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'first_cutover 的 liveEvents 必须是数组');
  }
  if (!Array.isArray(input.archive)) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'first_cutover 的 archive 必须是数组');
  }
  const liveEvents = [...input.liveEvents];
  const archive = [...input.archive];

  const blocking: FirstCutoverBlocking[] = [];
  const archiveBlocking = (
    live: LegacyLiveEvent | null,
    index: number,
    reason: FirstCutoverArchiveReason,
    diagnostics: string,
  ): void => {
    blocking.push({
      legacy_index: index,
      legacy_event_id: live ? String(live.legacy_event_id) : null,
      stage: 'archive',
      reason_code: reason,
      blocking: true,
      diagnostics: clip(diagnostics),
    });
  };

  // ① archive 建索引：逐条严格形状校验（结构损坏 fail-closed），重复 legacy_event_id 直接 blocking
  const archiveById = new Map<string, LegacyArchiveEntry>();
  archive.forEach((a, pos) => {
    if (!a || typeof a !== 'object' || Array.isArray(a)
      || typeof a.legacy_event_id !== 'string' || a.legacy_event_id.length === 0
      || !Number.isSafeInteger(a.legacy_index) || a.legacy_index < 0
      || !a.payload || typeof a.payload !== 'object' || Array.isArray(a.payload)) {
      archiveBlocking(null, -1, 'archive_shape_invalid', `archive[${pos}] 形状非法（缺合法 legacy_event_id/legacy_index/payload）`);
      return;
    }
    if (archiveById.has(a.legacy_event_id)) {
      archiveBlocking(null, a.legacy_index, 'archive_duplicate', `archive 存在重复 legacy_event_id: ${a.legacy_event_id}`);
      return;
    }
    archiveById.set(a.legacy_event_id, a);
  });

  // ② 物理序校验 + 重组成旧 LedgerEvent 形状（正文只来自 archive），同时做 archive 双射/哈希对账
  const items: LegacyBatchItem[] = [];
  const payloadById = new Map<string, Record<string, unknown>>();
  const reconciliationSeed: Array<{
    live: LegacyLiveEvent;
    archiveEntry: LegacyArchiveEntry | null;
  }> = [];

  liveEvents.forEach((live, position) => {
    if (!live || typeof live !== 'object') {
      throw new StorageError('ERR_EVENT_CORRUPT', `live[${position}] 不是对象（staging 结构损坏）`);
    }
    const idx = live.legacy_index;
    if (!Number.isSafeInteger(idx) || idx !== position) {
      // staging assemble 已按物理序排序，这里断裂属于 staging 结构损坏，fail-closed
      throw new StorageError(
        'ERR_EVENT_CORRUPT',
        `live 事件物理顺序断裂：位置 ${position} 的 legacy_index=${String(idx)}`,
      );
    }
    const legacyId = String(live.legacy_event_id);
    const hasPayload = live.has_payload === true;
    const archiveEntry = archiveById.get(legacyId) ?? null;

    if (hasPayload) {
      if (!archiveEntry) {
        archiveBlocking(live, idx, 'archive_missing', `live 声明有正文但 archive 缺失: ${legacyId}`);
      } else if (archiveEntry.legacy_index !== idx) {
        archiveBlocking(live, idx, 'archive_shape_invalid',
          `archive legacy_index=${String(archiveEntry.legacy_index)} 与 live=${String(idx)} 错位: ${legacyId}`);
      } else {
        const payload = archiveEntry.payload;
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          archiveBlocking(live, idx, 'live_shape_invalid', 'archive payload 不是对象');
        } else {
          const declared = archiveEntry.body_sha256;
          const recomputed = checksumOf(payload);
          // body_sha256 必须是非空十六进制串且与重算一致；缺/空一律阻断，不得跳过校验
          if (typeof declared !== 'string' || declared.length === 0) {
            archiveBlocking(live, idx, 'archive_shape_invalid', `archive 缺少/为空 body_sha256: ${legacyId}`);
          } else if (declared !== recomputed) {
            archiveBlocking(live, idx, 'archive_sha_mismatch',
              `archive 正文校验和不一致: ${legacyId}（迁移期完整性检查失败）`);
          }
          payloadById.set(legacyId, payload);
        }
      }
    } else if (archiveEntry) {
      archiveBlocking(live, idx, 'archive_unexpected', `live 声明无正文但 archive 存在条目: ${legacyId}`);
    }
    reconciliationSeed.push({ live, archiveEntry });

    // 组装投影输入；archive 阻断时 payload 退空，让语义层继续跑，但最终 ok 仍为 false
    let timestamp: string;
    try {
      timestamp = normalizeTimestamp(live.timestamp, legacyId);
    } catch {
      archiveBlocking(live, idx, 'live_shape_invalid', '旧事件时间戳无法归一为合法 ISO 字符串');
      timestamp = '1970-01-01T00:00:00.000Z';
    }
    const candidate = {
      id: legacyId,
      event_type: live.event_type,
      object_id: live.object_id,
      object_type: live.object_type,
      timestamp,
      actor: live.actor,
      source: live.source,
      payload: payloadById.get(legacyId) ?? {},
      idempotency_key: null,
      proposal_id: null,
    } as unknown as LedgerEvent;
    items.push({ legacy_index: idx, ev: candidate });
  });

  // ③ 阶段一：语义投影（唯一 EventRegistry；物理序/批次去重/六类 quarantine 在此归类）
  let batch: SemanticsBatchResult;
  try {
    batch = projectLegacySemanticsBatch(items);
  } catch (err) {
    throw new StorageError(
      'ERR_EVENT_CORRUPT',
      `A 类首迁语义投影失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  batch.quarantined.forEach((q) => blocking.push(quarantineToBlocking(q)));

  // archive 有孤儿条目（任何 live 都不引用）也视为意外正文，blocking
  const liveIdSet = new Set(liveEvents.map((l) => String(l.legacy_event_id)));
  for (const id of archiveById.keys()) {
    if (!liveIdSet.has(id)) {
      blocking.push({
        legacy_index: archiveById.get(id)!.legacy_index ?? -1,
        legacy_event_id: id,
        stage: 'archive',
        reason_code: 'archive_unexpected',
        blocking: true,
        diagnostics: clip(`archive 正文在 live 中无对应事件: ${id}`),
      });
    }
  }

  if (blocking.length > 0) {
    return { ok: false, migration_id: migrationId, blocking };
  }

  // ④ 阶段二：确定性身份物化（first_cutover，seq 从 0 连续分配）+ 物化闸门
  let triples: EventTriple[];
  try {
    triples = materializeSemanticsBatch(
      batch.semantics,
      () => ({ kind: 'first_cutover', migration_id: migrationId }),
      0,
    ) as EventTriple[];
    assertMaterializationGate(batch, triples);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    blocking.push({
      legacy_index: -1,
      legacy_event_id: null,
      stage: 'identity',
      reason_code: 'unsafe_envelope',
      blocking: true,
      diagnostics: clip(`身份物化/闸门失败: ${msg}`),
    });
    return { ok: false, migration_id: migrationId, blocking };
  }

  // ⑤ 身份对齐：信封 event_id 必须等于内联 target id 公式、seq 必须等于物理位置
  const envelopes: MinimalEventEnvelope[] = [];
  const links: Record<string, EventLinkBody> = {};
  const bodies: Record<string, EventBody> = {};
  const reconciliation: FirstCutoverReconciliation[] = [];

  triples.forEach((triple, position) => {
    const sem = batch.semantics[position];
    const expectedEventId = uuidV5(LEGACY_MIGRATION_ID_NAMESPACE, `${migrationId}:${sem.legacy_event_id}`);
    const env = triple.envelope as MinimalEventEnvelope;
    if (env.event_id !== expectedEventId) {
      throw new StorageError('ERR_EVENT_CORRUPT', 'A 类首迁信封 event_id 与确定性派生公式不一致');
    }
    if (env.ledger_seq !== position) {
      throw new StorageError('ERR_EVENT_CORRUPT', 'A 类首迁信封 ledger_seq 与物理顺序不一致');
    }
    envelopes.push(env);
    if (triple.link) {
      if (triple.link.event_id !== env.event_id) {
        throw new StorageError('ERR_EVENT_CORRUPT', 'A 类首迁关联体 event_id 与信封不一致');
      }
      links[env.event_id] = triple.link;
    }
    if (triple.body) {
      if (triple.body.event_id !== env.event_id) {
        throw new StorageError('ERR_EVENT_CORRUPT', 'A 类首迁内容体 event_id 与信封不一致');
      }
      bodies[triple.body.body_id] = triple.body;
    }
    const seed = reconciliationSeed[position];
    reconciliation.push({
      legacy_event_id: sem.legacy_event_id,
      legacy_index: position,
      archive_body_sha256: seed.archiveEntry ? (seed.archiveEntry.body_sha256 ?? checksumOf(seed.archiveEntry.payload)) : null,
      projected_content_sha256: sem.contentSha256,
      has_link: sem.hasLink,
      has_body: sem.hasBody,
    });
  });

  const gate = assertMaterializationGate(batch, triples);
  const counts: FirstCutoverShadowCounts = {
    envelope_count: envelopes.length,
    link_count: Object.keys(links).length,
    body_count: Object.keys(bodies).length,
    archive_count: archive.length,
    expected_envelopes: batch.counts.expected_envelopes - batch.counts.quarantined,
    expected_links: batch.counts.expected_links,
    expected_content_bodies: batch.counts.expected_content_bodies,
  };

  return {
    ok: true,
    migration_id: migrationId,
    envelopes,
    links,
    bodies,
    triples,
    counts,
    reconciliation,
    gate,
  };
}
