/**
 * D3b-3 §8.1 quarantine 结算的 kernel 立法（补 3-3-3 切片，此前只签了设计未落地）。
 *
 * 为什么必须是"计划 + 双承诺"而不是"执行时现算"：
 *  - 隔离区是一份**密封**文件，密封含随机性（每次 seal 结果不同），所以执行前无法预算
 *    最终文件 SHA——这是 P0-4 的原话。解法是拆两承诺：
 *      · records_commitment（prepare：全部记录规范化明文哈希）= 前像身份；
 *      · expected_after_records_commitment（prepare：按冻结 locator 过滤后的规范化明文
 *        记录哈希）= 终态身份，与 AEAD 随机性无关；
 *    执行期再把**实际密封文件**的 SHA 记进 stage8 result（quarantine_file_sha256）。
 *  - 冻结 per-locator disposition（retain / delete_record / delete_whole）后，执行期不得
 *    "现场看情况"：现场与冻结不一致 = 漂移，阶段不封位。
 *
 * 冻结计划进入 execution 承诺（ErasureExecutionPlanSchema.quarantine_plan），因此
 * 任何"执行期改主意"都会让 plan_body_commitment 对不上——这是本模块存在的意义。
 *
 * 无独立 DEK：整包删除就是物理删除 quarantine.json，不谎称密钥吊销（设计 §8.1 末条）。
 */

import { z } from 'zod';
import { StorageError } from '../storage/errors';
import { canonicalJson } from '../storage/receipt';

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const NonNegInt = z.number().int().nonnegative();
const Iso = z.string().datetime();

/** 冻结 locator 的处置三态（设计 §8.1 per-locator disposition） */
export const ErasureQuarantineDispositionEnum = z.enum([
  'retain', // 保留：不属本次范围
  'delete_record', // 删除该条记录（子集路径）
  'delete_whole', // 整包删除（全部记录均在范围证明，或 hard_delete）
]);
export type ErasureQuarantineDisposition = z.infer<typeof ErasureQuarantineDispositionEnum>;

/** 冻结 locator：与 PlanBody.quarantine_locators 的 {kind, ref} 同形，逐条带处置 */
export const ErasureQuarantineFrozenLocatorSchema = z
  .object({
    kind: z.string().min(1).max(80),
    ref: z.string().min(1).max(260),
    disposition: ErasureQuarantineDispositionEnum,
    /** delete_record 时必须给出将被删除的记录 ID 之一（retain/delete_whole 可空） */
    record_id: z.string().min(1).max(160).optional(),
  })
  .strict()
  .superRefine((l, ctx) => {
    if (l.disposition === 'delete_record' && !l.record_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'disposition=delete_record 必须携带 record_id（不得靠顺序或内容猜测删除哪条）',
      });
    }
  });

/**
 * quarantine_plan（完整前后像）。与 archive_plan 同样 .optional()：已封板的 D3b-2 PlanBody
 * 没有这个键，往返不得新增键；但**执行期**强制要求它在场（阶段 8 fail-closed）。
 */
export const ErasureQuarantinePlanSchema = z
  .object({
    /**
     * 隔离区是否真实存在。false = 扫描器证明该组从未建立（未迁移的自用库）。
     * 这一支不谎称"删除了什么"：stage8 结果以 group_absent 记 absence 终态，
     * 与"删掉了整包"（whole_deleted）严格区分。
     */
    group_present: z.boolean(),
    /** 开封前 quarantine.json 的文件 SHA（仅前像，不是承诺终态）；group_present=false 时为全零 */
    quarantine_before_file_sha256: Hex64,
    /** 前像记录条数（开封时的条数，不是终态） */
    record_total: NonNegInt,
    /** 过滤后应剩条数（终态；whole_delete 恒为 0） */
    record_count_after: NonNegInt,
    /** 全部记录规范化明文哈希（前像承诺） */
    records_commitment: Hex64,
    /** 按冻结处置过滤后的规范化明文哈希（终态承诺，与密封随机性无关） */
    expected_after_records_commitment: Hex64,
    locators: z.array(ErasureQuarantineFrozenLocatorSchema).max(1000),
    /** 整包删除：物理删除 quarantine.json，记录数必须为 0 且全部 locator=delete_whole */
    whole_delete: z.boolean(),
    /** 整包删除的确定性 absence marker（重放必得同值，不掺时间戳） */
    absence_marker: Hex64.optional(),
  })
  .strict()
  .superRefine((plan, ctx) => {
    const ZERO_SHA = '0'.repeat(64);
    if (!plan.group_present) {
      if (plan.record_total !== 0 || plan.locators.length !== 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'group_present=false 要求 record_total=0 且 locators 为空',
        });
      }
      if (plan.quarantine_before_file_sha256 !== ZERO_SHA) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'group_present=false 要求 before SHA 为全零（无前像可承诺）',
        });
      }
      if (!plan.absence_marker) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'group_present=false 仍需确定性 absence marker 作为终态凭据',
        });
      }
      return;
    }
    if (plan.quarantine_before_file_sha256 === ZERO_SHA) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'group_present=true 必须冻结真实前像 SHA（全零表示无前像，属自相矛盾）',
      });
    }
    if (plan.whole_delete) {
      if (plan.record_count_after !== 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'whole_delete=true 要求 record_count_after=0（仍有范围外记录即不得整包删除）',
        });
      }
      if (!plan.absence_marker) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'whole_delete=true 必须携带确定性 absence_marker',
        });
      }
      if (plan.locators.some((l) => l.disposition === 'retain')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'whole_delete=true 时不允许 retain locator（存在范围外记录即不得整包删除）',
        });
      }
    } else if (plan.locators.some((l) => l.disposition === 'delete_whole')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '存在 delete_whole locator 时必须 whole_delete=true（整包删除只能整体进行）',
      });
    }
  });
export type ErasureQuarantinePlan = z.infer<typeof ErasureQuarantinePlanSchema>;

/* ------------------------------- 规范化承诺 ------------------------------- */

/**
 * 单条记录的规范投影（hardening-2 P0-4）：**覆盖全部持久字段，含 payload 正文**。
 *
 * 上一版刻意排除 payload/note/at，理由是"承诺只回答这条记录还在不在"。那是错的：
 * 隔离区存的就是被隔离的原始片段（可能含明文正文）；承诺不覆盖它，"同 ID 不同正文"
 * 的替换就不会改变 commitment，恢复路径便会把被篡改的正文当成合法终态采用。
 *
 * 投影规则：
 *  - 键序固定（quarantine_id / migration_id / reason / source_key / source_record_id /
 *    note / payload / created_at），缺失一律显式 null，不靠"键是否存在"区分；
 *  - payload 等任意嵌套值走 canonicalJson（递归键排序、剔除 undefined），杜绝
 *    "同内容不同键序"骗过承诺；
 *  - 未列出的字段一律视为非法——否则"新增字段不进承诺"会成为沉默的漏洞。
 */
const QUARANTINE_RECORD_KEYS = [
  'quarantine_id',
  'migration_id',
  'reason',
  'source_key',
  'source_record_id',
  'note',
  'payload',
  'created_at',
  /**
   * hardening-4 P0-3：密封期写入的可信归属标签（{status, embedded_ids}）。
   * 迁移代码在隔离时刻能完整扫描片段，它对"这段正文里有哪些目标身份"的判断是
   * 唯一可信来源；没有这个标签的记录，事后任何扫描都无法自证没有漏——一律 unknown。
   */
  'attribution',
] as const;

export function canonicalQuarantineRecord(record: Record<string, unknown>): string {
  for (const k of Object.keys(record)) {
    if (!(QUARANTINE_RECORD_KEYS as readonly string[]).includes(k)) {
      throw new StorageError(
        'ERR_ERASURE_EVIDENCE_MISMATCH',
        `隔离记录含未纳入承诺的字段：${k}（承诺必须覆盖全部持久字段）`,
      );
    }
  }
  const projected: Record<string, unknown> = {};
  for (const k of QUARANTINE_RECORD_KEYS) projected[k] = record[k] ?? null;
  return canonicalJson(projected);
}

/** 全部记录规范化明文哈希（顺序=输入顺序；prepare 与执行期必须同序比较） */
function asStringOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

export function computeQuarantineRecordsCommitment(
  records: readonly Record<string, unknown>[],
  sha256: (text: string) => string,
): string {
  return sha256(records.map((r) => canonicalQuarantineRecord(r)).join('\n'));
}

/* -------------------------------- 联合验收 -------------------------------- */

/**
 * 执行期唯一联合验收入口（仿 acceptArchiveSettlement 的定位）：
 * 输入必须是**从验证后 PlanBody 提取**的 plan + 开封后的现场 records，
 * 输出是"应该删哪些记录 / 期望终态承诺"，执行器不得自行决定删什么。
 *
 * 现场与冻结计划不一致（多/缺/替换）→ ERR_ERASURE_SCOPE_DRIFT，阶段不封位。
 */
export function acceptQuarantineSettlement(input: {
  plan: ErasureQuarantinePlan;
  /** 开封后的现场记录（明文，顺序即文件内顺序） */
  liveRecords: readonly Record<string, unknown>[];
  beforeFileSha256: string;
  sha256: (text: string) => string;
}): {
  mode: 'delete_whole' | 'reseal_filtered' | 'noop' | 'absent';
  deleteRecordIds: string[];
  keptRecords: Record<string, unknown>[];
  expectedAfterCommitment: string;
  absenceMarker?: string;
} {
  const { plan, liveRecords, beforeFileSha256, sha256 } = input;
  const parsed = ErasureQuarantinePlanSchema.parse(plan);

  // ── 隔离区不存在：现场也必须不存在，否则是漂移（有人在我们扫描后建了组）──
  if (!parsed.group_present) {
    if (liveRecords !== null) {
      throw new StorageError(
        'ERR_ERASURE_SCOPE_DRIFT',
        'quarantine 冻结为不存在，但现场出现了正式文件：拒绝结算',
      );
    }
    return {
      mode: 'absent',
      deleteRecordIds: [],
      keptRecords: [],
      expectedAfterCommitment: parsed.expected_after_records_commitment,
      absenceMarker: parsed.absence_marker,
    };
  }

  // ── 前像 CAS：开封前文件 SHA 必须逐字等于冻结值（否则期间有人动过隔离区）──
  if (parsed.quarantine_before_file_sha256 !== beforeFileSha256) {
    throw new StorageError(
      'ERR_ERASURE_SCOPE_DRIFT',
      'quarantine 前像漂移：开封文件 SHA 与冻结计划不符，拒绝结算',
    );
  }
  // ── 记录条数 + 全量承诺双核（前像身份）──
  if (parsed.record_total !== liveRecords.length) {
    throw new StorageError(
      'ERR_ERASURE_SCOPE_DRIFT',
      `quarantine 记录数漂移：冻结 ${parsed.record_total} / 现场 ${liveRecords.length}`,
    );
  }
  const liveCommitment = computeQuarantineRecordsCommitment(liveRecords, sha256);
  if (liveCommitment !== parsed.records_commitment) {
    throw new StorageError(
      'ERR_ERASURE_EVIDENCE_MISMATCH',
      'quarantine 记录前像承诺不符（增/删/替换过记录），拒绝结算',
    );
  }

  // ── 逐 locator 解析被删记录 ID，并核对该 ID 确在冻结列表中 ──
  const deleteIds = new Set<string>();
  for (const l of parsed.locators) {
    if (l.disposition === 'delete_record') {
      const id = l.record_id as string;
      if (!liveRecords.some((r) => asStringOrNull(r.quarantine_id) === id)) {
        throw new StorageError(
          'ERR_ERASURE_SCOPE_DRIFT',
          'quarantine 冻结 locator 指向的记录不在场：' + id,
        );
      }
      deleteIds.add(id);
    }
  }

  // whole_delete：整包删除语义下全部 live 记录都进删除集（与 buildQuarantinePlan 的
  // kept=[] 同口径）——delete_whole locator 不携带 record_id，只认 delete_record 会让
  // 执行端核对把整包删除误判为"locator 覆盖不全"。
  const keptRecords = parsed.whole_delete
    ? []
    : liveRecords.filter(
        (r) => !deleteIds.has(asStringOrNull(r.quarantine_id) ?? ''),
      );
  const expectedAfterCommitment = computeQuarantineRecordsCommitment(keptRecords, sha256);
  if (expectedAfterCommitment !== parsed.expected_after_records_commitment) {
    throw new StorageError(
      'ERR_ERASURE_EVIDENCE_MISMATCH',
      'quarantine 过滤结果与冻结 expected_after_records_commitment 不符（locator 覆盖不全或有漏网）',
    );
  }

  if (parsed.whole_delete) {
    if (keptRecords.length !== 0) {
      throw new StorageError(
        'ERR_ERASURE_GROUP_UNAVAILABLE',
        'whole_delete 计划下仍有范围外记录残留：不得整包删除',
      );
    }
    return {
      mode: 'delete_whole',
      deleteRecordIds: [...deleteIds],
      keptRecords: [],
      expectedAfterCommitment,
      absenceMarker: parsed.absence_marker,
    };
  }
  return {
    mode: deleteIds.size === 0 ? 'noop' : 'reseal_filtered',
    deleteRecordIds: [...deleteIds],
    keptRecords,
    expectedAfterCommitment,
  };
}

/* --------------------------- 执行后终态核验（commit-forward） --------------------------- */

/**
 * stage8 封位前的终态核验：把"实际密封文件"作为唯一权威，重算 records commitment
 * 判定是否已收敛（设计 §8.1 执行第 4 步）。**不得**重新随机密封来"再确认一次"——
 * 那会产生身份漂移，等于把一次崩溃变成两次不同的治理事实。
 */
export function verifyQuarantineConverged(input: {
  plan: ErasureQuarantinePlan;
  liveRecords: readonly Record<string, unknown>[];
  sha256: (text: string) => string;
}): { converged: true; fileSha256ExpectedFromPlan: boolean } | { converged: false; reason: string } {
  const parsed = ErasureQuarantinePlanSchema.parse(input.plan);
  if (parsed.whole_delete) {
    // 整包删除的终态由"文件确已不存在"证明，由调用方以文件系统事实核；此处只核承诺可解析
    return { converged: true, fileSha256ExpectedFromPlan: true };
  }
  const after = computeQuarantineRecordsCommitment(input.liveRecords, input.sha256);
  if (after !== parsed.expected_after_records_commitment) {
    return { converged: false, reason: 'after records commitment 不符：正式文件不是本次过滤产物' };
  }
  return { converged: true, fileSha256ExpectedFromPlan: true };
}

/** stage8 结果的 absence 标记（整包删除终态凭据；确定性派生，重放必得同值） */
export function computeQuarantineAbsenceMarker(
  requestId: string,
  sha256: (text: string) => string,
): string {
  return sha256('gp-quarantine-absence-v1|' + requestId);
}

/** stage8 计划的确定性构造（prepare 期唯一入口；执行器不得自行拼装） */
export function buildQuarantinePlan(input: {
  groupPresent: boolean;
  beforeFileSha256: string;
  liveRecords: readonly Record<string, unknown>[];
  locators: readonly { kind: string; ref: string }[];
  /** 归属判定：给定 locator 与记录，返回处置三态与（delete_record 时）record_id */
  classify: (locator: { kind: string; ref: string }) => {
    disposition: ErasureQuarantineDisposition;
    recordId?: string;
  };
  requestId: string;
  sha256: (text: string) => string;
}): ErasureQuarantinePlan {
  const frozen = input.locators.map((l) => {
    const c = input.classify(l);
    return {
      kind: l.kind,
      ref: l.ref,
      disposition: c.disposition,
      ...(c.recordId ? { record_id: c.recordId } : {}),
    };
  });
  const wholeDelete = input.liveRecords.length > 0
    && frozen.length > 0
    && frozen.every((l) => l.disposition === 'delete_whole');
  const deleteIds = new Set(
    frozen.filter((l) => l.disposition === 'delete_record' && l.record_id).map((l) => l.record_id as string),
  );
  // whole_delete 语义：整包删除时全部 live 记录都进删除集——hard 分支的 classify 产出
  // {disposition:'delete_whole'}（不带 record_id，语义=全部），此前只把 delete_record 的
  // record_id 计入 deleteIds，导致 kept=全部、record_count_after≠0，与 refine 的
  // whole_delete=true 要求 record_count_after=0 自相冲突，hard-present whole-delete
  // 在规划端永久不可达（D2CP 已证生产缺口，本修复使其可达）。
  const kept = wholeDelete
    ? []
    : input.liveRecords.filter(
        (r) => !deleteIds.has(asStringOrNull(r.quarantine_id) ?? ''),
      );
  if (!input.groupPresent) {
    // 隔离区不存在：冻结"无前像 + 确定性 absence marker"，locators 必空
    return ErasureQuarantinePlanSchema.parse({
      group_present: false,
      quarantine_before_file_sha256: '0'.repeat(64),
      record_total: 0,
      record_count_after: 0,
      records_commitment: computeQuarantineRecordsCommitment([], input.sha256),
      expected_after_records_commitment: computeQuarantineRecordsCommitment([], input.sha256),
      locators: [],
      whole_delete: true,
      absence_marker: computeQuarantineAbsenceMarker(input.requestId, input.sha256),
    });
  }
  return ErasureQuarantinePlanSchema.parse({
    group_present: true,
    quarantine_before_file_sha256: input.beforeFileSha256,
    record_total: input.liveRecords.length,
    record_count_after: kept.length,
    records_commitment: computeQuarantineRecordsCommitment(input.liveRecords, input.sha256),
    expected_after_records_commitment: computeQuarantineRecordsCommitment(kept, input.sha256),
    locators: frozen,
    whole_delete: wholeDelete,
    ...(wholeDelete
      ? { absence_marker: computeQuarantineAbsenceMarker(input.requestId, input.sha256) }
      : {}),
  });
}

/** 计划时刻戳载体（无 Iso 字段时由执行器补；此处仅导出类型别名供 stage 结果引用） */
export const QuarantineSettlementAtSchema = Iso;
