/**
 * D3a-3-3B：B 类「已有三层影子」库的离线校验、原样晋升准备与缺失项补建（设计 v0.2.1 §5.2，只准备、不激活）。
 *
 * 与 A 类（first-cutover-shadow，D2 首次 cutover 从 live+archive 全新派生）不同，B 类面对的是
 * 当前 `inline_with_validated_shadow` 自用库：内联 event-ledger 仍是运行期权威，同时 D3a-1/2 已经
 * 在同一事务并行持久化了三层影子（运行期影子 event_id 沿用内联 id，audit_token/body_id 为当时随机
 * 生成并已落盘）。3-3B 在**离线**状态下（不走正常业务 StorageAdapter——它对缺失影子已 fail-closed，
 * 可能根本构造不出来）做四件事：
 *   1) 逐条校验内联账本与既有三层影子闭合（数量/物理序/id 对应/全字段语义，而不只是 has_* 标记）；
 *   2) 合法且一致的既有影子标记 promoted「待原样晋升」，**身份零改动**：完全复用既有
 *      event_id/audit_token/body_id/ledger_seq，函数体内不重新分配，并用旧事件重投语义 + 既有身份
 *      重组 expected triple 做 canonical 深比较（复用 event-activation.promoteShadow，篡改正文即便
 *      同步重算 content_sha256 也阻断）；
 *   3) 仅对确认缺失的内联事件在 staging 补建 backfilled，身份由**已持久化**的 activation_id +
 *      legacy_event_id 经 RFC4122 v5 确定性派生，崩溃重跑逐字节一致；不读时钟、不随机；
 *   4) v4 导入对齐存根（无内联事件）作为 carried_stub 原样携带，身份零改动、不重新投影。
 *
 * 序列不变量：既有成员（promoted 内联 + carried_stub）的 ledger_seq 是已落盘身份，禁止重排；
 * 缺失内联事件按内联物理序用「既有 seq 骨架 + 物理锚点插入」定位目标 rank，最终要求**每个既有成员
 * 的 rank 都等于其既有 ledger_seq**，否则说明补建会迫使既有身份改号，判 sequence_break 阻断
 * （不允许靠重编号既有信封来腾位置）。
 *
 * 边界（§9.1）：纯函数、不落盘、不迁移、不写 ledger_mode/激活元组、不生成 activation journal、
 * 不要求重启；产物（晋升/补建/携带/冲突清单 + 目标三层）只供 D3a-3-4 唯一激活协调器消费。
 * 内容级问题返回 ok:false + 封闭 blocking 清单（全部 blocking、用户不可放行）；结构级编程错误
 * （activation_id 非 UUID、入参非数组）抛 StorageError fail-closed。
 */
import { z } from 'zod';
import type { LedgerEvent } from './events';
import {
  MinimalEventEnvelopeSchema,
  EventLinkBodySchema,
  EventBodySchema,
  ImportAlignmentStubSchema,
  type MinimalEventEnvelope,
  type EventLinkBody,
  type EventBody,
  type EventTriple,
  type ImportAlignmentStub,
} from './event-layers';
import {
  projectLegacySemanticsBatch,
  materializeEventIdentity,
  materializationGateReport,
  type LegacyBatchItem,
  type SemanticsBatchResult,
  type MaterializationGateReport,
  type QuarantinedLegacyEvent,
} from './event-activation';
import { validateTripleConsistency, type LegacyEventSemantics } from './event-registry';
import { deepEqual } from '../storage/receipt';
import { StorageError } from '../storage/errors';

const UuidSchema = z.string().uuid();
const DIAG_MAX = 300;

function clip(text: string): string {
  return text.length > DIAG_MAX ? text.slice(0, DIAG_MAX) : text;
}

/** B 类自身的封闭阻断原因码（语义层六类见 event-activation.QUARANTINE_REASON_CODES） */
export const SHADOW_PROMOTION_REASON_CODES = [
  /** 既有影子与旧事件重投语义不一致（同 id 异内容，含篡改正文并同步重算哈希） */
  'shadow_conflict',
  /** 既有信封在内联账本与导入存根中都找不到对应来源 */
  'orphan_shadow',
  /** 既有信封 event_id 重复 */
  'duplicate_shadow_envelope',
  /** links/bodies/stubs 外层键不符、孤儿 link/body、一事件多 body 等离线层结构损坏 */
  'shadow_layer_shape',
  /** 补建会迫使既有信封重排 ledger_seq（身份零改动不允许） */
  'sequence_break',
  /** B 类要求至少存在一个既有信封；完全没有三层影子属于 A 类首迁，不是 B 类 */
  'no_existing_shadow',
  /** 身份物化/装配失败 */
  'unsafe_envelope',
] as const;
export type ShadowPromotionReasonCode = (typeof SHADOW_PROMOTION_REASON_CODES)[number];

export type PromotionStage = 'semantics' | 'promote' | 'layer' | 'identity' | 'sequence';

export interface ShadowPromotionBlocking {
  /** 内联物理位置；孤儿/层结构等无内联位置时为 -1 */
  legacy_index: number;
  legacy_event_id: string | null;
  stage: PromotionStage;
  reason_code: string;
  blocking: true;
  /** 六类与 B 类原因均不可用户放行 */
  user_accept_allowed: false;
  /** 非稳定调试细节（≤300，不含正文） */
  diagnostics: string;
}

/** 一条内联事件/存根在晋升计划中的处置方式 */
export type PromotionDisposition = 'promoted' | 'backfilled' | 'carried_stub';

export interface PromotionIdentity {
  event_id: string;
  audit_token: string;
  body_id: string | null;
  ledger_seq: number;
}

export interface PromotionItem {
  disposition: PromotionDisposition;
  /** 内联物理位置；carried_stub 无内联位置，为 -1 */
  legacy_index: number;
  legacy_event_id: string;
  /** 目标账本序号（=最终 rank；promoted/carried 必须等于既有 ledger_seq） */
  target_seq: number;
  /** 组装完成、过严格 Schema 的目标三层 */
  triple: EventTriple;
  identity: PromotionIdentity;
  /** promoted/carried_stub：身份是否与既有逐字节一致（恒应为 true，留作显式证据） */
  identity_unchanged: boolean;
}

export interface ExistingShadowLayer {
  /** 既有信封（磁盘 data 数组，顺序不预设，规划器按 seq 重建序） */
  envelopes: MinimalEventEnvelope[];
  /** 外层键 = link.event_id */
  links: Record<string, EventLinkBody>;
  /** 外层键 = body.body_id */
  bodies: Record<string, EventBody>;
  /** v4 导入对齐存根，外层键 = stub.event_id（无则空对象） */
  stubs?: Record<string, ImportAlignmentStub>;
}

export interface PlanShadowPromotionInput {
  /** backfill 身份种子（UUID）；未来由 3-4 在 staging 开始前持久化进 activation journal */
  activationId: string;
  /** 内联账本事件，严格物理序（数组位置即物理位置） */
  inlineEvents: LedgerEvent[];
  /** 既有三层影子（离线读出，可能缺项） */
  existing: ExistingShadowLayer;
}

export interface ShadowPromotionCounts {
  inline_count: number;
  existing_envelope_count: number;
  stub_count: number;
  promoted_count: number;
  backfilled_count: number;
  carried_stub_count: number;
  /** 内联事件语义层期望信封/关联/内容体数 */
  expected_envelopes: number;
  expected_links: number;
  expected_content_bodies: number;
  /** 内联派生（promoted+backfilled）实际数 */
  inline_actual_envelopes: number;
  inline_actual_links: number;
  inline_actual_content_bodies: number;
}

export interface ShadowPromotionOk {
  ok: true;
  activation_id: string;
  /** 按 target_seq 排序的完整目标三层（内联派生 + 携带存根） */
  intended: EventTriple[];
  /** 同上顺序的逐条清单 */
  items: PromotionItem[];
  promoted: PromotionItem[];
  backfilled: PromotionItem[];
  carriedStubs: PromotionItem[];
  counts: ShadowPromotionCounts;
  /** 内联派生集合的物化闸门报告 */
  gate: MaterializationGateReport;
}

export interface ShadowPromotionFailure {
  ok: false;
  activation_id: string;
  blocking: ShadowPromotionBlocking[];
}

export type ShadowPromotionResult = ShadowPromotionOk | ShadowPromotionFailure;

interface OrderedMember {
  /** 内联物理位置；存根为 -1 */
  inlineIndex: number;
  id: string;
  kind: 'inline' | 'stub';
  /** 既有 seq；缺失内联在插入前为 null */
  existingSeq: number | null;
}

/**
 * B 类离线晋升规划（纯函数、确定性）。
 */
export function planShadowPromotion(input: PlanShadowPromotionInput): ShadowPromotionResult {
  // ① 结构级入参校验（编程错误 fail-closed，直接抛）
  const idParse = UuidSchema.safeParse(input?.activationId);
  if (!idParse.success) {
    throw new StorageError(
      'ERR_INVALID_STATE',
      'planShadowPromotion 的 activationId 必须是合法 UUID（backfill 身份派生种子）',
    );
  }
  const activationId = idParse.data;
  if (!Array.isArray(input.inlineEvents)) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'planShadowPromotion 的 inlineEvents 必须是数组');
  }
  const existing = input.existing;
  if (
    !existing || typeof existing !== 'object' ||
    !Array.isArray(existing.envelopes) ||
    (existing.links !== undefined && (typeof existing.links !== 'object' || Array.isArray(existing.links))) ||
    (existing.bodies !== undefined && (typeof existing.bodies !== 'object' || Array.isArray(existing.bodies)))
  ) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'planShadowPromotion 的 existing 三层影子形状非法');
  }
  const linksRec = existing.links ?? {};
  const bodiesRec = existing.bodies ?? {};
  const stubsRec = existing.stubs ?? {};

  const blocking: ShadowPromotionBlocking[] = [];
  const addBlocking = (
    stage: PromotionStage,
    legacy_index: number,
    legacy_event_id: string | null,
    reason_code: ShadowPromotionReasonCode | string,
    diagnostics: string,
  ): void => {
    blocking.push({
      stage, legacy_index, legacy_event_id, reason_code,
      blocking: true, user_accept_allowed: false, diagnostics: clip(diagnostics),
    });
  };

  // ② 离线层结构闭合校验（offline reader 绕过了正常 adapter，这些检查必须在此补齐）
  const envById = new Map<string, MinimalEventEnvelope>();
  for (const env of existing.envelopes) {
    const parsed = MinimalEventEnvelopeSchema.safeParse(env);
    if (!parsed.success) {
      addBlocking('layer', -1, env?.event_id ?? null, 'shadow_layer_shape',
        `既有信封不符合 MinimalEventEnvelopeSchema: ${parsed.error.issues[0]?.message ?? ''}`);
      continue;
    }
    if (envById.has(parsed.data.event_id)) {
      addBlocking('layer', -1, parsed.data.event_id, 'duplicate_shadow_envelope', '既有三层信封 event_id 重复');
      continue;
    }
    envById.set(parsed.data.event_id, parsed.data);
  }
  const linkByEvent = new Map<string, EventLinkBody>();
  for (const [outerKey, rawLink] of Object.entries(linksRec)) {
    const parsed = EventLinkBodySchema.safeParse(rawLink);
    if (!parsed.success) {
      addBlocking('layer', -1, outerKey, 'shadow_layer_shape', `既有关联体不符合 Schema: ${parsed.error.issues[0]?.message ?? ''}`);
      continue;
    }
    const link = parsed.data;
    if (outerKey !== link.event_id) {
      addBlocking('layer', -1, link.event_id, 'shadow_layer_shape', `关联体外层键 ${outerKey} 与内部 event_id 不一致`);
      continue;
    }
    if (!envById.has(link.event_id)) {
      addBlocking('layer', -1, link.event_id, 'shadow_layer_shape', '存在孤儿关联体（无对应既有信封）');
      continue;
    }
    linkByEvent.set(link.event_id, link);
  }
  const bodyByEvent = new Map<string, EventBody>();
  for (const [outerKey, rawBody] of Object.entries(bodiesRec)) {
    const parsed = EventBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      addBlocking('layer', -1, outerKey, 'shadow_layer_shape', `既有内容体不符合 Schema: ${parsed.error.issues[0]?.message ?? ''}`);
      continue;
    }
    const body = parsed.data;
    if (outerKey !== body.body_id) {
      addBlocking('layer', -1, body.body_id, 'shadow_layer_shape', `内容体外层键 ${outerKey} 与内部 body_id 不一致`);
      continue;
    }
    if (!envById.has(body.event_id)) {
      addBlocking('layer', -1, body.body_id, 'shadow_layer_shape', '存在孤儿内容体（无对应既有信封）');
      continue;
    }
    if (bodyByEvent.has(body.event_id)) {
      addBlocking('layer', -1, body.event_id, 'shadow_layer_shape', '同一既有事件存在多个内容体');
      continue;
    }
    bodyByEvent.set(body.event_id, body);
  }
  const stubById = new Map<string, ImportAlignmentStub>();
  for (const [outerKey, rawStub] of Object.entries(stubsRec)) {
    const parsed = ImportAlignmentStubSchema.safeParse(rawStub);
    if (!parsed.success) {
      addBlocking('layer', -1, outerKey, 'shadow_layer_shape', `导入存根不符合 Schema: ${parsed.error.issues[0]?.message ?? ''}`);
      continue;
    }
    const stub = parsed.data;
    if (outerKey !== stub.event_id) {
      addBlocking('layer', -1, stub.event_id, 'shadow_layer_shape', `存根外层键 ${outerKey} 与内部 event_id 不一致`);
      continue;
    }
    stubById.set(stub.event_id, stub);
  }

  // B 类前提：至少存在一个既有信封（否则是 A 类首迁，不是 B 类晋升）
  if (existing.envelopes.length === 0) {
    addBlocking('layer', -1, null, 'no_existing_shadow',
      'B 类晋升要求既有三层影子非空；完全没有三层信封属于 A 类首次 cutover');
  }

  // ③ 语义投影（唯一 EventRegistry；物理序/去重/六类 quarantine 在此归类）
  const items: LegacyBatchItem[] = input.inlineEvents.map((ev, position) => ({ legacy_index: position, ev }));
  let batch: SemanticsBatchResult;
  try {
    batch = projectLegacySemanticsBatch(items);
  } catch (err) {
    throw new StorageError(
      'ERR_EVENT_CORRUPT',
      `B 类语义投影失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const semByIndex = new Map<number, LegacyEventSemantics>();
  batch.semantics.forEach((sem) => {
    const pos = input.inlineEvents.findIndex((e) => e.id === sem.legacy_event_id);
    if (pos >= 0) semByIndex.set(pos, sem);
  });
  batch.quarantined.forEach((q: QuarantinedLegacyEvent) => {
    addBlocking('semantics', q.legacy_index, q.legacy_event_id, q.reason_code, q.diagnostics);
  });

  const inlineIdSet = new Set(input.inlineEvents.map((e) => e.id));

  // ④ 既有信封来源闭合：每个既有信封必须能对应到一个内联事件或一个导入存根，否则孤儿阻断
  for (const env of envById.values()) {
    if (!inlineIdSet.has(env.event_id) && !stubById.has(env.event_id)) {
      addBlocking('layer', -1, env.event_id, 'orphan_shadow',
        '既有三层信封在内联账本与导入存根中都找不到来源');
    }
    if (inlineIdSet.has(env.event_id) && stubById.has(env.event_id)) {
      addBlocking('layer', -1, env.event_id, 'shadow_layer_shape',
        '同一 event_id 同时存在内联事件与导入存根（来源必须唯一）');
    }
  }
  // 存根必须有对应既有信封
  for (const stub of stubById.values()) {
    const env = envById.get(stub.event_id);
    if (!env) {
      addBlocking('layer', -1, stub.event_id, 'orphan_shadow', '导入存根没有对应既有信封');
    } else if (env.ledger_seq !== stub.ledger_seq) {
      addBlocking('sequence', -1, stub.event_id, 'sequence_break',
        `存根 ledger_seq=${String(stub.ledger_seq)} 与既有信封 seq=${String(env.ledger_seq)} 不一致`);
    }
  }

  // ⑤ 目标全局序：既有 seq 骨架 + 缺失内联按物理锚点插入（不重排既有身份）
  // 既有成员（有信封的内联 + 存根）按既有 seq 排序作为骨架
  const backbone: OrderedMember[] = [];
  for (const env of envById.values()) {
    const isStub = stubById.has(env.event_id);
    const inlineIndex = isStub ? -1 : input.inlineEvents.findIndex((e) => e.id === env.event_id);
    if (!isStub && inlineIndex < 0) continue; // 孤儿已在④记录
    backbone.push({ inlineIndex, id: env.event_id, kind: isStub ? 'stub' : 'inline', existingSeq: env.ledger_seq });
  }
  backbone.sort((a, b) => (a.existingSeq ?? 0) - (b.existingSeq ?? 0));
  // 既有 seq 不得重复
  const seenSeq = new Set<number>();
  for (const m of backbone) {
    if (m.existingSeq === null) continue;
    if (seenSeq.has(m.existingSeq)) {
      addBlocking('sequence', m.inlineIndex, m.id, 'sequence_break', `既有 ledger_seq=${String(m.existingSeq)} 重复`);
    }
    seenSeq.add(m.existingSeq);
  }

  // 缺失内联事件（有语义、无既有信封）按物理序逐个插入到「下一个既有内联锚点」之前
  const ordered: OrderedMember[] = backbone.map((m) => ({ ...m }));
  const missingInline = input.inlineEvents
    .map((ev, position) => ({ ev, position }))
    .filter(({ position, ev }) => !envById.has(ev.id) && semByIndex.has(position));
  for (const { position, ev } of missingInline) {
    const member: OrderedMember = { inlineIndex: position, id: ev.id, kind: 'inline', existingSeq: null };
    // 找第一个 inlineIndex 更大的骨架成员（下一个既有内联锚点）；存根不充当内联锚点
    let insertAt = ordered.length;
    for (let i = 0; i < ordered.length; i += 1) {
      const m = ordered[i];
      if (m.kind === 'inline' && m.inlineIndex > position) { insertAt = i; break; }
    }
    ordered.splice(insertAt, 0, member);
  }

  // 分配 target rank，并要求既有成员 rank === 既有 ledger_seq（否则补建会迫使身份改号 → 阻断）
  const targetSeqById = new Map<string, number>();
  ordered.forEach((m, rank) => {
    targetSeqById.set(m.id, rank);
    if (m.existingSeq !== null && m.existingSeq !== rank) {
      addBlocking('sequence', m.inlineIndex, m.id, 'sequence_break',
        `补建定位后 ${m.id} 的目标 rank=${String(rank)} 与其既有 ledger_seq=${String(m.existingSeq)} 不一致（禁止重排既有身份）`);
    }
  });

  // ⑥ 逐条产出 promoted / backfilled / carried_stub
  const makeTripleFromExisting = (env: MinimalEventEnvelope): EventTriple => {
    const link = linkByEvent.get(env.event_id) ?? null;
    const body = bodyByEvent.get(env.event_id) ?? null;
    const triple = { envelope: env, link, body } as EventTriple;
    validateTripleConsistency(triple);
    // 过严格 Schema（深拷贝验证，不改既有身份）
    const envelope = MinimalEventEnvelopeSchema.parse(env);
    const parsedLink = link ? EventLinkBodySchema.parse(link) : null;
    const parsedBody = body ? EventBodySchema.parse(body) : null;
    return { envelope, link: parsedLink, body: parsedBody } as EventTriple;
  };

  const itemById = new Map<string, PromotionItem>();
  for (const m of ordered) {
    const targetSeq = targetSeqById.get(m.id)!;
    if (m.kind === 'stub') {
      const env = envById.get(m.id)!;
      let triple: EventTriple;
      try {
        triple = makeTripleFromExisting(env);
      } catch (err) {
        addBlocking('layer', -1, m.id, 'shadow_layer_shape',
          `携带存根三层闭合校验失败: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      const identity: PromotionIdentity = {
        event_id: triple.envelope.event_id,
        audit_token: triple.envelope.audit_token,
        body_id: triple.body ? triple.body.body_id : null,
        ledger_seq: triple.envelope.ledger_seq,
      };
      itemById.set(m.id, {
        disposition: 'carried_stub', legacy_index: -1, legacy_event_id: m.id,
        target_seq: targetSeq, triple, identity, identity_unchanged: true,
      });
      continue;
    }

    const sem = semByIndex.get(m.inlineIndex);
    if (!sem) continue; // 语义层已 quarantine 记账，跳过
    const existingEnv = envById.get(m.id);
    if (existingEnv) {
      // promoted：复用既有身份，promoteShadow 内部重组 expected 并做全字段 canonical 深比较
      const existingTriple = {
        envelope: existingEnv,
        link: linkByEvent.get(m.id) ?? null,
        body: bodyByEvent.get(m.id) ?? null,
      } as EventTriple;
      let triple: EventTriple;
      try {
        triple = materializeEventIdentity(
          sem,
          { kind: 'promote_shadow', existing: existingTriple },
          { ledgerSeq: targetSeq },
        ) as EventTriple;
      } catch (err) {
        const code = err instanceof StorageError && err.code === 'ERR_EVENT_CORRUPT' ? 'shadow_conflict' : 'unsafe_envelope';
        addBlocking('promote', m.inlineIndex, m.id, code,
          `既有影子晋升校验失败（同 id 异内容/结构不一致）: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      // 身份零改动的显式证据：promote 结果必须与既有三层 canonical 相等
      const identity: PromotionIdentity = {
        event_id: existingEnv.event_id,
        audit_token: existingEnv.audit_token,
        body_id: existingTriple.body ? existingTriple.body.body_id : null,
        ledger_seq: existingEnv.ledger_seq,
      };
      const unchanged =
        triple.envelope.event_id === identity.event_id &&
        triple.envelope.audit_token === identity.audit_token &&
        (triple.body ? triple.body.body_id : null) === identity.body_id &&
        triple.envelope.ledger_seq === identity.ledger_seq &&
        deepEqual(triple, existingTriple);
      if (!unchanged) {
        addBlocking('promote', m.inlineIndex, m.id, 'shadow_conflict',
          'promote_shadow 结果与既有三层非 canonical 相等（身份或非身份字段发生改动）');
        continue;
      }
      itemById.set(m.id, {
        disposition: 'promoted', legacy_index: m.inlineIndex, legacy_event_id: m.id,
        target_seq: targetSeq, triple, identity, identity_unchanged: true,
      });
    } else {
      // backfilled：缺失项，身份由已持久化 activation_id + legacy_event_id 经 RFC v5 确定性派生
      let triple: EventTriple;
      try {
        triple = materializeEventIdentity(
          sem,
          { kind: 'backfill', activation_id: activationId, legacy_event_id: m.id },
          { ledgerSeq: targetSeq },
        ) as EventTriple;
      } catch (err) {
        addBlocking('identity', m.inlineIndex, m.id, 'unsafe_envelope',
          `缺失项 backfill 身份物化失败: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (triple.envelope.ledger_seq !== targetSeq) {
        addBlocking('sequence', m.inlineIndex, m.id, 'sequence_break', 'backfill 目标序号与全局定位不一致');
        continue;
      }
      const identity: PromotionIdentity = {
        event_id: triple.envelope.event_id,
        audit_token: triple.envelope.audit_token,
        body_id: triple.body ? triple.body.body_id : null,
        ledger_seq: triple.envelope.ledger_seq,
      };
      itemById.set(m.id, {
        disposition: 'backfilled', legacy_index: m.inlineIndex, legacy_event_id: m.id,
        target_seq: targetSeq, triple, identity,
        // 缺失项本无既有身份，身份是此刻经 RFC v5 新派生，故「既有身份零改动」为 false
        identity_unchanged: false,
      });
    }
  }

  if (blocking.length > 0) {
    return { ok: false, activation_id: activationId, blocking };
  }

  // ⑦ 按 target_seq 汇总最终清单与目标三层
  const planItems: PromotionItem[] = ordered
    .map((m) => itemById.get(m.id))
    .filter((x): x is PromotionItem => x !== undefined);
  // 完整性：每个有序成员都必须有产出（语义 quarantine 已在前面阻断，正常不会缺）
  if (planItems.length !== ordered.length) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'B 类晋升计划产出数量与全局序成员数不一致（内部不变量）');
  }
  const intended = planItems.map((it) => it.triple);
  const promoted = planItems.filter((i) => i.disposition === 'promoted');
  const backfilled = planItems.filter((i) => i.disposition === 'backfilled');
  const carriedStubs = planItems.filter((i) => i.disposition === 'carried_stub');

  // 内联派生（promoted+backfilled）的三计数物化闸门：期望来自语义层，实际来自真实 triples
  const inlineDerived = [...promoted, ...backfilled].sort((a, b) => a.legacy_index - b.legacy_index);
  const gate = materializationGateReport(
    batch,
    inlineDerived.map((i) => i.triple),
  );
  if (!gate.ok) {
    return {
      ok: false, activation_id: activationId,
      blocking: [{
        stage: 'identity', legacy_index: -1, legacy_event_id: null,
        reason_code: 'unsafe_envelope', blocking: true, user_accept_allowed: false,
        diagnostics: clip(`内联派生三层物化闸门失败: ${gate.mismatches.join(',')}`),
      }],
    };
  }

  const counts: ShadowPromotionCounts = {
    inline_count: input.inlineEvents.length,
    existing_envelope_count: existing.envelopes.length,
    stub_count: stubById.size,
    promoted_count: promoted.length,
    backfilled_count: backfilled.length,
    carried_stub_count: carriedStubs.length,
    // 到达此处时语义层无 quarantine，期望=可投影语义数，实际=内联派生真实 triples
    expected_envelopes: gate.expected.envelopes,
    expected_links: gate.expected.links,
    expected_content_bodies: gate.expected.content_bodies,
    inline_actual_envelopes: gate.actual.actual_envelopes,
    inline_actual_links: gate.actual.actual_links,
    inline_actual_content_bodies: gate.actual.actual_content_bodies,
  };

  return {
    ok: true, activation_id: activationId,
    intended, items: planItems, promoted, backfilled, carriedStubs, counts, gate,
  };
}
