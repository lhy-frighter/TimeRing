/**
 * D3a-3-4（3-4-0）：唯一激活提交器的 kernel 纯函数与严格 Schema（设计 v0.2.2 §2/§5.4/§7/§8）。
 *
 * 本模块**只做纯计算、不落盘、不迁移、不激活**：
 *  - 两类 staging 归一为 ActivationPayload（route 严格联合、source_snapshot 恰好六源）；
 *  - ActivationReceipt / 封套 digest（无自引用）/ receipt_ref 冻结编码 / MigrationProvenanceBody；
 *  - 最终三层闭合校验与 B 类「身份零改动」对账；
 *  - 重启后三证校验 verifyActivationTriple（纯运行时派生，不回写 Receipt）；
 *  - 世代/序号接续纯函数（g+1 / n，首条业务事务 g+2 / n）。
 *
 * 红线：hardDelete 全程 BLOCKED；本模块不开放任何通用 CRUD、不读时钟参与身份（activated_at
 * 由协调器显式传入）；SHA-256 在本片一律是「迁移期完整性检查」，不是防篡改/真实性证明。
 */
import { z } from 'zod';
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
  LEGACY_MIGRATION_ID_NAMESPACE,
  buildActivationBoundary,
  type ActivationLedgerHead,
  type ActivationBoundary,
} from './event-activation';
import { uuidV5 } from './name-uuid';
import { checksumOf, deepEqual, sha256Bytes } from '../storage/receipt';
import { StorageError } from '../storage/errors';
import {
  ArchiveKeysV2DocSchema,
  ArchiveSettlementCurrentPointerSchema,
  ArchiveSettlementManifestSchema,
  verifyArchiveSettlementChain,
} from './archive-settlement';

/* ------------------------------------------------------------------ */
/* 固定字面量（v0.2.2 §5.1/§6/§7：动态路径不得进入任何激活事务）          */
/* ------------------------------------------------------------------ */

export const ACTIVATION_ROUTES = ['a_first_cutover', 'b_shadow_promotion'] as const;
export const ActivationRouteEnum = z.enum(ACTIVATION_ROUTES);
export type ActivationRoute = z.infer<typeof ActivationRouteEnum>;

/** 激活后三层信封层（event-envelopes.json 包装层）显式 ledger_format_version；不是 {version:2} 文件包装版本 */
export const TRIPLE_LEDGER_FORMAT_VERSION = 2 as const;

/** 激活专用事务目录（与通用 txn/ 隔离，通用 FileTransaction.recover 看不到它） */
export const ACTIVATION_TXN_DIR = 'txn-activation';

/** 跨重启的持久激活阶段凭证（dataDir 根；3-0 严格信封解析） */
export const ACTIVATION_JOURNAL_FILE = 'activation-journal.json';
/** 激活 Receipt 封套固定根文件 */
export const ACTIVATION_RECEIPT_FILE = 'gp-activation-receipt.json';
/** 内联账本加密归档固定根文件 */
export const LEGACY_EVENT_ARCHIVE_FILE = 'legacy-event-archive.enc';
/** 迁移溯源密文固定根文件 */
export const MIGRATION_PROVENANCE_FILE = 'migration-provenance.enc';
/** 双 DEK 密钥登记固定根文件 */
export const ARCHIVE_KEYS_FILE = 'archive-keys.json';
/** 在线内联账本（激活事务唯一删除目标） */
export const INLINE_LEDGER_FILE = 'event-ledger.json';

export const ENVELOPES_FILE = 'event-envelopes.json';
export const LINKS_FILE = 'event-links.json';
export const BODIES_FILE = 'event-bodies.json';
export const STUBS_FILE = 'event-alignment-stubs.json';
export const META_FILE = 'storage-meta.json';

/**
 * 激活事务**精确写入目标集**（10 个，缺一/多一零写前拒绝；A 路由无存根数据时写空包装仍在集）。
 */
export const ACTIVATION_WRITE_TARGETS = [
  ENVELOPES_FILE,
  LINKS_FILE,
  BODIES_FILE,
  STUBS_FILE,
  META_FILE,
  ACTIVATION_JOURNAL_FILE,
  ACTIVATION_RECEIPT_FILE,
  LEGACY_EVENT_ARCHIVE_FILE,
  MIGRATION_PROVENANCE_FILE,
  ARCHIVE_KEYS_FILE,
] as const;

/** 激活事务**精确删除目标集**（仅在线内联账本迁出） */
export const ACTIVATION_DELETE_TARGETS = [INLINE_LEDGER_FILE] as const;

/** 两把相互独立 DEK 的 purpose（AAD 绑定 activation_id + purpose） */
export const ARCHIVE_PURPOSES = ['gp-legacy-inline-archive', 'gp-migration-provenance'] as const;
export const ArchivePurposeEnum = z.enum(ARCHIVE_PURPOSES);
export type ArchivePurpose = z.infer<typeof ArchivePurposeEnum>;

export const ACTIVATION_RECEIPT_SCHEMA = 'gp-activation-receipt-v1' as const;
export const ACTIVATION_RECEIPT_ENVELOPE_SCHEMA = 'gp-activation-receipt-envelope-v1' as const;
export const MIGRATION_PROVENANCE_BODY_SCHEMA = 'gp-migration-provenance-body-v1' as const;
/** 激活转换规则版本（Receipt/Provenance 记录，规则变更须升版本） */
export const ACTIVATION_TRANSFORM_VERSION = 'gp-activation-transform-v1' as const;
/** 密文采用的分组算法（与 key-protector gcmEncrypt 一致） */
export const ACTIVATION_CIPHER_ALG = 'AES-256-GCM' as const;

/* ------------------------------------------------------------------ */
/* 基础字符串形状                                                        */
/* ------------------------------------------------------------------ */

const Uuid = z.string().uuid();
const IsoDatetime = z.string().datetime();
function NonEmptyString() {
  return z.string().min(1);
}
/** 原始文件字节 SHA-256：64 位小写 hex（与 offline-shadow-reader HEX64_RE 一致，不带前缀） */
const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
/** canonical 内容校验和：sha256: + 64 位小写 hex（receipt.ts checksumOf 口径） */
const ShaRef = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const NonNegInt = z.number().int().nonnegative();

/* ------------------------------------------------------------------ */
/* source_snapshot（按 route 判别严格联合，恰好六个精确文件键）           */
/* ------------------------------------------------------------------ */

/** A 类（D2 首次 cutover）六源：对齐 finalize-cutover SIX_FILES（有 raw-materials，无 stubs） */
export const A_ROUTE_SOURCE_FILES = [
  'raw-materials.json',
  INLINE_LEDGER_FILE,
  META_FILE,
  ENVELOPES_FILE,
  LINKS_FILE,
  BODIES_FILE,
] as const;

/** B 类（validated shadow 晋升）六源：对齐 offline-shadow-reader SOURCE_FILES（有 stubs，无 raw-materials） */
export const B_ROUTE_SOURCE_FILES = [
  INLINE_LEDGER_FILE,
  ENVELOPES_FILE,
  LINKS_FILE,
  BODIES_FILE,
  STUBS_FILE,
  META_FILE,
] as const;

/** 双 DEK 密钥登记文档版本（archive-keys.json） */
export const ARCHIVE_KEYS_VERSION = 1 as const;

const hashRecord = (files: readonly string[], nullableFiles: readonly string[] = []) =>
  z
    .object(
      files.reduce<Record<string, z.ZodTypeAny>>((acc, name) => {
        // B 路由允许 stubs 缺失（hash=null）：空包装只能作为激活事务目标产物生成，
        // 绝不在 prepared journal/事务之前预写权威源（hardening P0-1）。
        acc[name] = nullableFiles.includes(name) ? Hex64.nullable() : Hex64;
        return acc;
      }, {}),
    )
    .strict();

const SnapshotCommon = {
  generation: NonNegInt,
  next_event_seq: NonNegInt,
};

const SourceSnapshotASchema = z
  .object({ route: z.literal('a_first_cutover'), ...SnapshotCommon, hashes: hashRecord(A_ROUTE_SOURCE_FILES) })
  .strict();
const SourceSnapshotBSchema = z
  .object({
    route: z.literal('b_shadow_promotion'),
    ...SnapshotCommon,
    hashes: hashRecord(B_ROUTE_SOURCE_FILES, [STUBS_FILE]),
  })
  .strict();

/** source_snapshot 严格判别联合：route 决定恰好六个文件键，缺一/多一/驼峰透传全部 fail-closed */
export const SourceSnapshotSchema = z.discriminatedUnion('route', [
  SourceSnapshotASchema,
  SourceSnapshotBSchema,
]);
export type SourceSnapshot = z.infer<typeof SourceSnapshotSchema>;

/** route → 合法六源文件键（封闭集合，供适配器/事务白名单核对） */
export function sourceFilesForRoute(route: ActivationRoute): readonly string[] {
  return route === 'a_first_cutover' ? A_ROUTE_SOURCE_FILES : B_ROUTE_SOURCE_FILES;
}

/**
 * 激活事务 journal 绑定的 source_snapshot 摘要：sha256(canonical(source_snapshot))。
 * 用带 sha256: 前缀的规范串；同快照任意进程必得同一值。
 */
export function sourceSnapshotDigest(snapshot: SourceSnapshot): string {
  return checksumOf(SourceSnapshotSchema.parse(snapshot));
}

/** 激活事务确定性 txid：`activation-<activation_id>`（崩溃重跑幂等，不读时钟不随机） */
export function activationTxid(activationId: string): string {
  const parsed = Uuid.safeParse(activationId);
  if (!parsed.success) {
    throw new StorageError('ERR_INVALID_STATE', 'activation_id 必须是合法 UUID');
  }
  return `activation-${activationId}`;
}

/* ------------------------------------------------------------------ */
/* 账本头与世代接续（v0.2.2 §5.4）                                       */
/* ------------------------------------------------------------------ */

export const ActivationLedgerHeadSchema = z
  .object({ generation: NonNegInt, next_event_seq: NonNegInt })
  .strict();

/**
 * 激活提交后 storage-meta 的账本头：generation=g+1、nextEventSeq=n（不变）。
 * 激活本身不追加任何业务事件/信封；首条激活后业务事务从 generation=g+2、ledger_seq=n 接续。
 */
export interface PostActivationHead {
  /** 激活提交后的 meta.generation（= 双维边界 generation_exclusive） */
  generation: number;
  /** 激活提交后的 meta.nextEventSeq（= 边界 event_exclusive，不变） */
  next_event_seq: number;
  /** 首条激活后业务事务将推进到的 generation（g+2） */
  first_business_generation: number;
  boundary: ActivationBoundary;
}

export function buildPostActivationHead(head: ActivationLedgerHead): PostActivationHead {
  const parsed = ActivationLedgerHeadSchema.safeParse(head);
  if (!parsed.success) {
    throw new StorageError('ERR_INVALID_STATE', '激活账本头非法：需要 {generation,next_event_seq} 非负整数');
  }
  const boundary = buildActivationBoundary(parsed.data);
  const firstBusinessGeneration = boundary.activation_generation_exclusive + 1;
  if (firstBusinessGeneration > Number.MAX_SAFE_INTEGER) {
    throw new StorageError('ERR_INVALID_STATE', '激活后首业务世代超出安全整数上限');
  }
  return {
    generation: boundary.activation_generation_exclusive,
    next_event_seq: boundary.activation_event_seq_exclusive,
    first_business_generation: firstBusinessGeneration,
    boundary,
  };
}

/* ------------------------------------------------------------------ */
/* 最终三层桶 + 闭合校验                                                 */
/* ------------------------------------------------------------------ */

export interface FinalTripleLayers {
  /** 按 ledger_seq 物理序的正式信封（文件端 data 数组） */
  envelopes: MinimalEventEnvelope[];
  /** 外层键 = link.event_id */
  links: Record<string, EventLinkBody>;
  /** 外层键 = body.body_id */
  bodies: Record<string, EventBody>;
  /** v4 导入对齐存根，外层键 = stub.event_id（A 路由为空对象） */
  stubs: Record<string, ImportAlignmentStub>;
}

export const FinalTripleActualCounts = z
  .object({
    actual_envelopes: NonNegInt,
    actual_links: NonNegInt,
    actual_content_bodies: NonNegInt,
    actual_stubs: NonNegInt,
  })
  .strict();
export type FinalTripleActualCounts = z.infer<typeof FinalTripleActualCounts>;

function fail(message: string): StorageError {
  return new StorageError('ERR_EVENT_CORRUPT', message);
}

/**
 * 由完整 intended 三层列表（A=buildFirstCutoverShadow.triples；B=planShadowPromotion.intended）
 * 加携带存根（B 的 carried_stub，A 为空）组装最终桶，并做**离线层闭合校验**：
 *  - 信封过严格 Schema、event_id 唯一、ledger_seq 从 0 连续且与数组物理序一致；
 *  - link/body 外层键与内部 id 一致、引用信封、一事件至多一 body、与信封 has_* 一致；
 *  - stub 外层键一致、引用信封、seq 与信封一致；
 *  - 不允许孤儿 link/body/stub。
 * 任何不闭合直接 ERR_EVENT_CORRUPT（激活准备期 fail-closed，绝不带坏激活）。
 */
export function assembleFinalLayers(
  route: ActivationRoute,
  triples: ReadonlyArray<EventTriple>,
  stubs: Record<string, ImportAlignmentStub> = {},
): { layers: FinalTripleLayers; counts: FinalTripleActualCounts } {
  if (!ACTIVATION_ROUTES.includes(route)) throw fail('assembleFinalLayers: 非法激活路由');
  if (!Array.isArray(triples)) throw fail('assembleFinalLayers: triples 必须是数组');
  if (!stubs || typeof stubs !== 'object' || Array.isArray(stubs)) {
    throw fail('assembleFinalLayers: stubs 必须是对象');
  }

  const envelopes: MinimalEventEnvelope[] = [];
  const links: Record<string, EventLinkBody> = {};
  const bodies: Record<string, EventBody> = {};
  const stubsRec: Record<string, ImportAlignmentStub> = {};
  const envIds = new Set<string>();
  const bodyEventToId = new Map<string, string>();

  triples.forEach((triple, position) => {
    if (!triple || typeof triple !== 'object') throw fail(`三层记录[${position}] 不是对象`);
    const envParse = MinimalEventEnvelopeSchema.safeParse(triple.envelope);
    if (!envParse.success) {
      throw fail(`信封[${position}] 不符合 MinimalEventEnvelopeSchema: ${envParse.error.issues[0]?.message ?? ''}`);
    }
    const env = envParse.data;
    if (env.ledger_seq !== position) {
      throw fail(`信封 ${env.event_id} ledger_seq=${env.ledger_seq} 与物理序 ${position} 不一致（禁止重排）`);
    }
    if (envIds.has(env.event_id)) throw fail(`信封 event_id 重复: ${env.event_id}`);
    envIds.add(env.event_id);
    envelopes.push(env);

    if (triple.link === null || triple.link === undefined) {
      if (env.has_link_body) throw fail(`信封 ${env.event_id} 声明 has_link_body 但缺关联体`);
    } else {
      const linkParse = EventLinkBodySchema.safeParse(triple.link);
      if (!linkParse.success) {
        throw fail(`关联体 ${env.event_id} 不符合 Schema: ${linkParse.error.issues[0]?.message ?? ''}`);
      }
      const link = linkParse.data;
      if (link.event_id !== env.event_id) throw fail(`关联体 event_id=${link.event_id} 与信封不一致`);
      if (!env.has_link_body) throw fail(`信封 ${env.event_id} 未声明 has_link_body 却携带关联体`);
      if (links[env.event_id]) throw fail(`同一事件关联体重复: ${env.event_id}`);
      links[env.event_id] = link;
    }

    if (triple.body === null || triple.body === undefined) {
      if (env.has_content_body) throw fail(`信封 ${env.event_id} 声明 has_content_body 但缺内容体`);
    } else {
      const bodyParse = EventBodySchema.safeParse(triple.body);
      if (!bodyParse.success) {
        throw fail(`内容体 ${env.event_id} 不符合 Schema: ${bodyParse.error.issues[0]?.message ?? ''}`);
      }
      const body = bodyParse.data;
      if (body.event_id !== env.event_id) throw fail(`内容体 event_id=${body.event_id} 与信封不一致`);
      if (!env.has_content_body) throw fail(`信封 ${env.event_id} 未声明 has_content_body 却携带内容体`);
      if (bodies[body.body_id]) throw fail(`内容体 body_id 重复: ${body.body_id}`);
      if (bodyEventToId.has(env.event_id)) throw fail(`同一事件存在多个内容体: ${env.event_id}`);
      bodyEventToId.set(env.event_id, body.body_id);
      bodies[body.body_id] = body;
    }
  });

  for (const [outerKey, rawStub] of Object.entries(stubs)) {
    const stubParse = ImportAlignmentStubSchema.safeParse(rawStub);
    if (!stubParse.success) {
      throw fail(`存根 ${outerKey} 不符合 Schema: ${stubParse.error.issues[0]?.message ?? ''}`);
    }
    const stub = stubParse.data;
    if (outerKey !== stub.event_id) throw fail(`存根外层键 ${outerKey} 与内部 event_id 不一致`);
    if (!envIds.has(stub.event_id)) throw fail(`存根 ${stub.event_id} 无对应信封（孤儿存根）`);
    const env = envelopes.find((e) => e.event_id === stub.event_id)!;
    if (env.ledger_seq !== stub.ledger_seq) {
      throw fail(`存根 ${stub.event_id} ledger_seq 与信封不一致`);
    }
    stubsRec[stub.event_id] = stub;
  }
  if (route === 'a_first_cutover' && Object.keys(stubsRec).length !== 0) {
    throw fail('A 类首次 cutover 不得携带导入对齐存根');
  }

  const counts: FinalTripleActualCounts = {
    actual_envelopes: envelopes.length,
    actual_links: Object.keys(links).length,
    actual_content_bodies: Object.keys(bodies).length,
    actual_stubs: Object.keys(stubsRec).length,
  };
  return { layers: { envelopes, links, bodies, stubs: stubsRec }, counts };
}

/* ------------------------------------------------------------------ */
/* B 类身份零改动对账（v0.2.2 §2：promoted/carried 逐字节不变，仅 backfill 新增） */
/* ------------------------------------------------------------------ */

export const B_DISPOSITIONS = ['promoted', 'backfilled', 'carried_stub'] as const;
export const BDispositionEnum = z.enum(B_DISPOSITIONS);
export type BDisposition = z.infer<typeof BDispositionEnum>;

export interface LiveShadowSnapshot {
  envelopes: MinimalEventEnvelope[];
  links: Record<string, EventLinkBody>;
  bodies: Record<string, EventBody>;
  stubs: Record<string, ImportAlignmentStub>;
}

/**
 * B 类对账：最终 intended 中每条事件的处置必须满足：
 *  - promoted / carried_stub：与 live 影子**逐字节 canonical 相等**（身份与非身份字段都不改）；
 *  - backfilled：event_id 不得已存在于 live（确为新增补建）；
 *  - 每个 live 信封都必须在最终集合中出现（不得丢失既有影子）。
 * 不满足一律 ERR_EVENT_CORRUPT，禁止把「合并」做成静默改写既有身份。
 */
export function assertBIdentityUnchanged(
  live: LiveShadowSnapshot,
  finalLayers: FinalTripleLayers,
  dispositions: Record<string, BDisposition>,
): void {
  const finalById = new Map(finalLayers.envelopes.map((e) => [e.event_id, e]));
  const tripleById = new Map<string, EventTriple>();
  for (const env of finalLayers.envelopes) {
    tripleById.set(env.event_id, {
      envelope: env,
      link: finalLayers.links[env.event_id] ?? null,
      body: Object.values(finalLayers.bodies).find((b) => b.event_id === env.event_id) ?? null,
    });
  }

  for (const env of finalLayers.envelopes) {
    const disposition = dispositions[env.event_id];
    if (!disposition) throw fail(`B 类最终事件 ${env.event_id} 缺少处置标记`);
    BDispositionEnum.parse(disposition);
    const liveEnv = live.envelopes.find((e) => e.event_id === env.event_id);
    if (disposition === 'backfilled') {
      if (liveEnv) throw fail(`backfilled 事件 ${env.event_id} 已存在于 live 影子（补建必须是新增）`);
      continue;
    }
    // promoted / carried_stub：必须来自 live 且逐字节相等
    if (!liveEnv) throw fail(`${disposition} 事件 ${env.event_id} 在 live 影子中不存在`);
    const liveTriple: EventTriple = {
      envelope: liveEnv,
      link: live.links[env.event_id] ?? null,
      body: Object.values(live.bodies).find((b) => b.event_id === env.event_id) ?? null,
    };
    const finalTriple = tripleById.get(env.event_id)!;
    if (!deepEqual(liveTriple, finalTriple)) {
      throw fail(`${disposition} 事件 ${env.event_id} 最终三层与 live 影子非 canonical 相等（身份/语义被改动）`);
    }
    if (disposition === 'carried_stub' && !live.stubs[env.event_id]) {
      throw fail(`carried_stub 事件 ${env.event_id} 在 live 存根桶中不存在`);
    }
  }

  // 既有 live 信封一个都不能丢
  for (const liveEnv of live.envelopes) {
    if (!finalById.has(liveEnv.event_id)) {
      throw fail(`live 影子信封 ${liveEnv.event_id} 在最终集合中丢失`);
    }
  }
}

/* ------------------------------------------------------------------ */
/* ActivationReceipt 与封套（v0.2.2 §7.1：无自引用 digest，终态不可变）   */
/* ------------------------------------------------------------------ */

export const ReceiptCountsSchema = z
  .object({
    expected_envelopes: NonNegInt,
    expected_links: NonNegInt,
    expected_content_bodies: NonNegInt,
    actual_envelopes: NonNegInt,
    actual_links: NonNegInt,
    actual_content_bodies: NonNegInt,
    quarantined: NonNegInt,
    blocking: NonNegInt,
  })
  .strict();
export type ReceiptCounts = z.infer<typeof ReceiptCountsSchema>;

const CipherRefSchema = z
  .object({
    /** 密文文件字节 SHA-256（64 位 hex，仅密文级引用，无正文指纹） */
    ciphertext_sha256: Hex64,
    alg: z.literal(ACTIVATION_CIPHER_ALG),
    key_id: NonEmptyString(),
  })
  .strict();

const ReceiptArchiveSchema = z
  .object({
    legacy_inline: CipherRefSchema,
    provenance: CipherRefSchema,
  })
  .strict();

export const ActivationReceiptSchema = z
  .object({
    schema: z.literal(ACTIVATION_RECEIPT_SCHEMA),
    receipt_id: Uuid,
    activation_id: Uuid,
    activated_at: IsoDatetime,
    transform_version: z.literal(ACTIVATION_TRANSFORM_VERSION),
    route: ActivationRouteEnum,
    ledger_mode_result: z.literal('triple_authoritative'),
    boundary: z
      .object({
        activation_generation_exclusive: NonNegInt,
        activation_event_seq_exclusive: NonNegInt,
      })
      .strict(),
    counts: ReceiptCountsSchema,
    archive: ReceiptArchiveSchema,
  })
  .strict();
export type ActivationReceipt = z.infer<typeof ActivationReceiptSchema>;

export const ActivationReceiptEnvelopeSchema = z
  .object({
    schema: z.literal(ACTIVATION_RECEIPT_ENVELOPE_SCHEMA),
    receipt: ActivationReceiptSchema,
    /** = sha256(canonical(receipt))；receipt 本身不含 digest，无自引用 */
    digest: ShaRef,
  })
  .strict();
export type ActivationReceiptEnvelope = z.infer<typeof ActivationReceiptEnvelopeSchema>;

/** 稳定 receipt_id：uuidV5(NAMESPACE, 'activation-receipt:'+activation_id)，崩溃重跑确定 */
export function deriveReceiptId(activationId: string): string {
  const parsed = Uuid.safeParse(activationId);
  if (!parsed.success) {
    throw new StorageError('ERR_INVALID_STATE', 'deriveReceiptId: activation_id 必须是合法 UUID');
  }
  return uuidV5(LEGACY_MIGRATION_ID_NAMESPACE, `activation-receipt:${activationId}`);
}

export interface BuildReceiptInput {
  activation_id: string;
  activated_at: string;
  route: ActivationRoute;
  boundary: ActivationBoundary;
  counts: ReceiptCounts;
  archive: z.infer<typeof ReceiptArchiveSchema>;
}

/** 构造终态 Receipt（固定 committed 语义、无状态字段、一次写入永不改写） */
export function buildActivationReceipt(input: BuildReceiptInput): ActivationReceipt {
  const receipt = {
    schema: ACTIVATION_RECEIPT_SCHEMA,
    receipt_id: deriveReceiptId(input.activation_id),
    activation_id: input.activation_id,
    activated_at: input.activated_at,
    transform_version: ACTIVATION_TRANSFORM_VERSION,
    route: input.route,
    ledger_mode_result: 'triple_authoritative' as const,
    boundary: {
      activation_generation_exclusive: input.boundary.activation_generation_exclusive,
      activation_event_seq_exclusive: input.boundary.activation_event_seq_exclusive,
    },
    counts: input.counts,
    archive: input.archive,
  };
  return ActivationReceiptSchema.parse(receipt);
}

/**
 * 封套：digest = sha256(canonical(receipt))。canonical 输入是不含 digest 的 receipt，
 * 因此不存在自引用；协调器先算 receipt/digest，再据此生成 meta.receipt_ref。
 */
export function sealActivationReceipt(receipt: ActivationReceipt): ActivationReceiptEnvelope {
  const verified = ActivationReceiptSchema.parse(receipt);
  const digest = checksumOf(verified);
  return ActivationReceiptEnvelopeSchema.parse({
    schema: ACTIVATION_RECEIPT_ENVELOPE_SCHEMA,
    receipt: verified,
    digest,
  });
}

/**
 * 验封：重算 canonical(receipt) 摘要并与封套 digest 比对（迁移期完整性检查，非防篡改）。
 * 同时过严格 Schema；任何字段被改/多出未知字段都失败。
 */
export function verifyReceiptEnvelope(envelope: unknown): { ok: true; envelope: ActivationReceiptEnvelope } | { ok: false; mismatch: string } {
  const parsed = ActivationReceiptEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    return { ok: false, mismatch: 'receipt_envelope_schema' };
  }
  const recomputed = checksumOf(parsed.data.receipt);
  if (recomputed !== parsed.data.digest) return { ok: false, mismatch: 'receipt_digest_mismatch' };
  return { ok: true, envelope: parsed.data };
}

/** receipt_ref 冻结编码：`<固定文件名>#sha256=<64 hex>`（digest 去掉 sha256: 前缀） */
export function encodeReceiptRef(digest: string): string {
  const parsed = ShaRef.safeParse(digest);
  if (!parsed.success) {
    throw new StorageError('ERR_INVALID_STATE', 'encodeReceiptRef: digest 必须是 sha256:+64hex');
  }
  return `${ACTIVATION_RECEIPT_FILE}#sha256=${digest.slice('sha256:'.length)}`;
}

/** 解析 receipt_ref，返回 {file, digest（带前缀）}；格式错误 fail-closed */
export function parseReceiptRef(ref: string): { file: string; digest: string } {
  if (typeof ref !== 'string') throw new StorageError('ERR_EVENT_CORRUPT', 'receipt_ref 不是字符串');
  const prefix = `${ACTIVATION_RECEIPT_FILE}#sha256=`;
  if (!ref.startsWith(prefix)) throw new StorageError('ERR_EVENT_CORRUPT', 'receipt_ref 编码前缀不符');
  const hex = ref.slice(prefix.length);
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new StorageError('ERR_EVENT_CORRUPT', 'receipt_ref digest 不是 64 位 hex');
  return { file: ACTIVATION_RECEIPT_FILE, digest: 'sha256:' + hex };
}

/* ------------------------------------------------------------------ */
/* 归档密文结构/完整性/绑定核对（v0.2.2 §6/§8 hardening P0-3）            */
/* 启动路径**不解密**（无 protector 依赖）：只核 enc 结构、密文字节哈希、  */
/* alg/key_id 对齐与 keys 双 entry 绑定；任何不符 → archives_integrity。  */
/* ------------------------------------------------------------------ */

const B64_FULL_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** 严格 base64 解码（长度/字符/填充全封闭；非法即抛错，绝不静默容错） */
function decodeBase64Strict(input: unknown): Uint8Array {
  if (typeof input !== 'string' || input.length === 0 || input.length % 4 !== 0) {
    throw new Error('base64 长度非法');
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input)) throw new Error('base64 字符非法');
  const eq = input.indexOf('=');
  if (eq !== -1 && !/=+$/.test(input.slice(eq))) throw new Error('base64 填充非法');
  const pad = eq === -1 ? 0 : input.length - eq;
  if (pad > 2) throw new Error('base64 填充非法');
  const vals: number[] = [];
  for (const ch of input) vals.push(ch === '=' ? 0 : B64_ALPHABET.indexOf(ch));
  const out: number[] = [];
  for (let i = 0; i < vals.length; i += 4) {
    const n = (vals[i] << 18) | (vals[i + 1] << 12) | (vals[i + 2] << 6) | vals[i + 3];
    out.push((n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff);
  }
  return Uint8Array.from(out.slice(0, out.length - pad));
}

/** 单个归档密文文件严格结构（与 legacy-event-archive.cjs sealOne 输出一致，.strict()） */
const ArchiveEncFileSchema = z
  .object({
    alg: z.literal(ACTIVATION_CIPHER_ALG),
    key_id: NonEmptyString(),
    iv: z.string().min(1).regex(B64_FULL_RE),
    tag: z.string().min(1).regex(B64_FULL_RE),
    ciphertext: z.string().min(1).regex(B64_FULL_RE),
  })
  .strict();

/** archive-keys.json 单条 key entry（与 sealArchiveBundle 输出一致，.strict()） */
const ArchiveKeyEntrySchema = z
  .object({
    key_id: NonEmptyString(),
    purpose: ArchivePurposeEnum,
    activation_id: Uuid,
    alg: NonEmptyString(),
    wrapped_dek: NonEmptyString(),
    kek_ref: NonEmptyString(),
    created_at: IsoDatetime,
    status: z.literal('active'),
  })
  .strict();

const ArchiveKeysDocSchema = z
  .object({
    version: z.literal(ARCHIVE_KEYS_VERSION),
    entries: z.array(ArchiveKeyEntrySchema).length(2),
  })
  .strict();

export interface ArchiveFileTexts {
  legacy: string;
  provenance: string;
  keys: string;
  /**
   * D3b-3 v2 起必需：current pointer 文本（archive-settlement-current.json）。
   * keys 为 v2 时必须提供，否则按完整性损坏处理（fail-closed）。
   */
  settlementPointer?: string | null;
  /**
   * D3b-3 v2 起必需：不可变 manifest 文本，按 settlement_id 索引
   * （archive-settlements/<settlement_id>.json 全集；链上缺环即失败）。
   */
  settlementManifests?: Record<string, string> | null;
}

/**
 * 核对两份密文与 keys 登记（启动只读路径，不解密）：
 *  - enc 严格五字段、可 base64 解码、解码后密文字节 SHA-256 === Receipt 引用；
 *  - alg/key_id 与 Receipt.archive 对齐；
 *  - keys 恰好两条 active entry，purpose 各一、activation_id 均属本激活、
 *    key_id 与对应密文绑定。
 *  - keys v2（D3b-3 归档重密封后）：keys 走 ArchiveKeysV2DocSchema 严格解析，
 *    并必须凭 current pointer + 不可变 manifest 链通过 verifyArchiveSettlementChain：
 *    链尾 new ciphertext SHA 必须等于磁盘现势 enc 解码字节 SHA，杜绝"保 key_id 换密文"。
 * 任一不符返回 archives_integrity（去重）；全过返回空数组。
 */
export function verifyArchiveIntegrity(receipt: ActivationReceipt, files: ArchiveFileTexts): string[] {
  const code = ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_INTEGRITY;
  const mismatches: string[] = [];
  const fail = () => {
    if (!mismatches.includes(code)) mismatches.push(code);
  };

  // ── keys 版本判定（严格）：version===2 走 v2 链核验，其余走 v1 ─────────────
  let keysRaw: { version?: unknown } | null = null;
  try {
    keysRaw = JSON.parse(files.keys) as { version?: unknown };
  } catch {
    keysRaw = null;
  }
  if (keysRaw && keysRaw.version === 2) {
    verifyV2ArchiveIntegrity(receipt, files, fail);
    return mismatches;
  }

  const checkEnc = (
    raw: string,
    ref: { ciphertext_sha256: string; alg: string; key_id: string },
  ): z.infer<typeof ArchiveEncFileSchema> | null => {
    let parsed: z.SafeParseReturnType<unknown, z.infer<typeof ArchiveEncFileSchema>>;
    try {
      parsed = ArchiveEncFileSchema.safeParse(JSON.parse(raw));
    } catch {
      fail();
      return null;
    }
    if (!parsed.success) {
      fail();
      return null;
    }
    const enc = parsed.data;
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64Strict(enc.ciphertext);
    } catch {
      fail();
      return null;
    }
    if (
      sha256Bytes(bytes) !== ref.ciphertext_sha256 ||
      enc.alg !== ref.alg ||
      enc.key_id !== ref.key_id
    ) {
      fail();
    }
    return enc;
  };

  const legacyEnc = checkEnc(files.legacy, receipt.archive.legacy_inline);
  const provenanceEnc = checkEnc(files.provenance, receipt.archive.provenance);

  let keysDoc: z.infer<typeof ArchiveKeysDocSchema> | null = null;
  try {
    const parsedKeys = ArchiveKeysDocSchema.safeParse(JSON.parse(files.keys));
    if (parsedKeys.success) keysDoc = parsedKeys.data;
    else fail();
  } catch {
    fail();
  }
  if (keysDoc) {
    const byPurpose = new Map(keysDoc.entries.map((e) => [e.purpose, e]));
    if (byPurpose.size !== 2 || keysDoc.entries.length !== 2) fail();
    const expected: Array<{ purpose: ArchivePurpose; enc: z.infer<typeof ArchiveEncFileSchema> | null }> = [
      { purpose: ARCHIVE_PURPOSES[0], enc: legacyEnc },
      { purpose: ARCHIVE_PURPOSES[1], enc: provenanceEnc },
    ];
    for (const { purpose, enc } of expected) {
      const entry = byPurpose.get(purpose);
      if (!entry) {
        fail();
        continue;
      }
      if (entry.activation_id !== receipt.activation_id || !enc || entry.key_id !== enc.key_id) {
        fail();
      }
    }
  }
  return mismatches;
}

/**
 * keys v2 严格核验（hardening-8 P0-1，启动只读路径）：
 *  1. archive-keys.json 必须通过 ArchiveKeysV2DocSchema（.strict + 判别联合 +
 *     key_id 全局唯一 + current 三字段逐字匹配唯一 entry）；根级未知字段、重复 key_id、
 *     current.activation_id 漂移一律失败；
 *  2. 必须提供 current pointer 与全部不可变 manifest，且都通过严格 Schema；
 *  3. 复用 verifyArchiveSettlementChain：沿 pointer→manifest 链逐跳核对，链尾 new
 *     ciphertext SHA 必须等于磁盘现势 enc 的**解码后 GCM 密文字节 SHA**（与
 *     ActivationReceipt 同域），从而捕获"保 key_id 替换 ciphertext"；
 *  4. 两份现势 enc 都必须在场并通过严格五字段 Schema，enc.key_id 与 current 绑定。
 * 本切片 hardDelete 仍 BLOCKED，不接受"key_revoked + 密文缺失"的宽松终态——
 * revoke_whole 的状态向量本就保留 enc 旧 SHA；缺 pointer/manifest/enc 一律 fail-closed。
 */
function verifyV2ArchiveIntegrity(
  receipt: ActivationReceipt,
  files: ArchiveFileTexts,
  fail: () => void,
): void {
  // 1) keys v2 严格解析
  const keysParsed = ArchiveKeysV2DocSchema.safeParse(JSON.parse(files.keys));
  if (!keysParsed.success) {
    fail();
    return;
  }
  const keysDoc = keysParsed.data;

  // 2) pointer / manifests 必须在场且严格合法
  if (typeof files.settlementPointer !== 'string' || files.settlementPointer.length === 0) {
    fail();
    return;
  }
  let pointer: z.infer<typeof ArchiveSettlementCurrentPointerSchema>;
  try {
    const p = ArchiveSettlementCurrentPointerSchema.safeParse(JSON.parse(files.settlementPointer));
    if (!p.success) {
      fail();
      return;
    }
    pointer = p.data;
  } catch {
    fail();
    return;
  }
  const manifestTexts = files.settlementManifests;
  if (!manifestTexts || typeof manifestTexts !== 'object') {
    fail();
    return;
  }
  const manifestsById: Record<string, z.infer<typeof ArchiveSettlementManifestSchema>> = {};
  try {
    for (const [id, text] of Object.entries(manifestTexts)) {
      if (typeof text !== 'string' || text.length === 0) {
        fail();
        return;
      }
      const m = ArchiveSettlementManifestSchema.safeParse(JSON.parse(text));
      if (!m.success) {
        fail();
        return;
      }
      if (m.data.settlement_id !== id) {
        fail(); // 索引键与 manifest 自述身份不符
        return;
      }
      manifestsById[id] = m.data;
    }
  } catch {
    fail();
    return;
  }

  // 3) 现势 enc：严格五字段 + 解码密文字节 SHA + key_id 与 current 绑定
  const keysCurrent = {} as Record<
    ArchivePurpose,
    { key_id: string; status: 'active' | 'key_revoked' }
  >;
  const currentEncCiphertext: Record<string, string> = {};
  const encByPurpose: Array<{ purpose: ArchivePurpose; raw: string }> = [
    { purpose: ARCHIVE_PURPOSES[0], raw: files.legacy },
    { purpose: ARCHIVE_PURPOSES[1], raw: files.provenance },
  ];
  for (const { purpose, raw } of encByPurpose) {
    const cur = keysDoc.current[purpose];
    if (!cur) {
      fail();
      return;
    }
    keysCurrent[purpose] = { key_id: cur.key_id, status: cur.status as 'active' | 'key_revoked' };
    if (typeof raw !== 'string' || raw.length === 0) {
      fail(); // hardDelete BLOCKED：不接受缺 enc 的吊销终态
      return;
    }
    let enc: z.infer<typeof ArchiveEncFileSchema>;
    try {
      const parsed = ArchiveEncFileSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        fail();
        return;
      }
      enc = parsed.data;
    } catch {
      fail();
      return;
    }
    if (enc.key_id !== cur.key_id) {
      fail();
      return;
    }
    try {
      currentEncCiphertext[purpose] = sha256Bytes(decodeBase64Strict(enc.ciphertext));
    } catch {
      fail();
      return;
    }
  }

  // 4) 权威链核验（同 activation、全 committed、逐跳状态向量、链尾密文承诺）
  const result = verifyArchiveSettlementChain({
    receiptArchive: {
      legacy_inline: {
        key_id: receipt.archive.legacy_inline.key_id,
        ciphertext_sha256: receipt.archive.legacy_inline.ciphertext_sha256,
      },
      provenance: {
        key_id: receipt.archive.provenance.key_id,
        ciphertext_sha256: receipt.archive.provenance.ciphertext_sha256,
      },
    },
    pointer,
    manifestsById,
    expectedActivationId: receipt.activation_id,
    keysCurrent,
    currentEncCiphertext,
  });
  if (!result.ok) fail();
}


export const MigrationProvenanceEntrySchema = z
  .object({
    legacy_event_id: NonEmptyString(),
    target_event_id: Uuid,
    legacy_index: NonNegInt,
    /** 整份旧 payload 的 canonical 校验和（sha256: 前缀）；无正文事件为 null */
    source_checksum: z.nullable(ShaRef),
  })
  .strict();
export type MigrationProvenanceEntry = z.infer<typeof MigrationProvenanceEntrySchema>;

export const MigrationProvenanceBodySchema = z
  .object({
    schema: z.literal(MIGRATION_PROVENANCE_BODY_SCHEMA),
    activation_id: Uuid,
    transform_version: z.literal(ACTIVATION_TRANSFORM_VERSION),
    entries: z.array(MigrationProvenanceEntrySchema),
    /** 隔离项摘要（激活点 quarantined 必须为 0，这里只允许空数组，保留字段形状） */
    quarantined: z.array(z.unknown()).max(0),
  })
  .strict();
export type MigrationProvenanceBody = z.infer<typeof MigrationProvenanceBodySchema>;

export function buildMigrationProvenanceBody(input: {
  activation_id: string;
  entries: MigrationProvenanceEntry[];
}): MigrationProvenanceBody {
  return MigrationProvenanceBodySchema.parse({
    schema: MIGRATION_PROVENANCE_BODY_SCHEMA,
    activation_id: input.activation_id,
    transform_version: ACTIVATION_TRANSFORM_VERSION,
    entries: input.entries,
    quarantined: [],
  });
}

/* ------------------------------------------------------------------ */
/* ActivationPayload 归一（v0.2.2 §2）                                  */
/* ------------------------------------------------------------------ */

export interface ActivationPayloadCounts extends ReceiptCounts {
  actual_stubs: number;
}

export interface BuildActivationPayloadInput {
  route: ActivationRoute;
  activation_id: string;
  source_snapshot: SourceSnapshot;
  ledger_head: ActivationLedgerHead;
  /** 完整 intended 三层（A=first-cutover triples；B=shadow-promotion intended），物理序 */
  triples: EventTriple[];
  /** B 类携带存根（carried_stub）；A 不传 */
  stubs?: Record<string, ImportAlignmentStub>;
  /** 三计数：expected 来自语义层/gate，quarantined/blocking 激活点必须为 0 */
  counts: Omit<ReceiptCounts, 'actual_envelopes' | 'actual_links' | 'actual_content_bodies'>;
  /** 逐事件溯源（仅进加密 ProvenanceBody） */
  provenance_entries: MigrationProvenanceEntry[];
  /** B 类：live 影子 + 处置标记（身份零改动对账）；A 类不传 */
  b_live?: LiveShadowSnapshot;
  b_dispositions?: Record<string, BDisposition>;
}

export interface ActivationPayload {
  route: ActivationRoute;
  activation_id: string;
  source_snapshot: SourceSnapshot;
  source_snapshot_digest: string;
  ledger_head: ActivationLedgerHead;
  post_head: PostActivationHead;
  final: FinalTripleLayers;
  counts: ActivationPayloadCounts;
  /** 与 Receipt.counts 同构的八字段计数（不含 actual_stubs，可直接入 Receipt strict schema） */
  receipt_counts: ReceiptCounts;
  provenance: MigrationProvenanceBody;
}

/**
 * 归一两类 staging 为 ActivationPayload（纯函数）。
 * 会做：route/snapshot 严格校验、最终三层闭合、三计数自洽（quarantined/blocking 必须 0）、
 * B 类身份零改动对账、ledger_head 与 snapshot/边界一致。任何不符 fail-closed。
 */
export function buildActivationPayload(input: BuildActivationPayloadInput): ActivationPayload {
  const activationIdParse = Uuid.safeParse(input.activation_id);
  if (!activationIdParse.success) {
    throw new StorageError('ERR_INVALID_STATE', 'buildActivationPayload: activation_id 必须是合法 UUID');
  }
  const route = ActivationRouteEnum.parse(input.route);
  const snapshot = SourceSnapshotSchema.parse(input.source_snapshot);
  if (snapshot.route !== route) {
    throw fail(`source_snapshot.route=${snapshot.route} 与 payload.route=${route} 不一致`);
  }
  const head = ActivationLedgerHeadSchema.parse(input.ledger_head);
  if (snapshot.generation !== head.generation || snapshot.next_event_seq !== head.next_event_seq) {
    throw fail('source_snapshot 世代头与 ledger_head 不一致');
  }
  const postHead = buildPostActivationHead(head);

  const { layers, counts: actual } = assembleFinalLayers(route, input.triples, input.stubs ?? {});

  // B 类身份零改动对账
  if (route === 'b_shadow_promotion') {
    if (!input.b_live || !input.b_dispositions) {
      throw fail('B 类 payload 必须提供 b_live 与 b_dispositions 做身份零改动对账');
    }
    assertBIdentityUnchanged(input.b_live, layers, input.b_dispositions);
  } else if (input.b_live || input.b_dispositions) {
    throw fail('A 类 payload 不得携带 B 类 live/处置标记');
  }

  // 三计数自洽：actual 以真实组装结果为准；激活点不允许任何 quarantine/blocking
  const counts: ActivationPayloadCounts = {
    expected_envelopes: input.counts.expected_envelopes,
    expected_links: input.counts.expected_links,
    expected_content_bodies: input.counts.expected_content_bodies,
    actual_envelopes: actual.actual_envelopes,
    actual_links: actual.actual_links,
    actual_content_bodies: actual.actual_content_bodies,
    actual_stubs: actual.actual_stubs,
    quarantined: input.counts.quarantined,
    blocking: input.counts.blocking,
  };
  const receiptCounts: ReceiptCounts = {
    expected_envelopes: counts.expected_envelopes,
    expected_links: counts.expected_links,
    expected_content_bodies: counts.expected_content_bodies,
    actual_envelopes: counts.actual_envelopes,
    actual_links: counts.actual_links,
    actual_content_bodies: counts.actual_content_bodies,
    quarantined: counts.quarantined,
    blocking: counts.blocking,
  };
  const countParse = ReceiptCountsSchema.safeParse(receiptCounts);
  if (!countParse.success) throw fail(`激活计数非法: ${countParse.error.issues[0]?.message ?? ''}`);
  if (counts.quarantined !== 0 || counts.blocking !== 0) {
    throw fail('激活点存在 quarantined/blocking 事件，必须中止（六类均不可用户放行）');
  }
  if (
    counts.expected_envelopes !== counts.actual_envelopes ||
    counts.expected_links !== counts.actual_links ||
    counts.expected_content_bodies !== counts.actual_content_bodies
  ) {
    throw fail('激活三计数 expected 与 actual 不一致（物化闸门未通过）');
  }
  // 信封数必须等于激活前账本头 next_event_seq（激活不新增事件，seq 0..n-1 连续）
  if (counts.actual_envelopes !== head.next_event_seq) {
    throw fail(
      `最终信封数 ${counts.actual_envelopes} 与激活前账本头 next_event_seq=${head.next_event_seq} 不一致`,
    );
  }

  // 溯源条目的 target_event_id 必须都落在最终信封集合，legacy_index 唯一
  const provenance = buildMigrationProvenanceBody({
    activation_id: input.activation_id,
    entries: input.provenance_entries,
  });
  const finalIds = new Set(layers.envelopes.map((e) => e.event_id));
  const legacyIndexSeen = new Set<number>();
  for (const entry of provenance.entries) {
    if (!finalIds.has(entry.target_event_id)) {
      throw fail(`溯源条目 target_event_id=${entry.target_event_id} 不在最终信封集合`);
    }
    if (legacyIndexSeen.has(entry.legacy_index)) {
      throw fail(`溯源条目 legacy_index=${entry.legacy_index} 重复`);
    }
    legacyIndexSeen.add(entry.legacy_index);
  }

  return {
    route,
    activation_id: input.activation_id,
    source_snapshot: snapshot,
    source_snapshot_digest: sourceSnapshotDigest(snapshot),
    ledger_head: head,
    post_head: postHead,
    final: layers,
    counts,
    receipt_counts: receiptCounts,
    provenance,
  };
}

/* ------------------------------------------------------------------ */
/* 重启三证校验（v0.2.2 §8：纯运行时派生，不回写 Receipt/meta）           */
/* ------------------------------------------------------------------ */

export interface ActivationMetaEvidence {
  ledger_mode: string | null;
  activation_id: string | null;
  activated_at: string | null;
  activation_generation_exclusive: number | null;
  activation_event_seq_exclusive: number | null;
  receipt_ref: string | null;
  ledger_format_version: number | null;
  /** 激活提交后的 meta.generation（应 = 边界 generation_exclusive） */
  generation: number;
  /** 激活提交后的 meta.nextEventSeq（应 = 边界 event_exclusive） */
  nextEventSeq: number;
}

export interface VerifyActivationInput {
  meta: ActivationMetaEvidence;
  /** Receipt 封套（gp-activation-receipt.json 读入）；缺失即失败 */
  receiptEnvelope: unknown;
  /** 三层权威清单头（event-envelopes.json 信封层 ledger_format_version；包装版本不算） */
  triple_header_version: number | null;
  /** 已加载并闭合的最终三层 */
  layers: FinalTripleLayers;
  /** 在线 event-ledger.json 是否仍存在（激活后必须 false） */
  inline_online: boolean;
  /** committed activation journal（可选过渡凭证；不存在传 null） */
  journal: { phase: 'prepared' | 'committed'; activation_id: string } | null;
  /** 两份密文与 keys 是否存在 */
  archives_present: { legacy: boolean; provenance: boolean; keys: boolean };
  /**
   * 三份归档文件的**原文文本**（可选；三文件齐备时由 bootstrap 传入）。
   * 传入即做结构/密文哈希/alg/key_id/keys 绑定核对（不解密），不符 → archives_integrity。
   */
  archive_files?: ArchiveFileTexts | null;
}

export interface VerifyActivationResult {
  ok: boolean;
  /** 封闭不匹配码（程序判断用）；全过为空数组 */
  mismatches: string[];
}

export const ACTIVATION_VERIFY_MISMATCHES = {
  JOURNAL_NOT_COMMITTED: 'journal_not_committed',
  JOURNAL_ID_MISMATCH: 'journal_activation_id_mismatch',
  META_TUPLE_INCOMPLETE: 'meta_activation_tuple_incomplete',
  RECEIPT_MISSING: 'receipt_missing',
  RECEIPT_DIGEST: 'receipt_digest_mismatch',
  RECEIPT_ID_MISMATCH: 'receipt_activation_id_mismatch',
  RECEIPT_REF_MISMATCH: 'receipt_ref_mismatch',
  BOUNDARY_MISMATCH: 'boundary_mismatch',
  META_HEAD_MISMATCH: 'meta_head_mismatch',
  TRIPLE_HEADER_NOT_V2: 'triple_header_not_v2',
  LAYERS_NOT_CLOSED: 'layers_not_closed',
  COUNTS_MISMATCH: 'counts_mismatch',
  INLINE_STILL_ONLINE: 'inline_still_online',
  ARCHIVES_MISSING: 'archives_missing',
  /** 密文/keys 存在但结构、密文哈希、alg/key_id 或绑定关系不符（hardening P0-3） */
  ARCHIVES_INTEGRITY: 'archives_integrity',
} as const;

/**
 * 新会话三证校验：meta 完整激活元组 + Receipt 封套验签 + triple header/三层闭合 +
 * 内联已迁出 + 密文齐备 + 世代/序号接续。committed journal 是**可选**证据：
 * 存在则必须 committed 且 activation_id 三方一致；不存在则凭 meta+Receipt+triple 验证。
 * 纯函数，不删除 journal（删除由 bootstrap 在验证通过后执行），不回写任何凭证。
 */
export function verifyActivationTriple(input: VerifyActivationInput): VerifyActivationResult {
  const mismatches: string[] = [];
  const meta = input.meta;

  // ① 可选 journal
  if (input.journal) {
    if (input.journal.phase !== 'committed') mismatches.push(ACTIVATION_VERIFY_MISMATCHES.JOURNAL_NOT_COMMITTED);
    if (isNonEmpty(meta.activation_id) && input.journal.activation_id !== meta.activation_id) {
      mismatches.push(ACTIVATION_VERIFY_MISMATCHES.JOURNAL_ID_MISMATCH);
    }
  }

  // ② meta 完整激活元组（全有或全无，对齐 3-0 activationTupleComplete）
  const tupleComplete =
    meta.ledger_mode === 'triple_authoritative' &&
    isNonEmpty(meta.activation_id) &&
    isNonEmpty(meta.activated_at) &&
    isNum(meta.activation_generation_exclusive) &&
    isNum(meta.activation_event_seq_exclusive) &&
    isNonEmpty(meta.receipt_ref) &&
    meta.ledger_format_version === 2;
  if (!tupleComplete) mismatches.push(ACTIVATION_VERIFY_MISMATCHES.META_TUPLE_INCOMPLETE);

  // ③ Receipt 封套
  const receiptResult = verifyReceiptEnvelope(input.receiptEnvelope);
  if (!receiptResult.ok) {
    mismatches.push(
      receiptResult.mismatch === 'receipt_digest_mismatch'
        ? ACTIVATION_VERIFY_MISMATCHES.RECEIPT_DIGEST
        : ACTIVATION_VERIFY_MISMATCHES.RECEIPT_MISSING,
    );
  } else {
    const receipt = receiptResult.envelope.receipt;
    if (isNonEmpty(meta.activation_id) && receipt.activation_id !== meta.activation_id) {
      mismatches.push(ACTIVATION_VERIFY_MISMATCHES.RECEIPT_ID_MISMATCH);
    }
    if (isNonEmpty(meta.receipt_ref)) {
      let refDigest: string | null = null;
      try {
        refDigest = parseReceiptRef(meta.receipt_ref).digest;
      } catch {
        refDigest = null;
      }
      if (refDigest !== receiptResult.envelope.digest) {
        mismatches.push(ACTIVATION_VERIFY_MISMATCHES.RECEIPT_REF_MISMATCH);
      }
    }
    // ④ 边界与 meta 接续
    if (
      isNum(meta.activation_generation_exclusive) &&
      isNum(meta.activation_event_seq_exclusive) &&
      (receipt.boundary.activation_generation_exclusive !== meta.activation_generation_exclusive ||
        receipt.boundary.activation_event_seq_exclusive !== meta.activation_event_seq_exclusive)
    ) {
      mismatches.push(ACTIVATION_VERIFY_MISMATCHES.BOUNDARY_MISMATCH);
    }
    // Receipt 记录的是激活时刻的边界与计数；激活后业务只允许单调前进
    // （generation/nextEventSeq 与各层计数不得回退到 Receipt 之下），相等或增长都合法。
    if (
      meta.generation < receipt.boundary.activation_generation_exclusive ||
      meta.nextEventSeq < receipt.boundary.activation_event_seq_exclusive
    ) {
      mismatches.push(ACTIVATION_VERIFY_MISMATCHES.META_HEAD_MISMATCH);
    }
    // ⑤ 三层计数与 Receipt.counts（只增不减；append-only 最小信封由存储层保证）
    const actualEnvelopes = input.layers.envelopes.length;
    const actualLinks = Object.keys(input.layers.links).length;
    const actualBodies = Object.keys(input.layers.bodies).length;
    if (
      actualEnvelopes < receipt.counts.actual_envelopes ||
      actualLinks < receipt.counts.actual_links ||
      actualBodies < receipt.counts.actual_content_bodies
    ) {
      mismatches.push(ACTIVATION_VERIFY_MISMATCHES.COUNTS_MISMATCH);
    }
  }

  // ⑥ triple header（包装版本不得冒充）
  if (input.triple_header_version !== TRIPLE_LEDGER_FORMAT_VERSION) {
    mismatches.push(ACTIVATION_VERIFY_MISMATCHES.TRIPLE_HEADER_NOT_V2);
  }

  // ⑦ 三层闭合（重新组装校验；stubs 一并核）
  try {
    const route: ActivationRoute = receiptResultOk(receiptResult)
      ? receiptResult.envelope.receipt.route
      : 'b_shadow_promotion';
    const triples = input.layers.envelopes.map((env) => ({
      envelope: env,
      link: input.layers.links[env.event_id] ?? null,
      body: Object.values(input.layers.bodies).find((b) => b.event_id === env.event_id) ?? null,
    }));
    const { counts } = assembleFinalLayers(route, triples, input.layers.stubs);
    if (receiptResultOk(receiptResult)) {
      const rc = receiptResult.envelope.receipt.counts;
      if (
        counts.actual_envelopes < rc.actual_envelopes ||
        counts.actual_links < rc.actual_links ||
        counts.actual_content_bodies < rc.actual_content_bodies
      ) {
        if (!mismatches.includes(ACTIVATION_VERIFY_MISMATCHES.COUNTS_MISMATCH)) {
          mismatches.push(ACTIVATION_VERIFY_MISMATCHES.COUNTS_MISMATCH);
        }
      }
    }
  } catch {
    mismatches.push(ACTIVATION_VERIFY_MISMATCHES.LAYERS_NOT_CLOSED);
  }

  // ⑧ 内联必须已迁出
  if (input.inline_online) mismatches.push(ACTIVATION_VERIFY_MISMATCHES.INLINE_STILL_ONLINE);

  // ⑨ 密文与 keys 齐备
  const allArchivesPresent =
    input.archives_present.legacy && input.archives_present.provenance && input.archives_present.keys;
  if (!allArchivesPresent) {
    mismatches.push(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_MISSING);
  } else if (input.archive_files && receiptResultOk(receiptResult)) {
    // 齐备时不只检查存在性：结构、密文字节哈希、alg/key_id 与 keys 绑定全部核对（不解密）
    for (const code of verifyArchiveIntegrity(receiptResult.envelope.receipt, input.archive_files)) {
      if (!mismatches.includes(code)) mismatches.push(code);
    }
  }

  return { ok: mismatches.length === 0, mismatches };
}

function isNonEmpty(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}
function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}
function receiptResultOk(r: { ok: boolean }): r is { ok: true; envelope: ActivationReceiptEnvelope } {
  return r.ok;
}
