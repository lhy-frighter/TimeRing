/**
 * scene-source-context — P12 / 2A 场景级来源授权复核与上下文摘要（纯函数，零 IO、零写入）。
 *
 * 依据 docs/LIFE-SOURCE-CONTRACT.md §4/§5：
 * - 场景绑定的每条来源授权，在预览与启动的 plan 阶段从**当前权威**重读核验
 *   （不信任实例里存的版本/范围快照）；撤销/停用/版本漂移/scope 越界即稳定码失败。
 * - 通过则产出可核对摘要（不含正文），预览与回执用同一函数计算、逐字一致。
 * - 未在该场景绑定的来源（跨场景继承）一律拒绝。
 *
 * 本模块不读盘、不联网、不写库；调用方把已读到的权威对象传入。
 */
import { z } from 'zod';

/** 场景来源授权绑定（进 SceneInstanceSchema，非 UUID 引用字段，是不透明 source_id）。 */
export const SceneSourceAuthorizationSchema = z
  .object({
    source_id: z.string().min(1).max(200),
    content_version: z.string().regex(/^[0-9a-f]{64}$/),
    scopes: z.array(z.string().min(1).max(120)).min(1).max(20),
    authorized_at: z.string().datetime(),
  })
  .strict();
export type SceneSourceAuthorization = z.infer<typeof SceneSourceAuthorizationSchema>;

/** 一条来源上下文摘要：只含标识/版本/范围/计数与摘要，绝不含正文。 */
export const SceneSourceContextEntrySchema = z
  .object({
    source_id: z.string().min(1).max(200),
    version: z.string().min(1).max(64),
    scopes: z.array(z.string().min(1).max(120)),
    item_count: z.number().int().nonnegative(),
    constraint_count: z.number().int().nonnegative(),
    digest: z.string().min(8).max(200),
  })
  .strict();
export type SceneSourceContextEntry = z.infer<typeof SceneSourceContextEntrySchema>;

/** 稳定码集合（与契约 §6 对齐；不下发原始异常/路径/正文）。 */
export const SCENE_SOURCE_ERROR_CODES = [
  'ERR_SCENE_SOURCE_UNAVAILABLE',
  'ERR_SCENE_SOURCE_REVOKED',
  'ERR_SCENE_SOURCE_DISABLED',
  'ERR_SCENE_SOURCE_VERSION_DRIFT',
  'ERR_SCENE_SOURCE_SCOPE_DENIED',
  'ERR_SCENE_SOURCE_NOT_AUTHORIZED',
] as const;
export type SceneSourceErrorCode = (typeof SCENE_SOURCE_ERROR_CODES)[number];

export class SceneSourceError extends Error {
  readonly code: SceneSourceErrorCode;
  constructor(code: SceneSourceErrorCode, message: string) {
    super(message);
    this.name = 'SceneSourceError';
    this.code = code;
  }
}

/** 调用方传入的来源权威视图（由主进程从 objStore 现读）。 */
export interface SourceAuthorityView {
  source_id: string;
  content_version: string;
  scopes: readonly string[];
  consent_state: 'granted' | 'revoked';
  connection_state: 'active' | 'disabled';
  item_count: number;
  constraint_count: number;
}

export interface SceneSourceLookup {
  /** 按 source_id 返回当前来源权威视图；不存在返回 null。 */
  getSourceAuthority(sourceId: string): SourceAuthorityView | null;
}

function stableDigest(value: unknown): string {
  const enc = new TextEncoder();
  const bytes = enc.encode(JSON.stringify(canonicalize(value)));
  let h = 2166136261;
  for (const b of bytes) {
    h ^= b;
    h = Math.imul(h, 16777619);
  }
  return 'sc-' + (h >>> 0).toString(16).padStart(8, '0');
}

function canonicalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalize);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(v as Record<string, unknown>).sort()) {
      out[key] = canonicalize((v as Record<string, unknown>)[key]);
    }
    return out;
  }
  return v;
}

/**
 * 绑定门禁：把一条场景来源授权与当前权威比对。失败抛 SceneSourceError（稳定码）。
 * 顺序：存在 → 撤销 → 停用 → 版本漂移 → scope 越界。
 */
export function assertSceneSourceAuthorization(
  binding: SceneSourceAuthorization,
  lookup: SceneSourceLookup,
): SourceAuthorityView {
  const auth = lookup.getSourceAuthority(binding.source_id);
  if (!auth) {
    throw new SceneSourceError('ERR_SCENE_SOURCE_UNAVAILABLE', `场景绑定的来源「${binding.source_id}」不存在`);
  }
  if (auth.consent_state === 'revoked') {
    throw new SceneSourceError('ERR_SCENE_SOURCE_REVOKED', `场景绑定的来源「${binding.source_id}」已撤销授权`);
  }
  if (auth.connection_state === 'disabled') {
    throw new SceneSourceError('ERR_SCENE_SOURCE_DISABLED', `场景绑定的来源「${binding.source_id}」连接已停用`);
  }
  if (String(auth.content_version) !== String(binding.content_version)) {
    throw new SceneSourceError(
      'ERR_SCENE_SOURCE_VERSION_DRIFT',
      `场景绑定的来源「${binding.source_id}」内容版本已变化，请重新授权该来源`,
    );
  }
  const allowed = new Set(auth.scopes.map(String));
  const outOfScope = binding.scopes.filter((s) => !allowed.has(String(s)));
  if (outOfScope.length > 0) {
    throw new SceneSourceError(
      'ERR_SCENE_SOURCE_SCOPE_DENIED',
      `场景请求的范围「${outOfScope.join('、')}」不在来源「${binding.source_id}」的授权范围内`,
    );
  }
  return auth;
}

/**
 * 从场景绑定的来源授权列表构建可核对上下文摘要（同一函数供预览与回执使用）。
 * - sourceBindings 为该实例**已绑定**的来源授权；requestSourceIds 为本次请求声称的来源。
 * - 请求里出现未绑定的 source_id → ERR_SCENE_SOURCE_NOT_AUTHORIZED（跨场景继承被拒）。
 * - 返回的摘要按 source_id 排序，逐字稳定，不含任何来源正文。
 */
export function buildSceneSourceContext(
  sourceBindings: readonly SceneSourceAuthorization[],
  lookup: SceneSourceLookup,
  requestSourceIds?: readonly string[],
): SceneSourceContextEntry[] {
  const bindings = SceneSourceAuthorizationSchema.array().parse(sourceBindings);
  const bound = new Map(bindings.map((b) => [b.source_id, b]));
  if (requestSourceIds) {
    for (const id of requestSourceIds) {
      if (!bound.has(String(id))) {
        throw new SceneSourceError(
          'ERR_SCENE_SOURCE_NOT_AUTHORIZED',
          `来源「${id}」未在这个场景授权，不能在此使用`,
        );
      }
    }
  }
  const entries: SceneSourceContextEntry[] = [];
  for (const binding of [...bindings].sort((a, b) => a.source_id.localeCompare(b.source_id))) {
    const auth = assertSceneSourceAuthorization(binding, lookup);
    entries.push({
      source_id: auth.source_id,
      version: String(auth.content_version),
      scopes: [...binding.scopes].sort(),
      item_count: auth.item_count,
      constraint_count: auth.constraint_count,
      digest: stableDigest({
        source_id: auth.source_id,
        version: auth.content_version,
        scopes: [...binding.scopes].sort(),
        item_count: auth.item_count,
        constraint_count: auth.constraint_count,
      }),
    });
  }
  return entries;
}
