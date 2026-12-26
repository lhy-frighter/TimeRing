/**
 * M3·D4-1h（hardening）：导入包的**权威包级识别**。
 *
 * 为什么必须有这一层：此前 `preflightImport` 只用
 * `typeof schema_version === 'number' && schema_version >= 4` 决定走 v4，
 * 其余输入全部落到 legacy 分支。实测后果（已用探针验证）：
 *  - `{}` 与 `[]` 能通过校验，得到"全零成功预览"——用户看到 0 条，
 *    以为导入了一个空包，实际是**输入根本没被识别**；
 *  - `schema_version: "4"` 落到 legacy，`event_triples` 被静默忽略；
 *  - `schema_version: 4.5` / `99` 进入 v4 分支，但缺少模型版本上界拒绝。
 *
 * `export_format_version` 校验（D4-0）只覆盖**包布局**版本，
 * 不能替代**模型版本**与**包结构**校验。两者职责不同，都必须存在。
 *
 * 本模块只做"这是什么包"的判定，不做内容解析；解析仍由 preflight 负责。
 * 预览与执行共用同一判定（都在 preflightImport 入口调用）。
 */

import { StorageError } from '../storage/errors';

/** 当前内核数据模型版本（导出恒写此值） */
export const IMPORT_MODEL_VERSION_CURRENT = 4;

/**
 * 支持导入的模型版本区间（含端点）。
 *
 * - v1–v3：历史内联格式（`event_ledger` + `raw_materials`），仅导入兼容；
 * - v4：三层事件 + 三分区对象 + 候选权威桶。
 *
 * 上界固定为当前版本：**未来版本一律拒绝**。原因与 D4-0 的格式版本同理——
 * 高版本可能改变字段语义，静默接受会把语义错误写进库。
 */
export const IMPORT_MODEL_VERSION_MIN = 1;
export const IMPORT_MODEL_VERSION_MAX = IMPORT_MODEL_VERSION_CURRENT;

/** 包形态（决定后续走哪条解析路径） */
export type ImportPackageShape = 'legacy_inline' | 'v4_triples';

export interface ImportPackageIdentity {
  /** 归一后的模型版本（整数，已确认在支持区间内） */
  modelVersion: number;
  /** 包形态 */
  shape: ImportPackageShape;
  /** 声明所在的原始字段值（用于诊断与摘要，不参与语义判定） */
  declaredSchemaVersion: number;
}

function fail(code: string, message: string): never {
  throw new StorageError(code as never, message);
}

/** 判断是否为「非数组的普通对象」 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 判定导入包的模型版本与形态（**唯一入口**）。
 *
 * 判定规则（全部显式，不留"未知即 legacy"的兜底）：
 *
 * 1) `schema_version` **必须存在且为整数**：
 *    - 缺失 / 非数字 / 非整数（含 `"4"`、`4.5`、`null`）⇒ `ERR_IMPORT_SCHEMA_INVALID`；
 *    - `< 1` 或 `> 当前版本` ⇒ `ERR_IMPORT_SCHEMA_UNSUPPORTED`。
 * 2) 按版本确定形态：
 *    - `>= 4` ⇒ `v4_triples`，要求 `event_triples` 为非数组对象；
 *    - `1..3` ⇒ `legacy_inline`，要求历史字段形状（见下）。
 * 3) 包本身必须是**非数组普通对象**：
 *    - `{}`、`[]`、`null`、字符串、数字 ⇒ `ERR_IMPORT_PACKAGE_INVALID`。
 * 4) 历史包必须有**可识别的内容**：
 *    至少存在 `growth_records` / `workspace_records` / `governance_records` /
 *    `raw_materials` / `event_ledger` / `proposals` 之一，否则视为"空到无法识别"
 *    ⇒ `ERR_IMPORT_PACKAGE_INVALID`（不允许空对象伪装成"导入 0 条"）。
 *
 * 注意：本函数**不**校验各桶内部元素是否合法（那是 preflight 的职责），
 * 只保证"这个包声明了什么、应当按哪条路径解析"是确定的。
 */
export function identifyImportPackage(raw: unknown): ImportPackageIdentity {
  // 3) 顶层形状
  if (!isPlainObject(raw)) {
    fail('ERR_IMPORT_PACKAGE_INVALID', '导入内容必须是 JSON 对象（不能是数组或标量）');
  }
  const input = raw as Record<string, unknown>;

  // 1) 模型版本：存在性 + 类型 + 区间，逐项显式判定
  const hasField = Object.prototype.hasOwnProperty.call(input, 'schema_version');
  if (!hasField) {
    fail('ERR_IMPORT_SCHEMA_INVALID', '缺少 schema_version（无法确定包的数据模型版本）');
  }
  const declared = input.schema_version;
  if (typeof declared !== 'number' || !Number.isInteger(declared)) {
    fail('ERR_IMPORT_SCHEMA_INVALID', 'schema_version 必须是整数');
  }
  if (declared < IMPORT_MODEL_VERSION_MIN) {
    fail('ERR_IMPORT_SCHEMA_UNSUPPORTED',
      'schema_version 低于支持范围（最低 ' + IMPORT_MODEL_VERSION_MIN + '）');
  }
  if (declared > IMPORT_MODEL_VERSION_MAX) {
    fail('ERR_IMPORT_SCHEMA_UNSUPPORTED',
      'schema_version 高于当前支持的模型版本（当前 ' + IMPORT_MODEL_VERSION_MAX + '）');
  }

  // 2) 形态判定 + 该形态的必需结构
  if (declared >= 4) {
    const et = input.event_triples;
    if (!isPlainObject(et)) {
      fail('ERR_IMPORT_PACKAGE_INVALID', 'v4 包必须携带 event_triples 对象');
    }
    return { modelVersion: declared, shape: 'v4_triples', declaredSchemaVersion: declared };
  }

  // legacy（v1–v3）：必须有可识别内容，禁止空对象伪装
  const legacyBuckets = [
    'growth_records', 'workspace_records', 'governance_records',
    'raw_materials', 'event_ledger', 'proposals',
  ];
  const present = legacyBuckets.filter((k) => Object.prototype.hasOwnProperty.call(input, k));
  if (present.length === 0) {
    fail('ERR_IMPORT_PACKAGE_INVALID',
      '历史包缺少可识别内容（至少需要 growth_records / workspace_records / '
      + 'governance_records / raw_materials / event_ledger / proposals 之一）');
  }
  return { modelVersion: declared, shape: 'legacy_inline', declaredSchemaVersion: declared };
}
