/**
 * 穷尽式事件注册表（M3·D3a-0-hardening 运行时闭合版）。
 *
 * 每个现有 EventType 都必须在此登记：family / 信封是否可见精确类型 /
 * 关联体支系 / 内容体种类 / **严格输入 Schema（投影前先解析，P0-3）** /
 * 三层 Schema 引用 / 保留策略 / 敏感度策略。未知 event_type、错误 payload 形状或
 * 未被任何投影认领的键，一律 fail-closed（ERR_EVENT_UNREGISTERED / ERR_EVENT_UNKNOWN_FIELD）。
 *
 * 生产投影路径不可绕过严格 Schema：
 *   LedgerEvent.payload → inputSchema.parse → split 投影 →
 *   EventLinkBodySchema.parse / EventBodySchema.parse → MinimalEventEnvelopeSchema.parse
 * 禁止用类型断言把对象直接标成 EventLinkBody 来绕过（P0-1）。
 *
 * 依据 docs/M3-D3A-EVENT-DUAL-BODY-DESIGN.md v0.2.1 §3 与 D3a-0-hardening 评审。
 */
import { z } from 'zod';
import { EventTypeEnum, type EventType, type LedgerEvent } from './events';
import { ObjectTypeEnum, type Source } from './common';
import {
  ActorClassEnum,
  ENVELOPE_SAFE_EVENT_TYPES,
  ENVELOPE_SCHEMA_VERSION,
  EventFamilyEnum,
  MinimalEventEnvelopeSchema,
  UnsequencedEventDraftSchema,
  isLinklessAuditEnvelope,
  EventLinkBodySchema,
  EventBodySchema,
  SourceClassEnum,
  type EventFamily,
  type MinimalEventEnvelope,
  type ActorClass,
  type SourceClass,
  type EventTriple,
  type EventTripleDraft,
  type EventLinkBody,
  type EventBody,
  type AuditMetadata,
  type BodyKind,
  type EventLinkKind,
} from './event-layers';
import { parseEventPayloadInput } from './event-payload-schemas';
import { checksumOf } from '../storage/receipt';
import { StorageError } from '../storage/errors';

/** 关联体/内容体投影结果（投影函数只做键级拆分，不做内容改写） */
interface SplitResult {
  /** 仅系统事件携带的严格审计元数据（exported/imported）；其余为 null */
  auditMetadata: AuditMetadata | null;
  /** 进入可擦关联体的字段（与该支系 .strict() schema 对应） */
  link: Record<string, unknown>;
  /** 进入可擦内容体的负载；null 表示无内容体（逐事件决定，见各 splitter） */
  body: Record<string, unknown> | null;
  /** 内容体种类（'none'=无内容体；缺省时取 entry.bodyKind） */
  bodyKind?: BodyKind | 'none';
  /** created/updated 跨域复用时，按 object_type 覆盖关联体支系 */
  linkKind?: EventLinkKind;
  /** created/updated 跨域复用时，按 object_type 覆盖事件族 */
  family?: EventFamily;
}

type Splitter = (payload: Record<string, unknown>, ev: LedgerEvent) => SplitResult;

export interface EventRegistryEntry {
  event_type: EventType;
  family: EventFamily;
  /** 精确类型是否可留在永久信封（必须同时在 ENVELOPE_SAFE_EVENT_TYPES 白名单内） */
  envelopeSafeType: boolean;
  /** 关联体支系；'none' 表示无关联体（只可能出现在系统级事件） */
  linkKind: EventLinkKind | 'none';
  /** 默认内容体种类（splitter 可按 payload 覆盖为 none） */
  bodyKind: BodyKind | 'none';
  /** 投影前必须通过的严格输入 Schema（P0-3；created/updated 为按 object_type 动态解析） */
  inputSchema: 'routed' | z.ZodTypeAny;
  /** 三层正式 Schema 引用（登记即声明，validateTripleConsistency 用其重解析） */
  envelopeSchema: typeof MinimalEventEnvelopeSchema;
  linkSchema: typeof EventLinkBodySchema;
  bodySchema: typeof EventBodySchema;
  /** 保留策略（D3b 执行依据；D3a 仅登记） */
  retention: {
    envelope: 'permanent';
    link: 'erasable' | 'none';
    body: 'erasable' | 'none';
  };
  /** 敏感度策略：该类事件内容体/关联体的默认敏感下限（主进程只升不降） */
  sensitivityFloor: 'public' | 'personal' | 'sensitive' | 'restricted';
  /** 是否存在生产 createEvent 点（'imported' 为声明保留、当前无生产者） */
  hasProducer: boolean;
  split: Splitter;
}

/* -------------------- 通用工具：键级白名单拆分（双保险） -------------------- */
/**
 * 输入已先过严格 inputSchema；此处再做键桶认领作为纵深防御：
 * 新增字段若忘了登记投影位置，在这里 fail-closed，而不是静默丢失或流入信封。
 */
type KeyBucket = 'link' | 'body' | 'drop';

function pickByBuckets(
  payload: Record<string, unknown>,
  buckets: Record<string, KeyBucket>,
): { link: Record<string, unknown>; body: Record<string, unknown> } {
  const link: Record<string, unknown> = {};
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    const bucket = buckets[key];
    if (!bucket) {
      throw new StorageError(
        'ERR_EVENT_UNKNOWN_FIELD',
        `事件负载存在未登记投影位置的字段: ${key}（EventRegistry 必须显式认领）`,
      );
    }
    if (bucket === 'drop') continue;
    if (bucket === 'link') link[key] = value;
    else body[key] = value;
  }
  return { link, body };
}

/* ----------------------- 各事件类型键桶（safe 已撤销） ----------------------- */

const GROWTH_LIFECYCLE_BUCKETS: Record<string, KeyBucket> = {
  // updated 通用形态
  before: 'body',
  after: 'body',
  changed_fields: 'link',
  reason: 'body',
  // 关联/状态更新里的顶层标记（在 before/after 内的不重复认领）
  reassign: 'link',
  completion: 'link',
  // created 形态
  object: 'body',
  supersedes: 'link',
  revision_of: 'link',
  // superseded（kernel）
  new_object_id: 'link',
  old_object: 'body',
  // superseded（reflection）
  from_version: 'link',
  series_id: 'link',
  // archived / soft_deleted
  previous_status: 'link',
  // hard_deleted
  object_snapshot: 'body',
  cascade_deleted_artifacts: 'link',
};

function splitGrowthLifecycle(
  payload: Record<string, unknown>,
): { link: Record<string, unknown>; body: Record<string, unknown> } {
  return pickByBuckets(payload, GROWTH_LIFECYCLE_BUCKETS);
}

/**
 * M4 步 4A 知识枝条键桶（content-free）。
 * 卡片 3.3：事件正文不得复制知识正文、原文摘录或实践结果，只记录 ID、类型和状态变化。
 * 因此知识类事件的全部负载键都是 ID/枚举/计数，全部下沉到 link（非可擦正文层），body 恒为空。
 */
const KNOWLEDGE_BUCKETS: Record<string, KeyBucket> = {
  // 卡片 3.3：知识事件只记录 ID/类型/状态变化，不复制知识正文、原文摘录或实践结果。
  // LifecycleEventLinkSchema 是 strict 且不含知识专有字段，因此这些负载字段一律 'drop'
  // （EventRegistry 显式认领但不投影进 link/body）；字段本身的合法性由
  // Knowledge*Created/UpdatedInputSchema 在 parseEventPayloadInput 阶段严格校验。
  knowledge_kind: 'drop',
  source_document_ids: 'drop',
  knowledge_status: 'drop',
  version: 'drop',
  title: 'drop',
  member_count: 'drop',
  added_knowledge_unit_id: 'drop',
  removed_knowledge_unit_id: 'drop',
  knowledge_unit_id: 'drop',
  action_id: 'drop',
  reflection_id: 'drop',
  practice_status: 'drop',
  changed_fields: 'drop',
  // 鍊欓€夎缁忓巶浜嬩欢锛坰ame_source/proposed/confirmed/rejected/deferred锛夊浠ユ煡璇嗙被鍨嬩负
  // object_type 鏃朵篃浼氳蛋 splitKnowledge锛涜繖浜涜礋杞藉悓鏍峰彧鏄?ID/鐘舵€佸厓鏁版嵁锛
  // 涓€寰?drop锛堟樉寮忚璇嶅嵆鍙橈紝涓嶆姇褰卞埌 link/body锛夛紝淇濇寔鐭ヨ瘑浜朵欢 content-free銆?  proposal: 'drop',
  proposal_id: 'drop',
  object: 'drop',
  reason: 'drop',
  deferred_at: 'drop',
  review_after: 'drop',
  counter_evidence_target_id: 'drop',
};

function splitKnowledge(
  payload: Record<string, unknown>,
): { link: Record<string, unknown>; body: Record<string, unknown> } {
  return pickByBuckets(payload, KNOWLEDGE_BUCKETS);
}

/** 对话事件键桶（全部为 ID/枚举/计数，无正文；原 safe 全部下沉关联体） */
const CONVERSATION_BUCKETS: Record<string, KeyBucket> = {
  // thread created
  entry_mode: 'link',
  // message created
  thread_id: 'link',
  role: 'link',
  provenance: 'link',
  turn_id: 'link',
  reply_to: 'link',
  context_used_ref: 'link',
  // thread/turn updated
  changed_fields: 'link',
  message_count: 'link',
  to: 'link',
  attempt: 'link',
  turn_status: 'link',
  user_message_id: 'link',
  from: 'link',
  assistant_message_id: 'link',
  request_id: 'link',
  error_code: 'link',
};

/** 情境事件键桶：全部为 scope/枚举/布尔等结构化关系，统一进可擦关联体 */
const CONTEXT_BUCKETS: Record<string, KeyBucket> = {
  scope_ref: 'link',
  source_ref: 'link',
  superseded_context_id: 'link',
  superseded_by: 'link',
  effective_sensitivity: 'link',
  data_categories: 'link',
  origin: 'link',
  status: 'link',
  memory_policy: 'link',
  is_current: 'link',
  reference_kind: 'link',
  is_ai_candidate: 'link',
  changed_fields: 'link',
  to: 'link',
  effective_at: 'link',
  candidate_confirmed: 'link',
  edited: 'link',
};

/** 迁移事件键桶：全部进可擦关联体（信封不保留迁移细节） */
const MIGRATION_BUCKETS: Record<string, KeyBucket> = {
  current_stage: 'link',
  policy_version: 'link',
  from: 'link',
  to: 'link',
  kind: 'link',
  version: 'link',
  rollback_kind: 'link',
  error_code: 'link',
  error_step: 'link',
};

/** M4 步 2：来源证据事件键桶——全部进可擦关联体（证据内容绝不进事件/信封；文件名不进账本） */
const SOURCE_EVIDENCE_BUCKETS: Record<string, KeyBucket> = {
  source_id: 'link',
  content_version: 'link',
  adapter: 'link',
  account_id: 'link',
  scopes: 'link',
  event_count: 'link',
  char_count: 'link',
  changed_fields: 'link',
};

/** M4 步 2：来源授权事件键桶——全部进可擦关联体（授权状态机变更记录；不含来源私有内容） */
const SOURCE_AUTHORIZATION_BUCKETS: Record<string, KeyBucket> = {
  source_id: 'link',
  content_version: 'link',
  adapter: 'link',
  account_id: 'link',
  scopes: 'link',
  consent_state: 'link',
  cleanup_state: 'link',
  error_code: 'link',
  erasure_request_id: 'link',
  /** P12 三态正交：连接开关是可逆治理状态，进可擦关联体；不含来源私有内容。 */
  connection_state: 'link',
  changed_fields: 'link',
};

function buildRegistry(): EventRegistryEntry[] {
  const list: EventRegistryEntry[] = [];
  const lifecycle = (
    event_type: EventType,
    bodyKind: BodyKind | 'none',
    extra?: Partial<EventRegistryEntry>,
  ): EventRegistryEntry => ({
    event_type,
    family: 'lifecycle',
    envelopeSafeType: false,
    linkKind: 'lifecycle',
    bodyKind,
    inputSchema: 'routed',
    envelopeSchema: MinimalEventEnvelopeSchema,
    linkSchema: EventLinkBodySchema,
    bodySchema: EventBodySchema,
    retention: { envelope: 'permanent', link: 'erasable', body: bodyKind === 'none' ? 'none' : 'erasable' },
    sensitivityFloor: 'personal',
    hasProducer: true,
    split: (p) => {
      const s = splitGrowthLifecycle(p);
      // 生产字段名 → 三层关联体字段名（hard_deleted 级联对象列表）
      if (s.link.cascade_deleted_artifacts !== undefined) {
        s.link.cascade_object_ids = s.link.cascade_deleted_artifacts;
        delete s.link.cascade_deleted_artifacts;
      }
      return {
        auditMetadata: null,
        link: s.link,
        body: Object.keys(s.body).length ? s.body : null,
        bodyKind,
      };
    },
    ...extra,
  });

  // ── 成长对象生命周期 ──
  list.push(
    lifecycle('created', 'snapshot'),
    lifecycle('updated', 'delta'),
    lifecycle('archived', 'none'),
    lifecycle('soft_deleted', 'none'),
    lifecycle('restored', 'none'),
    lifecycle('superseded', 'snapshot'),
    lifecycle('hard_deleted', 'snapshot', { sensitivityFloor: 'sensitive' }),

    // ── AI 候选与裁决（family=candidate）──
    {
      event_type: 'proposed',
      family: 'candidate',
      envelopeSafeType: false,
      linkKind: 'candidate',
      bodyKind: 'proposal',
      inputSchema: 'routed',
      envelopeSchema: MinimalEventEnvelopeSchema,
      linkSchema: EventLinkBodySchema,
      bodySchema: EventBodySchema,
      retention: { envelope: 'permanent', link: 'erasable', body: 'erasable' },
      sensitivityFloor: 'personal',
      hasProducer: true,
      split: (p, ev) => {
        const { body } = pickByBuckets(p, { proposal: 'body' });
        const proposal = (p.proposal ?? {}) as Record<string, unknown>;
        const link = {
          proposal_id: proposal.id ?? ev.proposal_id,
          deferred_at: proposal.deferred_at ?? null,
          review_after: proposal.review_after ?? null,
        };
        return { auditMetadata: null, link, body: Object.keys(body).length ? body : null, bodyKind: 'proposal' };
      },
    },
    {
      event_type: 'confirmed',
      family: 'candidate',
      envelopeSafeType: false,
      linkKind: 'candidate',
      bodyKind: 'snapshot',
      inputSchema: 'routed',
      envelopeSchema: MinimalEventEnvelopeSchema,
      linkSchema: EventLinkBodySchema,
      bodySchema: EventBodySchema,
      retention: { envelope: 'permanent', link: 'erasable', body: 'erasable' },
      sensitivityFloor: 'personal',
      hasProducer: true,
      split: (p) => {
        const { link, body } = pickByBuckets(p, { proposal_id: 'link', object: 'body' });
        return { auditMetadata: null, link, body: Object.keys(body).length ? body : null, bodyKind: 'snapshot' };
      },
    },
    {
      event_type: 'rejected',
      family: 'candidate',
      envelopeSafeType: false,
      linkKind: 'candidate',
      bodyKind: 'delta',
      inputSchema: 'routed',
      envelopeSchema: MinimalEventEnvelopeSchema,
      linkSchema: EventLinkBodySchema,
      bodySchema: EventBodySchema,
      retention: { envelope: 'permanent', link: 'erasable', body: 'erasable' },
      sensitivityFloor: 'personal',
      hasProducer: true,
      split: (p) => {
        const { link, body } = pickByBuckets(p, { proposal_id: 'link', reason: 'body' });
        return { auditMetadata: null, link, body: Object.keys(body).length ? body : null, bodyKind: 'delta' };
      },
    },
    {
      event_type: 'deferred',
      family: 'candidate',
      envelopeSafeType: false,
      linkKind: 'candidate',
      bodyKind: 'delta',
      inputSchema: 'routed',
      envelopeSchema: MinimalEventEnvelopeSchema,
      linkSchema: EventLinkBodySchema,
      bodySchema: EventBodySchema,
      retention: { envelope: 'permanent', link: 'erasable', body: 'erasable' },
      sensitivityFloor: 'personal',
      hasProducer: true,
      // 逐事件 null 语义（P1-1）：reason:null 表示明确无理由，不产生内容体；
      // deferred_at/review_after 是关联属性。
      split: (p) => {
        const link: Record<string, unknown> = {
          proposal_id: p.proposal_id,
          deferred_at: p.deferred_at,
          review_after: p.review_after,
        };
        const body = p.reason != null ? { reason: p.reason } : null;
        return { auditMetadata: null, link, body, bodyKind: 'delta' };
      },
    },

    // ── 文档链路（仍是成长对象生命周期族，但键桶单独定义）──
    {
      event_type: 'document_imported',
      family: 'lifecycle',
      envelopeSafeType: false,
      linkKind: 'lifecycle',
      bodyKind: 'delta',
      inputSchema: 'routed',
      envelopeSchema: MinimalEventEnvelopeSchema,
      linkSchema: EventLinkBodySchema,
      bodySchema: EventBodySchema,
      retention: { envelope: 'permanent', link: 'erasable', body: 'erasable' },
      // 文件名可能含用户文本、内容哈希随正文可擦：进内容体；格式/计数进关联体
      sensitivityFloor: 'personal',
      hasProducer: true,
      split: (p, ev) => {
        const { link, body } = pickByBuckets(p, {
          filename: 'body',
          content_hash: 'body',
          format: 'link',
          file_size: 'link',
          heading_count: 'link',
          paragraph_count: 'link',
        });
        link.object_id = ev.object_id;
        link.object_type = ev.object_type;
        return { auditMetadata: null, link, body: Object.keys(body).length ? body : null, bodyKind: 'delta' };
      },
    },
    {
      event_type: 'artifact_generated',
      family: 'lifecycle',
      envelopeSafeType: false,
      linkKind: 'lifecycle',
      bodyKind: 'none',
      inputSchema: 'routed',
      envelopeSchema: MinimalEventEnvelopeSchema,
      linkSchema: EventLinkBodySchema,
      bodySchema: EventBodySchema,
      retention: { envelope: 'permanent', link: 'erasable', body: 'none' },
      sensitivityFloor: 'personal',
      hasProducer: true,
      split: (p, ev) => {
        const { link } = pickByBuckets(p, {
          artifact_type: 'link',
          source_document_id: 'link',
          model_used: 'link',
          version: 'link',
        });
        link.object_id = ev.object_id;
        link.object_type = ev.object_type;
        return { auditMetadata: null, link, body: null, bodyKind: 'none' };
      },
    },
    {
      event_type: 'derived_deleted',
      family: 'lifecycle',
      envelopeSafeType: false,
      linkKind: 'lifecycle',
      bodyKind: 'none',
      inputSchema: 'routed',
      envelopeSchema: MinimalEventEnvelopeSchema,
      linkSchema: EventLinkBodySchema,
      bodySchema: EventBodySchema,
      retention: { envelope: 'permanent', link: 'erasable', body: 'none' },
      sensitivityFloor: 'personal',
      hasProducer: true,
      split: (p, ev) => {
        const { link } = pickByBuckets(p, {
          source_document_id: 'link',
          reason: 'link', // 固定词表"原始文档删除，派生删除"（输入 Schema 已 literal 封闭）
          hard_delete: 'link',
        });
        link.object_id = ev.object_id;
        link.object_type = ev.object_type;
        return { auditMetadata: null, link, body: null, bodyKind: 'none' };
      },
    },

    // ── 导入导出（family=export；纯计数进严格 audit_metadata，无关联/内容体）──
    {
      event_type: 'exported',
      family: 'export',
      envelopeSafeType: true,
      linkKind: 'none',
      bodyKind: 'none',
      inputSchema: 'routed',
      envelopeSchema: MinimalEventEnvelopeSchema,
      linkSchema: EventLinkBodySchema,
      bodySchema: EventBodySchema,
      retention: { envelope: 'permanent', link: 'none', body: 'none' },
      sensitivityFloor: 'public',
      hasProducer: true,
      split: (p) => {
        const auditMetadata: AuditMetadata = {
          metadata_kind: 'export',
          format: p.format === 'markdown' ? 'markdown' : 'json',
          object_count: Number(p.object_count ?? 0),
          event_count: Number(p.event_count ?? 0),
          ...(p.workspace_record_count !== undefined
            ? { workspace_record_count: Number(p.workspace_record_count) }
            : {}),
          ...(p.governance_record_count !== undefined
            ? { governance_record_count: Number(p.governance_record_count) }
            : {}),
        };
        return { auditMetadata, link: {}, body: null, bodyKind: 'none' };
      },
    },
    {
      // 枚举保留：当前无生产 createEvent 点（导入路径未发 imported 事件）
      event_type: 'imported',
      family: 'export',
      envelopeSafeType: true,
      linkKind: 'none',
      bodyKind: 'none',
      inputSchema: 'routed',
      envelopeSchema: MinimalEventEnvelopeSchema,
      linkSchema: EventLinkBodySchema,
      bodySchema: EventBodySchema,
      retention: { envelope: 'permanent', link: 'none', body: 'none' },
      sensitivityFloor: 'public',
      hasProducer: false,
      split: (p) => {
        const auditMetadata: AuditMetadata = {
          metadata_kind: 'import',
          format: p.format === 'markdown' ? 'markdown' : 'json',
          ...(p.object_count !== undefined ? { object_count: Number(p.object_count) } : {}),
          ...(p.event_count !== undefined ? { event_count: Number(p.event_count) } : {}),
          ...(p.workspace_record_count !== undefined
            ? { workspace_record_count: Number(p.workspace_record_count) }
            : {}),
          ...(p.governance_record_count !== undefined
            ? { governance_record_count: Number(p.governance_record_count) }
            : {}),
        };
        return { auditMetadata, link: {}, body: null, bodyKind: 'none' };
      },
    },

    // ── redaction 审计（family=audit；每实际擦除一个目标一条；携带 redaction 关联体，无内容体）──
    {
      event_type: 'body_redacted',
      family: 'audit',
      envelopeSafeType: true,
      linkKind: 'redaction',
      bodyKind: 'none',
      inputSchema: 'routed',
      envelopeSchema: MinimalEventEnvelopeSchema,
      linkSchema: EventLinkBodySchema,
      bodySchema: EventBodySchema,
      retention: { envelope: 'permanent', link: 'erasable', body: 'none' },
      // 关联体只含目标定位符与擦除请求引用；不含任何被擦正文
      sensitivityFloor: 'public',
      hasProducer: true,
      split: (p, ev) => {
        // 系统审计事件：只可能由 redaction 原语在主进程事务内产生，user/ai 不得伪造
        if (ev.actor !== 'system' || ev.source !== 'system') {
          throw new StorageError('ERR_EVENT_UNREGISTERED', 'body_redacted 只能由系统在主进程事务内产生');
        }
        const auditMetadata: AuditMetadata = {
          metadata_kind: 'body_redacted',
          credential_alg_version: p.credential_alg_version === 'hmac-sha256-v1' ? 'hmac-sha256-v1' : 'none',
        };
        const redactionId = p.redaction_id;
        if (
          typeof redactionId !== 'string'
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(redactionId)
        ) {
          throw new StorageError('ERR_EVENT_UNREGISTERED', 'body_redacted 必须携带合法 redaction_id');
        }
        const link: Record<string, unknown> = {
          // link-only 擦除时为 null；RedactionEventLink 外层 refine 保证双 target 不同时为空
          target_body_id: p.target_body_id ?? null,
          redaction_id: redactionId,
        };
        if (p.target_link_id !== undefined) link.target_link_id = p.target_link_id;
        if (p.erasure_request_ref !== undefined) link.erasure_request_ref = p.erasure_request_ref;
        return { auditMetadata, link, body: null, bodyKind: 'none' };
      },
    },

    // ── D3b-0 入向引用解除审计（family=audit；携带 erasure 关联体，无内容体、无目标 ID）──
    {
      event_type: 'erasure_references_unlinked',
      family: 'audit',
      envelopeSafeType: true,
      linkKind: 'erasure',
      bodyKind: 'none',
      inputSchema: 'routed',
      envelopeSchema: MinimalEventEnvelopeSchema,
      linkSchema: EventLinkBodySchema,
      bodySchema: EventBodySchema,
      retention: { envelope: 'permanent', link: 'erasable', body: 'none' },
      // 关联体只含擦除请求定位符、解除计数与凭证算法位；不含任何被删目标 ID
      sensitivityFloor: 'public',
      hasProducer: true,
      split: (p, ev) => {
        // 系统审计事件：只可能由 D3b 协调器在主进程事务内产生，user/ai 不得伪造
        if (ev.actor !== 'system' || ev.source !== 'system') {
          throw new StorageError(
            'ERR_EVENT_UNREGISTERED',
            'erasure_references_unlinked 只能由系统在主进程事务内产生',
          );
        }
        const count = Number(p.unlinked_reference_count ?? 0);
        // plan_commitment 是完成凭证的必填项（D3b-1 hardening）：legacy 投影路径并非该事件
        // 的生产路径（生产走原生三层审计草稿），但 Registry 仍严格 fail-closed，不接受缺字段。
        const planCommitment = p.plan_commitment;
        if (typeof planCommitment !== 'string' || !/^[0-9a-f]{64}$/.test(planCommitment)) {
          throw new StorageError(
            'ERR_EVENT_UNREGISTERED',
            'erasure_references_unlinked 必须携带 64 位小写十六进制 plan_commitment',
          );
        }
        // 永久信封元数据只留聚合计数；request 定位符与计划承诺随可擦关联体保存
        const auditMetadata: AuditMetadata = {
          metadata_kind: 'erasure_references_unlinked',
          unlinked_reference_count: count,
        };
        const link: Record<string, unknown> = {
          erasure_request_ref: p.erasure_request_ref,
          unlinked_reference_count: count,
          plan_commitment: planCommitment,
        };
        if (p.credential_alg_version !== undefined && p.credential_alg_version !== null) {
          link.credential_alg_version = p.credential_alg_version;
        }
        return { auditMetadata, link, body: null, bodyKind: 'none' };
      },
    },

    // ── 治理（family=governance）──
    {
      event_type: 'governance',
      family: 'governance',
      envelopeSafeType: false,
      linkKind: 'governance',
      bodyKind: 'none',
      inputSchema: 'routed',
      envelopeSchema: MinimalEventEnvelopeSchema,
      linkSchema: EventLinkBodySchema,
      bodySchema: EventBodySchema,
      retention: { envelope: 'permanent', link: 'erasable', body: 'none' },
      // 逐字段白名单：治理 payload（data_consent/memory_policy/exit_choice/erasure_request/receipt）
      sensitivityFloor: 'sensitive',
      hasProducer: true,
      split: (p, ev) => splitGovernance(p, ev),
    },
  );

  return list;
}

/** 治理事件逐字段白名单投影（判别联合不整体进信封；全部进可擦关联体） */
function splitGovernance(payload: Record<string, unknown>, ev: LedgerEvent): SplitResult {
  const GOVERNANCE_BUCKETS: Record<string, KeyBucket> = {
    governance_kind: 'link',
    subject_ref: 'link',
    scope_ref: 'link',
    decision: 'link',
    provider: 'link',
    model: 'link',
    data_categories: 'link',
    effective_at: 'link',
    expires_at: 'link',
    revoked_at: 'link',
    context_receipt_ref: 'link',
    declared_sensitivity: 'link',
    effective_sensitivity: 'link',
    classification_reason: 'link',
    policy: 'link',
    memory_policy: 'link',
    choice: 'link',
    choice_scope: 'link',
    policy_version: 'link',
    // erasure_request 形态
    request_status: 'link',
    execution_availability: 'link',
    hard_delete: 'link',
    scope_kind: 'link',
    target_kinds: 'link',
    expanded_target_kinds: 'link',
    coverage_matrix_version: 'link',
    target_policy_version: 'link',
    cutoff_generation: 'link',
    cutoff_event_seq: 'link',
    // D3b 执行期字段（随关联体可擦）
    execution_state: 'link',
    evidence_ref: 'link',
    // D3b-2 执行版本/完整计划承诺（prepare CAS 后随治理关联体携带，可擦）
    execution_version: 'link',
    execution_plan_commitment: 'link',
    // erasure receipt 形态
    outcome: 'link',
    erased_at: 'link',
    targets: 'link',
    target_count: 'link',
    backup_handling: 'link',
    verification: 'link',
    verification_summary: 'link',
  };
  const { link } = pickByBuckets(payload, GOVERNANCE_BUCKETS);
  link.object_id = ev.object_id;
  // governance_kind 缺省即形状错误（严格输入 Schema 已拦一层，此处双保险）
  if (!link.governance_kind) {
    throw new StorageError('ERR_EVENT_UNKNOWN_FIELD', 'governance 事件缺少 governance_kind，无法投影关联体');
  }
  // erasure_receipt 的 verification → verification_summary 归一（关联体字段名统一）
  if (link.verification !== undefined) {
    link.verification_summary = link.verification;
    delete link.verification;
  }
  return { auditMetadata: null, link, body: null, bodyKind: 'none' };
}

/* ---- created/updated 按 object_type 分派到 conversation/context/migration ---- */

const CONVERSATION_OBJECT_TYPES = new Set(['conversation_thread', 'message', 'conversation_turn']);

function splitConversationOrContextOrMigration(
  ev: LedgerEvent,
  payload: Record<string, unknown>,
): SplitResult {
  if (CONVERSATION_OBJECT_TYPES.has(ev.object_type)) {
    const { link } = pickByBuckets(payload, CONVERSATION_BUCKETS);
    link.object_id = ev.object_id;
    link.object_type = ev.object_type;
    // 线程自身事件的 thread_id 即事件头对象 ID
    if (ev.object_type === 'conversation_thread') link.thread_id ??= ev.object_id;
    return { auditMetadata: null, link, body: null, bodyKind: 'none', linkKind: 'conversation', family: 'conversation' };
  }
  if (ev.object_type === 'context_input') {
    const { link } = pickByBuckets(payload, CONTEXT_BUCKETS);
    link.object_id = ev.object_id;
    link.object_type = 'context_input';
    return { auditMetadata: null, link, body: null, bodyKind: 'none', linkKind: 'context', family: 'context' };
  }
  if (ev.object_type === 'migration_ledger') {
    const { link } = pickByBuckets(payload, MIGRATION_BUCKETS);
    link.migration_id = ev.object_id;
    return {
      auditMetadata: null,
      link,
      body: null,
      bodyKind: 'none',
      linkKind: 'migration',
      family: 'migration',
    };
  }
  // M4 步 2：来源证据 / 来源授权——登记与状态机变更全部进可擦关联体，正文不进事件
  if (ev.object_type === 'source_evidence') {
    const { link } = pickByBuckets(payload, SOURCE_EVIDENCE_BUCKETS);
    link.object_id = ev.object_id;
    link.object_type = 'source_evidence';
    return { auditMetadata: null, link, body: null, bodyKind: 'none', linkKind: 'source', family: 'governance' };
  }
  if (ev.object_type === 'source_authorization') {
    const { link } = pickByBuckets(payload, SOURCE_AUTHORIZATION_BUCKETS);
    link.object_id = ev.object_id;
    link.object_type = 'source_authorization';
    return { auditMetadata: null, link, body: null, bodyKind: 'none', linkKind: 'source', family: 'governance' };
  }
  if (ev.object_type === 'erasure_request') {
    // 擦除请求以 created 事件落账（非 governance 事件类型），走治理支系
    const r = splitGovernance({ ...payload, governance_kind: 'erasure_request' }, ev);
    return { ...r, linkKind: 'governance', family: 'governance' };
  }
  throw new StorageError(
    'ERR_EVENT_UNREGISTERED',
    `created/updated 事件的 object_type=${ev.object_type} 未登记三层投影分派`,
  );
}

export const EVENT_REGISTRY: Readonly<Record<EventType, EventRegistryEntry>> = (() => {
  const partial = buildRegistry();
  const map = {} as Record<EventType, EventRegistryEntry>;
  for (const e of partial) map[e.event_type] = e;
  // created/updated 是跨域复用类型：用分派器覆盖（成长对象走 lifecycle 默认，
  // 工作空间/治理对象按 object_type 路由）
  map.created = makeRoutedEntry('created');
  map.updated = makeRoutedEntry('updated');
  return Object.freeze(map);
})();

const GROWTH_OBJECT_TYPES = new Set(ObjectTypeEnum.options);

function makeRoutedEntry(eventType: 'created' | 'updated'): EventRegistryEntry {
  const fallback: EventRegistryEntry = {
    event_type: eventType,
    family: 'lifecycle',
    envelopeSafeType: false,
    linkKind: 'lifecycle',
    bodyKind: eventType === 'created' ? 'snapshot' : 'delta',
    inputSchema: 'routed',
    envelopeSchema: MinimalEventEnvelopeSchema,
    linkSchema: EventLinkBodySchema,
    bodySchema: EventBodySchema,
    retention: { envelope: 'permanent', link: 'erasable', body: 'erasable' },
    sensitivityFloor: 'personal',
    hasProducer: true,
    split: (p) => {
      const s = splitGrowthLifecycle(p);
      return {
        auditMetadata: null,
        link: s.link,
        body: Object.keys(s.body).length ? s.body : null,
        bodyKind: eventType === 'created' ? 'snapshot' : 'delta',
      };
    },
  };
  return {
    ...fallback,
    split: (p, ev) => {
      const isWorkspace =
        CONVERSATION_OBJECT_TYPES.has(ev.object_type) ||
        ev.object_type === 'context_input' ||
        ev.object_type === 'migration_ledger' ||
        ev.object_type === 'erasure_request' ||
        // M4 步 2：来源证据 / 来源授权走专用分派（正文不进事件）
        ev.object_type === 'source_evidence' ||
        ev.object_type === 'source_authorization';
      if (isWorkspace) return splitConversationOrContextOrMigration(ev, p);
      // M4 步 4A：知识枝条走专用 content-free 分派（body 恒空，正文/摘录/实践结果不进事件）
      if (
        ev.object_type === 'knowledge_unit' ||
        ev.object_type === 'knowledge_collection' ||
        ev.object_type === 'knowledge_practice'
      ) {
        const s = splitKnowledge(p);
        return {
          auditMetadata: null,
          link: s.link,
          body: Object.keys(s.body).length ? s.body : null,
          bodyKind: eventType === 'created' ? 'snapshot' : 'delta',
        };
      }
      if (ev.object_type === 'governance' || !GROWTH_OBJECT_TYPES.has(ev.object_type)) {
        throw new StorageError('ERR_EVENT_UNREGISTERED', `未知 object_type: ${ev.object_type}`);
      }
      return fallback.split!(p, ev);
    },
  };
}

/* ------------------------------- 源类别收敛 ------------------------------- */

export function sourceToClass(source: Source | string): z.infer<typeof SourceClassEnum> {
  switch (source) {
    case 'user':
      return 'user';
    case 'ai-proposal':
    case 'ai-inference':
      return 'ai';
    case 'system':
    case 'tool':
      return 'system';
    default:
      throw new StorageError('ERR_EVENT_UNREGISTERED', `未知 source: ${source}`);
  }
}

export function actorToClass(actor: 'user' | 'ai' | 'system' | string): z.infer<typeof ActorClassEnum> {
  const parsed = ActorClassEnum.safeParse(actor);
  if (!parsed.success) throw new StorageError('ERR_EVENT_UNREGISTERED', `未知 actor: ${actor}`);
  return parsed.data;
}

/* ----------------------------- 完备性自检（测试用） ----------------------------- */

/** Registry 必须覆盖 EventTypeEnum 全部成员，且 envelopeSafeType 与白名单一致 */
export function assertRegistryComplete(): void {
  for (const t of EventTypeEnum.options) {
    const entry = EVENT_REGISTRY[t];
    if (!entry) throw new Error(`EventRegistry 缺少事件类型登记: ${t}`);
    const inWhitelist = (ENVELOPE_SAFE_EVENT_TYPES as readonly string[]).includes(t);
    if (entry.envelopeSafeType !== inWhitelist) {
      throw new Error(`事件 ${t} 的 envelopeSafeType 与 ENVELOPE_SAFE_EVENT_TYPES 白名单不一致`);
    }
    EventFamilyEnum.parse(entry.family);
    // 每个登记都必须真带三层 Schema 引用（P0-3）
    if (!entry.envelopeSchema || !entry.linkSchema || !entry.bodySchema) {
      throw new Error(`事件 ${t} 缺少 envelope/link/body Schema 引用`);
    }
  }
}

/* --------------------------- 旧内联事件 → 三层投影 --------------------------- */

export interface ProjectOptions {
  /** 内存账本序号（正式投影必填非负整数，P1-2；draft 投影走 projectLegacyEventDraft） */
  ledgerSeq: number;
  /** 确定性 audit_token（历史迁移用）；缺省随机 */
  auditToken?: string;
  /** 确定性 body_id（历史迁移 uuidv5 用）；缺省随机 */
  bodyId?: string;
  /** 内容体来源 schema 版本标记 */
  sourceSchemaVersion?: string;
}

export interface DraftProjectOptions {
  auditToken?: string;
  bodyId?: string;
  sourceSchemaVersion?: string;
}

function uuid(): string {
  return crypto.randomUUID();
}

/**
 * D2 cutover 落位的历史事件只携带迁移标记（见 electron/lib/migration/finalize-cutover.cjs
 * buildFinalEvents：{migrated_from_legacy, legacy_event_id, legacy_index}），历史正文在 D2
 * archive、D3a-3 才转为可擦内容体。这是**我方迁移器产出的已知形状**（非用户/渲染端输入），
 * 识别为"仅顶层关系、无内容体"；任何夹带其他字段的 payload 都不享受此分支，继续 fail-closed。
 */
const LEGACY_MARKER_KEYS = ['migrated_from_legacy', 'legacy_event_id', 'legacy_index'];
function isLegacyMigrationMarker(p: Record<string, unknown>): boolean {
  if (!p || p.migrated_from_legacy !== true) return false;
  return Object.keys(p).every((k) => LEGACY_MARKER_KEYS.includes(k));
}

/** 标记事件没有 payload，其关联体支系/事件族按事件头 object_type 路由（与 makeRoutedEntry 同口径） */
function markerRouting(ev: LedgerEvent): { linkKind: EventLinkKind; family: EventFamily } {
  if (CONVERSATION_OBJECT_TYPES.has(ev.object_type)) return { linkKind: 'conversation', family: 'conversation' };
  if (ev.object_type === 'context_input') return { linkKind: 'context', family: 'context' };
  if (ev.object_type === 'migration_ledger') return { linkKind: 'migration', family: 'migration' };
  if (ev.object_type === 'erasure_request') return { linkKind: 'governance', family: 'governance' };
  // M4 步 2：来源证据 / 来源授权
  if (ev.object_type === 'source_evidence' || ev.object_type === 'source_authorization') {
    return { linkKind: 'source', family: 'governance' };
  }
  return { linkKind: 'lifecycle', family: 'lifecycle' };
}

/** link_kind → 其事件族（redacted/present 交叉校验用） */
const LINK_KIND_TO_FAMILY: Record<EventLinkKind, EventFamily> = {
  lifecycle: 'lifecycle',
  candidate: 'candidate',
  conversation: 'conversation',
  context: 'context',
  governance: 'governance',
  migration: 'migration',
  // M4 步 2：来源证据/授权属数据主权治理域（信封族归 governance；关联体支系独立为 source）
  source: 'governance',
  redaction: 'audit',
  erasure: 'audit',
};

/** 运行期内联投影默认的来源 schema 版本 */
export const INLINE_SOURCE_SCHEMA_VERSION = 'gp-inline-v0';

/**
 * D3a-3-1 §4.1 第一阶段：**语义投影**（与身份分配严格分离）。
 *
 * 只决定"这条旧内联事件在三层模型中是什么"：事件族、关联体支系、内容体种类、
 * 规范化后的关联字段与正文负载、审计元数据、has_* 标记。**不生成、不分配任何身份**：
 * 没有新 event_id（legacy_event_id 只是旧身份输入）、没有 audit_token/body_id、
 * 没有 ledger_seq、不读时钟、不随机。同一旧事件输入，任意路径（A 类/B 类、TS/CJS）
 * 任意次数调用，结果必须逐字节一致（契约测试锁定）。
 *
 * 身份物化（event_id/audit_token/body_id/ledger_seq）统一由 event-activation.ts 的
 * materializeEventIdentity 按显式 IdentityContext 完成；运行期内联影子路径
 * （projectLegacyEvent）也只是本语义结果 + 运行期身份规则的组合，不存在第二套投影规则。
 */
export interface LegacyEventSemantics {
  /** 旧内联事件 ID（输入溯源键与确定性派生种子，不是新分配的身份） */
  legacy_event_id: string;
  event_type: EventType;
  /** 有效事件族（split 覆盖优先） */
  family: EventFamily;
  /** 有效关联体支系（'none' 表示无关联体） */
  linkKind: EventLinkKind | 'none';
  /** 有效内容体种类（'none' 表示无内容体） */
  bodyKind: BodyKind | 'none';
  /** 仅白名单系统事件保留精确类型，其余为 null */
  envelopeSafeEventType: EventType | null;
  actor_class: ActorClass;
  source_class: SourceClass;
  /** 取旧事件 timestamp 原值，不新造时间 */
  occurred_at: string;
  auditMetadata: AuditMetadata | null;
  /**
   * 规范化关联体字段（已做 lifecycle/candidate 头部回填），不含
   * event_id/link_status/redacted_at/idempotency_key/link_kind 这些身份与状态壳。
   */
  linkCandidate: Record<string, unknown>;
  hasLink: boolean;
  /** 规范化正文负载（无内容体时为 null） */
  bodyPayload: Record<string, unknown> | null;
  /** 正文负载的规范化 SHA-256（确定性，无内容体时为 null） */
  contentSha256: string | null;
  hasBody: boolean;
  /** 旧幂等键（随关联体可擦的语义内容，不是新身份） */
  idempotencyKey: string | null;
  sourceSchemaVersion: string;
}

/**
 * 语义投影纯函数：旧 LedgerEvent → 身份无关的规范化语义。
 * 输入先过 parseEventPayloadInput 严格解析，再按 Registry 键级投影；
 * 任何无法建立安全三层语义的形状都 fail-closed 抛出（批量层归类为 blocking quarantine）。
 */
export function projectLegacyEventSemantics(ev: LedgerEvent): LegacyEventSemantics {
  const entry = EVENT_REGISTRY[ev.event_type];
  if (!entry) throw new StorageError('ERR_EVENT_UNREGISTERED', `未登记事件类型: ${ev.event_type}`);

  // ① 投影前严格输入解析；D2 迁移标记事件是已知无正文形状，走 marker 分支不做 payload 解析
  const rawPayload = (ev.payload ?? {}) as Record<string, unknown>;
  const legacyMarker = isLegacyMigrationMarker(rawPayload);
  const payload = legacyMarker ? {} : parseEventPayloadInput(ev.event_type, ev.object_type, rawPayload);

  // ② 键级投影
  const split: SplitResult = legacyMarker
    ? { auditMetadata: null, link: {}, body: null, bodyKind: 'none', ...markerRouting(ev) }
    : entry.split(payload, ev);
  const bodyKind = split.bodyKind ?? entry.bodyKind;
  const effectiveLinkKind = split.linkKind ?? entry.linkKind;
  const hasBody = !!split.body && Object.keys(split.body).length > 0 && bodyKind !== 'none';

  if (effectiveLinkKind === 'none' && Object.keys(split.link).length > 0) {
    throw new StorageError(
      'ERR_EVENT_UNREGISTERED',
      `${ev.event_type} 声明无关联体，但投影产生了关联字段`,
    );
  }

  // ③ 关联体规范化字段：lifecycle/candidate 的对象头允许由事件头回填，其余支系自证
  const linkCandidate: Record<string, unknown> = { ...split.link };
  if (effectiveLinkKind === 'lifecycle' || effectiveLinkKind === 'candidate') {
    linkCandidate.object_id ??= ev.object_id;
    linkCandidate.object_type ??= ev.object_type;
  }

  const bodyPayload = hasBody ? (split.body as Record<string, unknown>) : null;
  return {
    legacy_event_id: ev.id,
    event_type: ev.event_type,
    family: split.family ?? entry.family,
    linkKind: effectiveLinkKind,
    bodyKind,
    envelopeSafeEventType: entry.envelopeSafeType ? ev.event_type : null,
    actor_class: actorToClass(ev.actor),
    source_class: sourceToClass(ev.source as Source),
    occurred_at: ev.timestamp,
    auditMetadata: split.auditMetadata,
    linkCandidate,
    hasLink: effectiveLinkKind !== 'none',
    bodyPayload,
    contentSha256: bodyPayload ? checksumOf(bodyPayload) : null,
    hasBody,
    idempotencyKey: ev.idempotency_key ?? null,
    sourceSchemaVersion: INLINE_SOURCE_SCHEMA_VERSION,
  };
}

/**
 * 由语义结果 + 已分配身份装配三层记录（严格 Schema；**唯一装配实现**，
 * 运行期投影、A 类首迁、B 类 promote_shadow 预期三层重组都必须复用它，
 * 禁止在 event-activation 或迁移脚本中复制第二套装配规则）。
 */
export function assembleTripleFromSemantics(
  sem: LegacyEventSemantics,
  ids: { eventId: string; auditToken: string; bodyId: string | null },
  ledgerSeq: number | null,
  sourceSchemaVersion?: string,
): EventTriple | EventTripleDraft {
  // 关联体（link.event_id 必须等于信封 event_id）
  let link: EventLinkBody | null = null;
  if (sem.linkKind !== 'none') {
    link = EventLinkBodySchema.parse({
      event_id: ids.eventId,
      event_type: sem.event_type,
      // present 状态壳由装配层统一加（语义层不分配状态）
      link_status: 'present',
      redacted_at: null,
      idempotency_key: sem.idempotencyKey,
      ...sem.linkCandidate,
      link_kind: sem.linkKind,
    });
  }

  // 内容体（不做全局 null 剔除，null 语义由各 splitter 逐事件决定）
  let body: EventBody | null = null;
  if (sem.hasBody) {
    if (!ids.bodyId) {
      throw new StorageError('ERR_EVENT_CORRUPT', '语义声明有内容体，但未分配 body_id');
    }
    body = EventBodySchema.parse({
      body_id: ids.bodyId,
      event_id: ids.eventId,
      body_kind: sem.bodyKind,
      payload: sem.bodyPayload,
      body_status: 'present',
      content_sha256: sem.contentSha256,
      source_schema_version: sourceSchemaVersion ?? sem.sourceSchemaVersion,
      created_at: sem.occurred_at,
      redacted_at: null,
    });
  }

  // 永久最小信封（无 safe_fields，仅严格 audit_metadata；正式序号必填）
  const envelopeCandidate = {
    event_id: ids.eventId,
    ledger_seq: ledgerSeq,
    event_type_family: sem.family,
    event_type_envelope_safe: sem.envelopeSafeEventType,
    occurred_at: sem.occurred_at,
    actor_class: sem.actor_class,
    source_class: sem.source_class,
    envelope_schema_version: ENVELOPE_SCHEMA_VERSION,
    has_link_body: link !== null,
    has_content_body: body !== null,
    audit_token: ids.auditToken,
    audit_metadata: sem.auditMetadata,
  };
  const envelope =
    ledgerSeq === null
      ? UnsequencedEventDraftSchema.parse(envelopeCandidate)
      : MinimalEventEnvelopeSchema.parse(envelopeCandidate);
  return { envelope, link, body } as EventTriple | EventTripleDraft;
}

/**
 * 把一条旧内联 LedgerEvent 投影为三层结构（纯函数，不写存储）。生产路径：
 *   1) projectLegacyEventSemantics 做身份无关的语义投影；
 *   2) 运行期身份规则：event_id 沿用旧内联 ID、audit_token/body_id 显式传入或随机、
 *      ledger_seq 由内存账本分配；
 *   3) 三层分别过严格 Schema（禁止 as 断言）。
 * D3a-3 历史迁移（A 类首次派生 / B 类晋升补建）禁止走这里的随机身份，
 * 必须走 materializeEventIdentity 的确定性 IdentityContext。
 */
export function projectLegacyEvent(ev: LedgerEvent, opts: ProjectOptions): EventTriple {
  const sem = projectLegacyEventSemantics(ev);
  const built = assembleTripleFromSemantics(
    sem,
    {
      eventId: ev.id,
      auditToken: opts.auditToken ?? uuid(),
      bodyId: sem.hasBody ? (opts.bodyId ?? uuid()) : null,
    },
    opts.ledgerSeq,
    opts.sourceSchemaVersion,
  );
  return built as EventTriple;
}

/** staging/历史迁移隔离区投影：序号未分配（ledger_seq=null），走 UnsequencedEventDraftSchema */
export function projectLegacyEventDraft(ev: LedgerEvent, opts: DraftProjectOptions = {}): EventTripleDraft {
  const sem = projectLegacyEventSemantics(ev);
  return assembleTripleFromSemantics(
    sem,
    {
      eventId: ev.id,
      auditToken: opts.auditToken ?? uuid(),
      bodyId: sem.hasBody ? (opts.bodyId ?? uuid()) : null,
    },
    null,
    opts.sourceSchemaVersion,
  ) as EventTripleDraft;
}

/**
 * 加载期重验（P0-1）：三层都重新过 Schema，并交叉校验：
 * - link.event_id / body.event_id 必须等于 envelope.event_id；
 * - link_kind ↔ event_type_family 必须匹配；
 * - present link 的精确事件类型必须在 Registry 登记且族一致；
 * - has_link_body/has_content_body 与实体存在性一致；
 * - present/redacted 非法组合由判别联合 Schema 直接拒绝。
 */
export function validateTripleConsistency(triple: {
  envelope: Record<string, unknown>;
  link: unknown;
  body: unknown;
}): void {
  // 信封：正式或 draft 二者必居其一
  const formal = MinimalEventEnvelopeSchema.safeParse(triple.envelope);
  if (!formal.success) {
    const draft = UnsequencedEventDraftSchema.safeParse(triple.envelope);
    if (!draft.success) {
      throw new StorageError('ERR_EVENT_CORRUPT', '事件信封既不符合正式 Schema 也不符合 draft Schema');
    }
  }
  const envelope = triple.envelope as {
    event_id: string;
    event_type_family: EventFamily;
    has_link_body: boolean;
    has_content_body: boolean;
  };

  // 关联体重解析
  let parsedLink: EventLinkBody | null = null;
  if (triple.link !== null && triple.link !== undefined) {
    const r = EventLinkBodySchema.safeParse(triple.link);
    if (!r.success) {
      throw new StorageError('ERR_EVENT_CORRUPT', `关联体不符合 EventLinkBodySchema：${r.error.issues[0]?.message}`);
    }
    parsedLink = r.data;
    if (parsedLink.event_id !== envelope.event_id) {
      throw new StorageError('ERR_EVENT_CORRUPT', '关联体 event_id 与信封 event_id 不一致');
    }
    // present 关联：link_kind ↔ family 必须匹配
    if (parsedLink.link_status === 'present') {
      const familyByKind = LINK_KIND_TO_FAMILY[parsedLink.link_kind];
      if (familyByKind !== envelope.event_type_family) {
        throw new StorageError(
          'ERR_EVENT_CORRUPT',
          `关联体支系 ${parsedLink.link_kind} 与信封事件族 ${envelope.event_type_family} 不匹配`,
        );
      }
      const reg = EVENT_REGISTRY[parsedLink.event_type];
      if (!reg) throw new StorageError('ERR_EVENT_CORRUPT', `关联体精确事件类型未登记: ${parsedLink.event_type}`);
      // created/updated 是跨域路由事件：登记静态 family=lifecycle，但工作空间/治理对象在投影时
      // 按 object_type 路由为 conversation/context/migration/governance；这类事件的族一致性
      // 已由上面的 link_kind→family 检查保证，静态登记族不参与比较，否则每次重载都误判。
      const routed = reg.inputSchema === 'routed';
      if (!routed && reg.family !== envelope.event_type_family) {
        throw new StorageError('ERR_EVENT_CORRUPT', '关联体精确事件类型的登记族与信封事件族不一致');
      }
    }
  }
  if (envelope.has_link_body !== (parsedLink !== null)) {
    throw new StorageError('ERR_EVENT_CORRUPT', '信封 has_link_body 与关联体实际存在性不一致');
  }
  // hardening-5 P0-2：无关联信封只可能是 family=export 的 exported/imported 纯审计标记；
  // 反过来 export 族永远无关联/内容体，携带关联体即伪造组合。lifecycle/governance/
  // conversation/context/candidate/migration/audit（含 body_redacted）一律必须带关联体。
  if (parsedLink === null) {
    if (!isLinklessAuditEnvelope(triple.envelope as MinimalEventEnvelope)) {
      throw new StorageError(
        'ERR_EVENT_CORRUPT',
        `无关联信封只允许 family=export 的 exported/imported 纯审计标记，事件 ${envelope.event_id} 不满足`,
      );
    }
  } else if (envelope.event_type_family === 'export') {
    throw new StorageError('ERR_EVENT_CORRUPT', 'family=export 为无关联纯审计信封，不得携带关联体');
  }

  // 内容体重解析
  let parsedBody: EventBody | null = null;
  if (triple.body !== null && triple.body !== undefined) {
    const r = EventBodySchema.safeParse(triple.body);
    if (!r.success) {
      throw new StorageError('ERR_EVENT_CORRUPT', `内容体不符合 EventBodySchema：${r.error.issues[0]?.message}`);
    }
    parsedBody = r.data;
    if (parsedBody.event_id !== envelope.event_id) {
      throw new StorageError('ERR_EVENT_CORRUPT', '内容体 event_id 与信封 event_id 不一致');
    }
  }
  if (envelope.has_content_body !== (parsedBody !== null)) {
    throw new StorageError('ERR_EVENT_CORRUPT', '信封 has_content_body 与内容体实际存在性不一致');
  }
}
