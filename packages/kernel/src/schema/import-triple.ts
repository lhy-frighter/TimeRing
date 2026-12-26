/**
 * v4 三层事件原生导入（D3a-2-hardening-2：三态内容体 + 去内联骨架版）。
 *
 * 评审否决的旧路线一：把 envelope+link+body "逆向拼回" 完整 LedgerEvent 再 appendEvent。
 * 那条路在语义上不成立——portable 缺内容体本属正常、对话/治理的关键结构在 LinkBody、
 * source_class 三分类无法无损回映五值 SourceEnum，最小信封也本就不保留全部旧信息。
 * 评审否决的旧路线二（hardening 一度采用）：tripleToInlineSkeleton 伪造"内联影子骨架"。
 * 它会强转 source_class、缺体伪造 payload:{}、把 redacted link 改写成一条新的
 * body_redacted 业务事件，且用 as unknown as LedgerEvent 绕过严格 Schema。hardening-2
 * 起三层导入只进三层存储 + ImportAlignmentStub 对齐存根，公共 LedgerEvent API 不可见。
 *
 * 本文件职责：
 *   1. validateImportTriplePackage：写入前对整包做严格校验（唯一性、引用闭合、
 *      has_* 与档位一致、redacted 不携带 payload/hash），违例一律 fail-closed；
 *   2. 内容体三态（present / redacted / omitted_by_export）在导入侧的正式落位：
 *      portable 缺 present 正文时生成**确定性 omitted 占位体**（不是 null、不是 redacted），
 *      保证"导入当次成功、销毁实例重启后三层一致性校验仍然通过"。
 */
import {
  MinimalEventEnvelopeSchema,
  EventLinkBodySchema,
  EventBodySchema,
  OmittedEventBodySchema,
  ImportAlignmentStubSchema,
  isLinklessAuditEnvelope,
  type EventTriple,
  type MinimalEventEnvelope,
  type EventLinkBody,
  type EventBody,
  type ImportAlignmentStub,
} from './event-layers';
import { deepEqual, sha256Text } from '../storage/receipt';
import { StorageError } from '../storage/errors';

/** 导出档位（kernel 从此处再导出，避免 schema→kernel 循环依赖） */
export type ExportMode = 'portable' | 'full_audit';

/* ═══════════════════════════════════════════════════════════════════════════
 * D4-0：导出包格式版本（export_format_version）的**唯一权威定义**。
 *
 * 为什么需要它：此前的 `schema_version` 同时承担两件互不相干的事——
 *  ① 内核数据模型版本（对象 Schema 演进）；
 *  ② 导出包结构版本（包字段布局演进）。
 * 两者演进节奏不同：对象可以新增可选字段而包布局不变，包也可以新增顶层字段
 * 而对象 Schema 不动。挤在一个字段里，未来任何一侧不兼容演进都无法独立表达，
 * 只能整体升版本，反过来又会让"数据模型没变却被迫拒绝旧包"。
 *
 * 因此 D4-0 解耦：保留 `schema_version` 原义（内核数据模型版本，当前恒 4），
 * 新增 `export_format_version` 表达包布局版本。
 *
 * 兼容判定是**导入侧唯一入口**，导出端与导入端共用本文件的常量与函数，
 * 任何同构副本都会漂移（同 D3b-6-0 closeout-3 的教训）。
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * 当前导出包格式版本。新增顶层字段且旧导入端无法安全忽略时递增。
 * 注意：递增本常量必须同时更新本文件的兼容判定与 M4-D4 方案的兼容表。
 *
 * v2（M4 步 4A）：新增知识命名空间三类对象（knowledge_unit / knowledge_collection /
 * knowledge_practice）。v1 包继续兼容导入；旧应用遇 v2 按 ERR_EXPORT_FORMAT_TOO_NEW
 * 拒绝，不得猜测降级为 v1。
 */
export const EXPORT_FORMAT_VERSION = 2;

/**
 * 引入 `export_format_version` 之前的包，其等效格式版本。
 *
 * 冻结口径（不可"缺字段就按最新版猜测"）：缺少该字段的包**一律**识别为
 * 这一历史格式。它必须完整通过既有的 v4/schema_version 校验后才可导入；
 * 本常量只表达"包布局属于第 1 代"，不代表"等同于当前最新版"。
 */
export const LEGACY_EXPORT_FORMAT_VERSION = 1;

/** 导出包格式版本字段名（单一字面量来源，避免各处拼写漂移） */
export const EXPORT_FORMAT_VERSION_FIELD = 'export_format_version';

/**
 * 兼容判定结果。
 * - `ok`：可导入；`formatVersion` 为归一后的格式版本（缺字段时为历史版本）
 * - `rejected`：明确拒绝，`code` 为稳定错误码，`reason` 为脱敏说明
 */
export type ExportFormatCompatResult =
  | { ok: true; formatVersion: number; source: 'explicit' | 'legacy_absent' }
  | { ok: false; code: string; reason: string };

/**
 * 导出包格式版本兼容判定（导入侧唯一入口）。
 *
 * 规则：
 *  ① **缺字段** ⇒ 识别为 LEGACY_EXPORT_FORMAT_VERSION（历史包），不是"按最新版"；
 *  ② **存在但类型不是整数**（字符串/浮点/null/对象/数组）⇒ 拒绝 ERR_EXPORT_FORMAT_INVALID；
 *  ③ **存在但小于 1**（0 或负数）⇒ 拒绝 ERR_EXPORT_FORMAT_INVALID；
 *  ④ **高于当前支持** ⇒ 拒绝 ERR_EXPORT_FORMAT_TOO_NEW（不猜测降级）；
 *  ⑤ 1..EXPORT_FORMAT_VERSION 区间内 ⇒ 接受，走既定处理；
 *
 * 刻意不接受"未来版本但字段看起来兼容就放行"——包的字段语义由格式版本定义，
 * 高版本可能改变了某个既有字段的含义，静默接受会把语义错误写进库。
 */
export function classifyExportFormatCompat(raw: unknown): ExportFormatCompatResult {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'ERR_IMPORT_INVALID', reason: '导入数据不是合法对象' };
  }
  const input = raw as Record<string, unknown>;
  const hasField = Object.prototype.hasOwnProperty.call(input, EXPORT_FORMAT_VERSION_FIELD);
  if (!hasField) {
    // ① 缺字段：历史包，冻结为第 1 代（后续仍要过 schema_version 与整包严格校验）
    return { ok: true, formatVersion: LEGACY_EXPORT_FORMAT_VERSION, source: 'legacy_absent' };
  }
  const value = input[EXPORT_FORMAT_VERSION_FIELD];
  // ② 类型：只接受整数（排除 true/false、浮点、字符串数字等）
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return {
      ok: false,
      code: 'ERR_EXPORT_FORMAT_INVALID',
      reason: '导出包格式版本必须是整数',
    };
  }
  // ③ 下界：0 与负数非法（历史包不带字段，不会出现 0）
  if (value < 1) {
    return {
      ok: false,
      code: 'ERR_EXPORT_FORMAT_INVALID',
      reason: '导出包格式版本必须 >= 1',
    };
  }
  // ④ 上界：未来版本拒绝，不猜降级
  if (value > EXPORT_FORMAT_VERSION) {
    return {
      ok: false,
      code: 'ERR_EXPORT_FORMAT_TOO_NEW',
      reason: '导出包格式版本高于当前支持（当前 ' + EXPORT_FORMAT_VERSION + '）',
    };
  }
  // ⑤ 已支持区间
  return { ok: true, formatVersion: value, source: 'explicit' };
}

/** omitted 占位内容体的来源 schema 版本标识 */
const OMITTED_BODY_SOURCE_VERSION = 'gp-import-omitted-v1';

/**
 * omitted 占位体确定性命名空间（固定 UUID，仅用于内部定位符派生；与 D3a-3 历史迁移
 * uuidv5 namespace 刻意不同，避免两条派生链碰撞）。
 */
const OMITTED_BODY_NAMESPACE = '6f1d8b34-9c2a-4e77-b2e5-4a91f6c0d321';

export interface ValidatedTriplePackage {
  /** 按来源 ledger_seq 升序排列的三层事件（目标 seq 由后端重新分配） */
  triples: EventTriple[];
  /** portable 合法省略、已生成 omitted_by_export 占位体的数量 */
  contentBodyOmitted: number;
  /** 包内携带的 redacted 墓碑体数量（portable 也必须携带，承载"不复活"语义） */
  redactedTombstones: number;
  /** ledger_seq 缺口数（报告用，不阻断：导入不要求与目标库序号连续） */
  seqGapCount: number;
}

function fail(message: string): never {
  throw new StorageError('ERR_IMPORT_INVALID', message);
}

/**
 * 由 event_id 确定性派生 omitted 占位体 body_id：同一包重复导入必得同一 id（幂等）。
 * 取 SHA-256（非 RFC4122 的 SHA-1）前 128 bit，按 UUID 形状设置 version=5/variant 位；
 * 它只是随机定位符，不是删除凭证、不是内容指纹（不保留原正文哈希）。
 */
export function deriveImportOmittedBodyId(eventId: string): string {
  const digest = sha256Text(`gp:omitted-body:${OMITTED_BODY_NAMESPACE}:${eventId}`);
  const h = digest.slice('sha256:'.length, 'sha256:'.length + 32);
  const p1 = h.slice(0, 8);
  const p2 = h.slice(8, 12);
  const p3 = '5' + h.slice(13, 16); // version nibble 固定为 5（name-based 形状）
  const variantByte = ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, '0');
  const p4 = variantByte + h.slice(18, 20);
  const p5 = h.slice(20, 32);
  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}

/** 为一条"声明有内容体但 portable 未携带"的信封生成正式 omitted 占位体 */
function createOmittedBody(env: MinimalEventEnvelope): EventBody {
  return OmittedEventBodySchema.parse({
    body_id: deriveImportOmittedBodyId(env.event_id),
    event_id: env.event_id,
    source_schema_version: OMITTED_BODY_SOURCE_VERSION,
    // created_at 取事件发生时间（确定性），不记录"导入时刻"这种易变值
    created_at: env.occurred_at,
    body_status: 'omitted_by_export',
    payload: null,
    content_sha256: null,
    omitted_by: 'portable_export' as const,
  });
}

/**
 * 整包严格校验 v4 event_triples。
 * @param raw event_triples 原值（不可信输入）
 * @param mode 导出档位：full_audit 缺声明存在的内容体阻断；portable 缺体合法生成占位
 */
export function validateImportTriplePackage(
  raw: unknown,
  mode: ExportMode | 'legacy',
): ValidatedTriplePackage {
  if (!raw || typeof raw !== 'object') fail('event_triples 必须是对象');
  const et = raw as Record<string, unknown>;
  if (!Array.isArray(et.envelopes)) fail('event_triples.envelopes 必须是数组');
  if (!Array.isArray(et.links)) fail('event_triples.links 必须是数组');

  // 1) 信封逐条严格解析 + event_id/ledger_seq 唯一
  const envelopes: MinimalEventEnvelope[] = [];
  const envelopeIds = new Set<string>();
  const seqs = new Set<number>();
  for (const item of et.envelopes) {
    const parsed = MinimalEventEnvelopeSchema.safeParse(item);
    if (!parsed.success) fail(`事件信封校验失败: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}`);
    if (envelopeIds.has(parsed.data.event_id)) fail(`event_id 重复: ${parsed.data.event_id}`);
    if (seqs.has(parsed.data.ledger_seq)) fail(`ledger_seq 重复: ${parsed.data.ledger_seq}`);
    envelopeIds.add(parsed.data.event_id);
    seqs.add(parsed.data.ledger_seq);
    envelopes.push(parsed.data);
  }

  // 2) 关联体逐条严格解析 + 唯一 + 必须引用存在的信封
  const links = new Map<string, EventLinkBody>();
  for (const item of et.links) {
    const parsed = EventLinkBodySchema.safeParse(item);
    if (!parsed.success) fail(`关联体校验失败: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}`);
    if (links.has(parsed.data.event_id)) fail(`同一事件出现多个关联体: ${parsed.data.event_id}`);
    if (!envelopeIds.has(parsed.data.event_id)) fail(`关联体引用了不存在的信封（孤儿 link）: ${parsed.data.event_id}`);
    links.set(parsed.data.event_id, parsed.data);
  }

  // 3) 内容体逐条严格解析 + body_id 唯一 + 每事件至多一个 + 引用闭合
  const bodies = new Map<string, EventBody>();
  const bodyByEvent = new Map<string, EventBody>();
  const bodyEventIds = new Set<string>();
  if (et.bodies !== undefined && !Array.isArray(et.bodies)) fail('event_triples.bodies 必须是数组');
  const rawBodies = Array.isArray(et.bodies) ? et.bodies : [];
  for (const item of rawBodies) {
    const parsed = EventBodySchema.safeParse(item);
    if (!parsed.success) fail(`内容体校验失败: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}`);
    if (bodies.has(parsed.data.body_id)) fail(`body_id 重复: ${parsed.data.body_id}`);
    if (!envelopeIds.has(parsed.data.event_id)) fail(`内容体引用了不存在的信封（孤儿 body）: ${parsed.data.event_id}`);
    if (bodyEventIds.has(parsed.data.event_id)) fail(`同一事件出现多个内容体: ${parsed.data.event_id}`);
    if (parsed.data.body_status === 'redacted' && (parsed.data.payload !== null || parsed.data.content_sha256 !== null)) {
      fail('redacted 内容体不得携带 payload 或内容哈希');
    }
    bodies.set(parsed.data.body_id, parsed.data);
    bodyEventIds.add(parsed.data.event_id);
    bodyByEvent.set(parsed.data.event_id, parsed.data);
  }

  // 4) has_* 标记与实体存在性、档位逐信封闭合；portable 缺体生成正式 omitted 占位
  let contentBodyOmitted = 0;
  let redactedTombstones = 0;
  for (const env of envelopes) {
    const hasLink = links.has(env.event_id);
    if (env.has_link_body !== hasLink) {
      fail(`信封 ${env.event_id} 的 has_link_body=${env.has_link_body} 与关联体实际存在性不一致`);
    }
    // hardening-5 P0-2：无关联信封只允许 family=export 的 exported/imported 纯审计标记，
    // 且 safe 类型/audit_metadata 必须匹配；反过来 export 族永远不得携带关联体。
    // 给 lifecycle/governance/conversation 等伪造 has_link_body=false、或构造 export 族与
    // safe 类型/audit 元数据不匹配的组合，整包 fail-closed。
    if (!hasLink) {
      if (!isLinklessAuditEnvelope(env)) {
        fail(
          `信封 ${env.event_id} 无关联体，但不是 family=export 的 exported/imported 纯审计标记` +
            '（伪造 has_link_body=false，或 safe 类型/audit_metadata 不匹配）',
        );
      }
    } else if (env.event_type_family === 'export') {
      fail(`信封 ${env.event_id} family=export 为无关联纯审计标记，不得携带关联体`);
    }
    const packaged = bodyByEvent.get(env.event_id) ?? null;
    if (env.has_content_body) {
      if (packaged) {
        if (packaged.body_status === 'redacted') redactedTombstones += 1;
        if (packaged.body_status === 'omitted_by_export') contentBodyOmitted += 1;
      } else if (mode === 'full_audit') {
        fail(`full_audit 缺失信封声明存在的内容体: ${env.event_id}`);
      } else {
        // portable：present 正文被有意省略 → 落正式 omitted 占位（非 null、非 redacted）
        bodyByEvent.set(env.event_id, createOmittedBody(env));
        contentBodyOmitted += 1;
      }
    } else if (packaged) {
      fail(`信封 ${env.event_id} 声明无内容体却携带了 body（组合非法）`);
    }
  }

  // 5) ledger_seq 缺口报告（不阻断；按 min..max 连续性计数）
  let seqGapCount = 0;
  if (seqs.size > 1) {
    const ordered = [...seqs].sort((a, b) => a - b);
    for (let i = 1; i < ordered.length; i += 1) {
      if (ordered[i] !== ordered[i - 1] + 1) seqGapCount += 1;
    }
  }

  const orderedEnvelopes = [...envelopes].sort((a, b) => a.ledger_seq - b.ledger_seq);
  const triples: EventTriple[] = orderedEnvelopes.map((envelope) => ({
    envelope,
    link: links.get(envelope.event_id) ?? null,
    body: bodyByEvent.get(envelope.event_id) ?? null,
  }));

  return { triples, contentBodyOmitted, redactedTombstones, seqGapCount };
}

/**
 * 由已分配目标 seq 的信封生成导入对齐存根（D3a-2-hardening-2 P0-2/P0-4）。
 * @param targetEnvelope 已重写 ledger_seq 为目标账本序号的信封
 * @param sourceSeq 来源包中的原始 ledger_seq（只存于存根，永不参与目标冲突比较）
 */
export function createImportAlignmentStub(
  targetEnvelope: MinimalEventEnvelope,
  sourceSeq: number,
): ImportAlignmentStub {
  return ImportAlignmentStubSchema.parse({
    event_id: targetEnvelope.event_id,
    ledger_seq: targetEnvelope.ledger_seq,
    source_ledger_seq: sourceSeq,
    event_type_family: targetEnvelope.event_type_family,
    event_type_envelope_safe: targetEnvelope.event_type_envelope_safe,
    occurred_at: targetEnvelope.occurred_at,
    actor_class: targetEnvelope.actor_class,
    source_class: targetEnvelope.source_class,
    origin: 'v4_import' as const,
  });
}

/** 信封内容比较：ledger_seq 是目标库重分配的序号，重复导入判定必须忽略它 */
export function envelopeContentEqual(a: MinimalEventEnvelope, b: MinimalEventEnvelope): boolean {
  const { ledger_seq: _sa, ...ra } = a;
  const { ledger_seq: _sb, ...rb } = b;
  return deepEqual(ra, rb);
}

/**
 * 三层内容比较（忽略目标 ledger_seq）：同 event_id 且信封（除 seq）/关联体/内容体
 * 全部一致才算"同一事件重复导入"；任一不同即真冲突，由调用方整批拒绝。
 */
export function tripleContentEqual(a: EventTriple, b: EventTriple): boolean {
  if (!envelopeContentEqual(a.envelope, b.envelope)) return false;
  return deepEqual(a.link, b.link) && deepEqual(a.body, b.body);
}

/* ------------------------------------------------------------------ */
/* D3a-2-boundary-closeout P0-2：内容体三态转换状态机                    */
/* ------------------------------------------------------------------ */

/**
 * 内容体三态（present / redacted / omitted_by_export）在"同 event_id 重复导入"时的
 * 唯一合法转换判定。Kernel 预检与三后端 commitImportBatch 共用同一结论，不允许各写一套。
 *
 * 冻结规则（boundary-closeout 评审 P0-2）：
 * - present+present / omitted+omitted / redacted+redacted 且内容相同 → idempotent（幂等跳过）；
 * - omitted → present：允许"内容补全"（同源 full_audit 补回 portable 省略的正文），
 *   前提是信封（除 seq）与关联体一致；同一原子事务替换 omitted 占位，不追加第二条信封；
 * - redacted → present / redacted → omitted：永久拒绝（已擦除内容不得被备份/full_audit 复活）；
 * - present → omitted：信封（除 seq）与关联体一致时幂等跳过，绝不用 portable 包把本地 present 降级；
 *   任一层被篡改则 ERR_ID_CONFLICT（final-invariant-fix P0-1：省略正文不等于允许改写信封/关联体）；
 * - present → redacted / omitted → redacted：导入路径不执行擦除（留给 D3b 擦除协调器），拒绝；
 * - 同态但内容不同、或信封/关联体不一致的"补全"：ERR_ID_CONFLICT。
 */
export type BodyTransitionKind =
  | 'idempotent'
  | 'restore'
  | 'skip_downgrade'
  | 'reject_redacted_revival'
  | 'reject_redaction_by_import'
  | 'conflict';

export interface BodyTransitionInput {
  /** 目标库既有内容体（可能为 null：信封声明无内容体） */
  existingBody: EventBody | null;
  /** 本次导入携带的内容体（portable 省略时为 omitted 占位，不会是 null 之外的缺失） */
  incomingBody: EventBody | null;
  /** 信封除 ledger_seq 外是否一致 */
  envelopeEqual: boolean;
  /** 关联体是否一致 */
  linkEqual: boolean;
}

export interface BodyTransition {
  kind: BodyTransitionKind;
  /** conflict/reject 时的稳定说明（供错误消息引用，不含正文） */
  reason: string;
}

function transition(kind: BodyTransitionKind, reason: string): BodyTransition {
  return { kind, reason };
}

export function classifyBodyTransition(input: BodyTransitionInput): BodyTransition {
  const { existingBody, incomingBody, envelopeEqual, linkEqual } = input;
  // 两边都无内容体：信封/关联体也一致才幂等，否则仍是真冲突
  if (existingBody === null && incomingBody === null) {
    return envelopeEqual && linkEqual
      ? transition('idempotent', '双方均无内容体且信封/关联体一致')
      : transition('conflict', '双方均无内容体但信封或关联体不一致');
  }
  // 任一方为 null 而另一方非 null：信封 has_content_body 必然不一致（真冲突）
  if (existingBody === null || incomingBody === null) {
    return transition('conflict', '内容体存在性与信封声明不一致');
  }
  // 三层完全一致才幂等（仅内容体相同、信封/关联体不同不算幂等）
  if (envelopeEqual && linkEqual && deepEqual(existingBody, incomingBody)) {
    return transition('idempotent', '三层内容完全一致');
  }
  const existingStatus = existingBody.body_status;
  const incomingStatus = incomingBody.body_status;

  if (existingStatus === 'omitted_by_export' && incomingStatus === 'present') {
    if (!envelopeEqual) return transition('conflict', 'omitted→present 补全要求信封（除 seq）一致');
    if (!linkEqual) return transition('conflict', 'omitted→present 补全要求关联体一致');
    return transition('restore', '同源 full_audit 补回 portable 省略的正文');
  }
  if (existingStatus === 'redacted' && (incomingStatus === 'present' || incomingStatus === 'omitted_by_export')) {
    return transition('reject_redacted_revival', '内容体已被擦除（redacted），禁止通过导入复活或改写为占位');
  }
  if (existingStatus === 'present' && incomingStatus === 'omitted_by_export') {
    // final-invariant-fix P0-1：省略正文不代表可以同时改写信封/关联体；
    // 只有三层其余部分一致才允许静默跳过，否则按真冲突整包拒绝。
    if (!envelopeEqual) return transition('conflict', 'present→omitted 跳过要求信封（除 seq）一致');
    if (!linkEqual) return transition('conflict', 'present→omitted 跳过要求关联体一致');
    return transition('skip_downgrade', '本地为 present，portable 省略包不得降级，按幂等跳过');
  }
  if (incomingStatus === 'redacted' && existingStatus !== 'redacted') {
    return transition('reject_redaction_by_import', '导入路径不执行擦除，present/omitted→redacted 留给 D3b 擦除协调器');
  }
  // 同态异内容（present≠present / omitted≠omitted）等其余一切差异：真冲突
  return transition(
    'conflict',
    `内容体状态 ${existingStatus}→${incomingStatus} 且内容不一致，拒绝静默合并`,
  );
}
