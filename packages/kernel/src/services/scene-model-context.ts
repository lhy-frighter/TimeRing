/**
 * scene-model-context — P13 场景级个人认识（model）授权复核与上下文摘要（纯函数，零 IO、零写入）。
 *
 * 依据 docs/PERSONAL-MODEL-CONTRACT.md §2/§5：
 * - 场景绑定的每条 model 授权，在预览与启动的 plan 阶段从**当前权威**重读核验
 *   （不信任实例里存的版本快照）；被取代 / 版本漂移 / 关键证据失效即稳定码失败。
 * - 适用范围（scope）与本次运行条件不匹配时**跳过该条**（条件不适用），不拒绝运行。
 * - 通过则产出可核对摘要（不含正文），预览与回执用同一函数计算、逐字一致。
 * - 未在该场景授权的 model（跨场景继承）一律拒绝。
 *
 * 本模块不读盘、不联网、不写库；调用方把已读到的权威对象传入。
 */
import { z } from 'zod';

/**
 * 场景 model 授权绑定（进 SceneInstanceSchema）。
 *
 * `evidence_ids` 是**授权当时**的支持证据集合快照。它不是冗余：擦除闭包会把被擦除
 * 的对象从 model.supporting_evidence_ids 里按成员移除（`uuid-array` 语义），于是
 * 「证据被擦掉了」在模型对象上看不出来——只剩一份看起来干净、却已失去依据的认识。
 * 冻结授权时的证据集合后，plan 阶段一旦发现当前证据集合与授权时不同，就按
 * 「关键证据失效」停止使用（P11 的「绑定身份 + 启动前重读权威」同一范式）。
 * 旧档缺该字段 → 空数组 → 只做逐条活体校验（向后兼容，不因升级而全面停用）。
 */
export const SceneModelAuthorizationSchema = z
  .object({
    model_id: z.string().uuid(),
    version: z.number().int().positive(),
    authorized_at: z.string().datetime(),
    evidence_ids: z.array(z.string().uuid()).max(50).default([]),
  })
  .strict();
export type SceneModelAuthorization = z.infer<typeof SceneModelAuthorizationSchema>;

/** 一条 model 上下文摘要：只含标识/版本/范围/计数与摘要，绝不含正文。 */
export const SceneModelContextEntrySchema = z
  .object({
    model_id: z.string().uuid(),
    version: z.number().int().positive(),
    dimension: z.string().min(1).max(200),
    scope: z.string().nullable(),
    content_digest: z.string().min(8).max(200),
    supporting_evidence_ids: z.array(z.string().uuid()),
    counter_evidence_count: z.number().int().nonnegative(),
    reason: z.string().min(1).max(500),
  })
  .strict();
export type SceneModelContextEntry = z.infer<typeof SceneModelContextEntrySchema>;

/**
 * 场景本地建议（P13 收口卡 2）。
 *
 * 为什么单独定义而不复用 knowledge-projection：投影的硬边界明确禁止个人认识正文进入
 * （`electron/lib/agent/knowledge-projection.cjs` 第 14-15 行），那条边界是为了保证
 * 「发给模型的东西只有已授权资料/知识」。这里要的是**给用户看**的一条本地建议——
 * 它由已授权的认识直接推导，不经投影、不进外发集合、不落盘，只在预览面板显示。
 *
 * 字段刻意区分两件事：`suggestion` 是这条认识自己说了什么（有界摘录，≤200 字符），
 * `applicability_reason` 是它为什么适用于本次运行（来自 scope 匹配）。用户要能看懂
 * 「凭什么给我这条」，而不只是一串维度名。
 */
export const SceneModelSuggestionSchema = z
  .object({
    model_id: z.string().uuid(),
    version: z.number().int().positive(),
    dimension: z.string().min(1).max(200),
    scope: z.string().nullable(),
    suggestion: z.string().min(1).max(400),
    applicability_reason: z.string().min(1).max(500),
    content_digest: z.string().min(8).max(200),
    supporting_evidence_ids: z.array(z.string().uuid()),
  })
  .strict();
export type SceneModelSuggestion = z.infer<typeof SceneModelSuggestionSchema>;

/** 稳定码集合（与契约 §6 对齐；不下发原始异常/路径/正文）。 */
export const SCENE_MODEL_ERROR_CODES = [
  'ERR_SCENE_MODEL_UNAVAILABLE',
  'ERR_SCENE_MODEL_SUPERSEDED',
  'ERR_SCENE_MODEL_VERSION_DRIFT',
  'ERR_SCENE_MODEL_EVIDENCE_INVALID',
  'ERR_SCENE_MODEL_NOT_AUTHORIZED',
  /**
   * 保留码：适用范围与本次运行条件不符。
   * 当前语义是「跳过该条、不拒绝运行」（见 buildSceneModelContext），
   * 因此本模块不会抛它；保留是为了契约 §6 与未来「用户要求必须适用」的模式对齐。
   */
  'ERR_SCENE_MODEL_SCOPE_MISMATCH',
] as const;
export type SceneModelErrorCode = (typeof SCENE_MODEL_ERROR_CODES)[number];

export class SceneModelError extends Error {
  readonly code: SceneModelErrorCode;
  constructor(code: SceneModelErrorCode, message: string) {
    super(message);
    this.name = 'SceneModelError';
    this.code = code;
  }
}

/** 调用方传入的 model 权威视图（由主进程从 objStore 现读）。 */
export interface ModelAuthorityView {
  model_id: string;
  version: number;
  dimension: string;
  /** 适用范围原文；null/空串表示通用（总是适用）。 */
  scope: string | null;
  model_status: 'hypothesis' | 'accepted' | 'challenged' | 'superseded';
  supporting_evidence_ids: readonly string[];
  /**
   * 这条认识**曾经**声明过的全部支持证据（当前集合 ∪ 该对象自身事件历史里的
   * created/updated 快照并集）。由调用方从事件账本现算，客户端不可伪造。
   *
   * 为什么必须是「曾经」而不是「当前」：擦除闭包按成员从
   * `supporting_evidence_ids` 里移除被擦对象（uuid-array 语义），于是「依据被擦掉了」
   * 在当前对象上看不出来——只剩一份看起来干净、却已失去依据的认识。若只校验当前集合，
   * 擦除后重新授权同一旧版本会重新变「干净」，资格被静默恢复。历史并集让失效证据
   * 永久可见，重新授权也无法洗掉。
   */
  ever_supporting_evidence_ids: readonly string[];
  counter_evidence_count: number;
  /** 正文摘要（不含正文），由调用方用与成长页同一口径算出。 */
  content_digest: string;
  /**
   * 正文有界摘录（≤200 字符），**只用于**场景本地建议的展示；
   * 不进入 model_context 摘要、不落盘、不进入运行投影或回执。
   */
  content_excerpt: string;
}

export interface SceneModelLookup {
  /** 按 model_id 返回当前 model 权威视图；不存在/类型不符返回 null。 */
  getModel(modelId: string): ModelAuthorityView | null;
  /** 证据对象此刻是否仍有效（存在且未被擦除/撤销）。 */
  isEvidenceLive(objectId: string): boolean;}

/** 把一段文本切成可比对词（CJK bigram + 拉丁词）。 */
function termsOf(text: string): Set<string> {
  const out = new Set<string>();
  const norm = text.toLowerCase();
  for (const m of norm.matchAll(/[a-z][a-z0-9_-]{1,}/g)) out.add(m[0]);
  const cjk = norm.replace(/[^一-龥]/g, '');
  for (let i = 0; i + 1 < cjk.length; i += 1) out.add(cjk.slice(i, i + 2));
  return out;
}

/** 词面匹配：scope 是否与本次运行条件有交集（CJK bigram + 拉丁词）。scope 为空表示通用。 */
function scopeMatches(scope: string | null, applicability: readonly string[]): boolean {
  if (scope === null || scope.trim() === '') return true;
  const scopeTerms = termsOf(scope);
  if (scopeTerms.size === 0) return true;
  const appTerms = new Set<string>();
  for (const text of applicability) {
    for (const t of termsOf(text)) appTerms.add(t);
  }
  for (const t of scopeTerms) if (appTerms.has(t)) return true;
  return false;
}

/**
 * 授权核定：把调用方提交的一条 model 授权（可能只带 model_id，甚至带空 evidence_ids）
 * 与当前权威比对，产出**由权威决定**的授权记录。失败抛 SceneModelError（稳定码）。
 *
 * 为什么必须在写入口做这件事：授权记录里的 `version` 与 `evidence_ids` 曾经由渲染端
 * 直接提交，主进程原样保存。于是「证据快照」可以是一张空表——一条实际有 2 条证据的
 * 认识被保存成 0 条，plan 阶段的冻结集合比对因空集而整体跳过（见
 * `assertSceneModelAuthorization` 里 `authorized.length > 0` 的门），擦掉一条证据后
 * 这条认识仍能被纳入新预览。核定后 version 与快照都来自权威，客户端提交值只在
 * 「它声称要授权哪一条认识」这一层起作用。
 *
 * 证据失效后不得恢复资格：`ever_supporting_evidence_ids` 覆盖这条认识曾经声明过的
 * 全部支持证据（当前集合 ∪ 事件历史快照）。擦除会按成员把死掉的证据从当前集合里
 * 摘掉，只剩历史能证明它存在过；任何一条曾经的支持证据此刻不活体，就拒绝建立授权
 * ——同一个旧版本反复重新授权也不会重新变「干净」。
 */
export function deriveSceneModelAuthorization(
  claimed: { model_id: string; version?: number | null },
  lookup: SceneModelLookup,
): SceneModelAuthorization {
  const model = lookup.getModel(String(claimed.model_id));
  if (!model) {
    throw new SceneModelError(
      'ERR_SCENE_MODEL_UNAVAILABLE',
      `要授权的认识「${claimed.model_id}」不存在或类型不符`,
    );
  }
  if (model.model_status === 'superseded') {
    throw new SceneModelError(
      'ERR_SCENE_MODEL_SUPERSEDED',
      `要授权的认识「${model.dimension}」已被新版本取代，不能授权旧版本`,
    );
  }
  // 版本由权威决定；调用方若声称了别的版本，说明它看到的是过期快照，拒绝而不是静默改写。
  if (claimed.version !== undefined && claimed.version !== null && Number(claimed.version) !== Number(model.version)) {
    throw new SceneModelError(
      'ERR_SCENE_MODEL_VERSION_DRIFT',
      `要授权的认识「${model.dimension}」当前版本是 ${model.version}，与提交的 ${claimed.version} 不一致，请刷新后重试`,
    );
  }
  // 曾经声明过的支持证据必须此刻全部活体：任何一条失效即拒绝建立授权（永久，不可靠重新授权洗掉）。
  const ever = Array.isArray(model.ever_supporting_evidence_ids)
    ? [...new Set(model.ever_supporting_evidence_ids.map(String))]
    : [];
  for (const evidenceId of ever) {
    if (!lookup.isEvidenceLive(evidenceId)) {
      throw new SceneModelError(
        'ERR_SCENE_MODEL_EVIDENCE_INVALID',
        `认识「${model.dimension}」的一条支持证据已失效（撤销或擦除），这条认识失去依据，不能授权`,
      );
    }
  }
  // 快照取当前完整活体支持证据集（不是客户端提交的子集/空集）。
  const snapshot = [...new Set(model.supporting_evidence_ids.map(String))].sort();
  for (const evidenceId of snapshot) {
    if (!lookup.isEvidenceLive(evidenceId)) {
      throw new SceneModelError(
        'ERR_SCENE_MODEL_EVIDENCE_INVALID',
        `认识「${model.dimension}」的一条支持证据已失效（撤销或擦除），这条认识失去依据，不能授权`,
      );
    }
  }
  return {
    model_id: model.model_id,
    version: Number(model.version),
    authorized_at: new Date(0).toISOString(), // 由调用方用真实时刻覆盖
    evidence_ids: snapshot,
  };
}

/**
 * 绑定门禁：把一条场景 model 授权与当前权威比对。失败抛 SceneModelError（稳定码）。
 * 顺序：存在 → 未取代 → 版本一致 → 关键证据有效。（范围不匹配由 buildSceneModelContext 跳过处理。）
 */
export function assertSceneModelAuthorization(
  binding: SceneModelAuthorization,
  lookup: SceneModelLookup,
): ModelAuthorityView {
  const model = lookup.getModel(binding.model_id);
  if (!model) {
    throw new SceneModelError('ERR_SCENE_MODEL_UNAVAILABLE', `场景绑定的认识「${binding.model_id}」不存在或类型不符`);
  }
  if (model.model_status === 'superseded') {
    throw new SceneModelError('ERR_SCENE_MODEL_SUPERSEDED', `场景绑定的认识「${model.dimension}」已被新版本取代`);
  }
  if (Number(model.version) !== Number(binding.version)) {
    throw new SceneModelError(
      'ERR_SCENE_MODEL_VERSION_DRIFT',
      `场景绑定的认识「${model.dimension}」版本已从 ${binding.version} 变为 ${model.version}，请重新授权`,
    );
  }
  for (const evidenceId of model.supporting_evidence_ids) {
    if (!lookup.isEvidenceLive(String(evidenceId))) {
      throw new SceneModelError(
        'ERR_SCENE_MODEL_EVIDENCE_INVALID',
        `场景绑定的认识「${model.dimension}」有一条支持证据已失效（撤销或擦除），停止使用`,
      );
    }
  }
  // 曾经声明过的支持证据也必须全部活体：擦除会按成员把死掉的证据从当前集合里摘掉，
  // 「依据被擦掉了」在对象上看不出来——只有历史并集能证明它存在过。这条判据让
  // 「擦除后重新授权同一旧版本」无法恢复资格（授权时已拒，绑定后也会被这里拦住）。
  const ever = Array.isArray(model.ever_supporting_evidence_ids)
    ? model.ever_supporting_evidence_ids.map(String)
    : [];
  for (const evidenceId of ever) {
    if (!lookup.isEvidenceLive(evidenceId)) {
      throw new SceneModelError(
        'ERR_SCENE_MODEL_EVIDENCE_INVALID',
        `场景绑定的认识「${model.dimension}」曾经依赖的一条支持证据已失效（撤销或擦除），停止使用`,
      );
    }
  }
  // 授权时冻结的证据集合必须仍全部在场且仍然支持这条认识。
  // 擦除闭包按成员移除会从 model.supporting_evidence_ids 里删掉被擦对象——「证据被擦掉」
  // 在模型对象上不留痕，只有与授权时快照比对才能发现。少一条即停止使用，不静默降级。
  const authorized = Array.isArray(binding.evidence_ids) ? binding.evidence_ids.map(String) : [];
  if (authorized.length > 0) {
    const current = new Set(model.supporting_evidence_ids.map(String));
    for (const evidenceId of authorized) {
      if (!current.has(evidenceId)) {
        throw new SceneModelError(
          'ERR_SCENE_MODEL_EVIDENCE_INVALID',
          `场景绑定的认识「${model.dimension}」在授权时依赖的一条支持证据已不在当前认识里（撤销或擦除），停止使用`,
        );
      }
    }
  }
  // 空快照不在这里拒绝：P13 首片创建的旧实例可能存的就是空快照，升级后一刀切停用
  // 会让「已授权的认识」全部失效（契约要求旧档向后兼容）。安全性由上面两条承担——
  // 新写入的授权一律由主进程核定成完整快照，旧授权则由 ever 并集覆盖「证据已被擦掉」
  // 这一在对象上看不出来的情况。
  return model;
}

/**
 * 从场景绑定的 model 授权列表构建可核对上下文摘要（同一函数供预览与回执使用）。
 * - modelBindings 为该实例**已绑定**的授权；requestModelIds 为本次请求声称使用的 model（可选）。
 * - 请求里出现未绑定的 model_id → ERR_SCENE_MODEL_NOT_AUTHORIZED（跨场景继承被拒）。
 * - applicability 为本次运行条件文本（需求/目标）；scope 不匹配者跳过（不拒绝运行）。
 * - 返回按 model_id 排序，逐字稳定，不含任何 model 正文或证据正文。
 */
export function buildSceneModelContext(
  modelBindings: readonly SceneModelAuthorization[],
  lookup: SceneModelLookup,
  applicability: readonly string[] = [],
  requestModelIds?: readonly string[],
): SceneModelContextEntry[] {
  const bindings = SceneModelAuthorizationSchema.array().parse(modelBindings);
  const bound = new Map(bindings.map((b) => [b.model_id, b]));
  if (requestModelIds) {
    for (const id of requestModelIds) {
      if (!bound.has(String(id))) {
        throw new SceneModelError(
          'ERR_SCENE_MODEL_NOT_AUTHORIZED',
          `认识「${id}」未在这个场景授权，不能在此使用`,
        );
      }
    }
  }
  const entries: SceneModelContextEntry[] = [];
  for (const binding of [...bindings].sort((a, b) => a.model_id.localeCompare(b.model_id))) {
    const model = assertSceneModelAuthorization(binding, lookup);
    if (!scopeMatches(model.scope, applicability)) continue; // 条件不适用：跳过，不拒绝运行
    const evidenceIdsSorted = [...model.supporting_evidence_ids].map(String).sort();
    entries.push({
      model_id: model.model_id,
      version: Number(model.version),
      dimension: model.dimension,
      scope: model.scope,
      content_digest: model.content_digest,
      supporting_evidence_ids: evidenceIdsSorted,
      counter_evidence_count: model.counter_evidence_count,
      reason: `维度「${model.dimension}」的当前认识在本次条件下适用（v${model.version}，${evidenceIdsSorted.length} 条支持证据有效）`,
    });
  }
  return entries;
}

/**
 * 场景本地建议（P13 收口卡 2）：从**已授权且适用**的认识里，给出一条用户能看见、
 * 内容确实来自这条认识的建议。
 *
 * 三条硬边界：
 * - 只处理 `buildSceneModelContext` 已经通过（授权 + 版本 + 证据 + 适用）的条目——
 *   未授权/证据失效/条件不适用都不会走到这里，界面因此不会出现「不该看到的建议」。
 * - 建议正文来自 `content_excerpt`（认识自身的正文有界摘录），不是模板拼装，也不是
 *   模型生成：用户能把它和成长页那条认识对上。
 * - 不进入外发集合/投影/回执：本函数只被预览分支调用，产物只用于界面展示。
 *
 * 为什么取第一条而不是全部：一次运行带 3 条认识各说一句，用户看不出该照哪条做。
 * 取「证据最多、版本最新」的一条作为本次建议，其余仍在 model_context 里可核对。
 */
export function buildSceneModelSuggestion(
  context: readonly SceneModelContextEntry[],
  lookup: SceneModelLookup,
): SceneModelSuggestion | null {
  const entries = SceneModelContextEntrySchema.array().parse(context);
  if (entries.length === 0) return null;
  const ranked = [...entries].sort((a, b) => {
    if (b.supporting_evidence_ids.length !== a.supporting_evidence_ids.length) {
      return b.supporting_evidence_ids.length - a.supporting_evidence_ids.length;
    }
    if (b.version !== a.version) return b.version - a.version;
    return a.model_id.localeCompare(b.model_id);
  });
  for (const entry of ranked) {
    const model = lookup.getModel(entry.model_id);
    if (!model) continue;
    const excerpt = String(model.content_excerpt || '').trim();
    if (!excerpt) continue;
    const scopeText = model.scope && model.scope.trim() ? `「${model.scope.trim()}」` : '通用';
    return {
      model_id: entry.model_id,
      version: entry.version,
      dimension: entry.dimension,
      scope: entry.scope,
      suggestion: excerpt.slice(0, 400),
      applicability_reason: `这条认识的范围是${scopeText}，与本次运行的条件相符；它由 ${entry.supporting_evidence_ids.length} 条有效证据支持（v${entry.version}），所以这次建议按它来。`,
      content_digest: entry.content_digest,
      supporting_evidence_ids: [...entry.supporting_evidence_ids],
    };
  }
  return null;
}
