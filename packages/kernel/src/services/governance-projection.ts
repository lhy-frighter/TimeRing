/**
 * 治理当前态投影（M3·D3a-1 §7.2 / C4）——纯函数，不读事件内容体、不读内联 payload。
 *
 * 背景：data_consent / memory_policy / exit_choice 的"当前是否有效"是治理当前态，
 * 不应由授权方每次扫描全部事件正文得到。三层结构下，授权判定只需要**可擦关联体**
 * （GovernanceEventLink：决策/供应商/有效期/类别，全部为枚举与 ID，无自由文本）；
 * 关联体一旦被擦除，授权同步消失，fail-closed。
 *
 * 本模块不持久化任何东西，只对有序 EventTriple 做投影；主进程授权与 UI 展示共用。
 */
import type { EventTriple } from '../schema/event-layers';
import type { GovernanceEventLink } from '../schema/event-layers';

/** 云端发送授权查询（与 electron 主进程 authorizeConversationSend 对齐） */
export interface CloudSendQuery {
  /** 模型供应商标识；存在时授权记录的 provider 必须匹配（记录无 provider 视为通用授权） */
  provider?: string | null;
  /** 本次是否携带敏感/受限情境（需要授权类别覆盖情境类） */
  contextSensitive?: boolean;
  /** 当前时间（默认 Date.now()，测试可注入） */
  now?: number;
}

export type ConsentVerdict =
  | { ok: true; consent_ref: string }
  | { ok: false; code: 'ERR_CONSENT_REQUIRED' };

function isDataConsentLink(link: unknown): link is GovernanceEventLink {
  const l = link as GovernanceEventLink | null;
  return !!l && l.link_status === 'present' && l.link_kind === 'governance'
    && l.governance_kind === 'data_consent';
}

const CONVERSATION_CATEGORY = /conversation|dialogue|chat|rawtext|raw_text|context|sensitive/;
const CONTEXT_CATEGORY = /context|sensitive|dialogue_raw|conversation/;

/**
 * 从有序三层事件中投影当前有效的云端发送授权。
 * 规则（与 9A-2b-1.1 评审一致）：
 * - 只认 decision=allow；revoked_at 存在即失效；expires_at 到期失效；必须带 policy_version；
 * - provider 不匹配跳过（记录 provider 为空=不限制供应商）；
 * - 记录带类别时，必须覆盖对话类；contextSensitive 时还必须覆盖情境/敏感类；
 * - 按账本倒序找第一条满足者（后发决策覆盖先发）。
 */
export function authorizeCloudSendFromTriples(
  triples: readonly EventTriple[],
  query: CloudSendQuery = {},
): ConsentVerdict {
  const now = query.now ?? Date.now();
  // 倒序找"当前决定"：同一 provider 作用域内后发决定覆盖先发（后发 deny 不得被更早 allow 绕过）；
  // provider 不匹配的记录作用于其他供应商，跳过继续找；找不到再 fail-closed。
  let current: GovernanceEventLink | null = null;
  for (let i = triples.length - 1; i >= 0; i--) {
    const link = triples[i].link;
    if (!isDataConsentLink(link)) continue;
    if (query.provider && link.provider && link.provider !== query.provider) continue;
    current = link;
    break;
  }
  if (!current) return { ok: false, code: 'ERR_CONSENT_REQUIRED' };
  if (current.decision !== 'allow') return { ok: false, code: 'ERR_CONSENT_REQUIRED' };
  if (current.revoked_at) return { ok: false, code: 'ERR_CONSENT_REQUIRED' };
  if (current.expires_at && Date.parse(current.expires_at) <= now) {
    return { ok: false, code: 'ERR_CONSENT_REQUIRED' };
  }
  if (!current.policy_version) return { ok: false, code: 'ERR_CONSENT_REQUIRED' };
  const cats = Array.isArray(current.data_categories) ? current.data_categories : [];
  if (cats.length && !cats.some((c) => CONVERSATION_CATEGORY.test(String(c)))) {
    return { ok: false, code: 'ERR_CONSENT_REQUIRED' };
  }
  if (query.contextSensitive && cats.length
    && !cats.some((c) => CONTEXT_CATEGORY.test(String(c)))) {
    return { ok: false, code: 'ERR_CONSENT_REQUIRED' };
  }
  // consent_ref 需要信封 event_id：current 来自倒序扫描，重新定位其所在 triple
  const hit = triples.find((t) => t.link === current);
  return { ok: true, consent_ref: hit!.envelope.event_id };
}

/** 单条治理决定的精简当前态（投影结果，不含任何正文） */
export interface GovernanceCurrentState {
  governance_kind: GovernanceEventLink['governance_kind'];
  decision: string | null;
  provider: string | null;
  subject_ref: string | null; // D3b-4：erasure_request 收口后为 null（治理自清理）
  effective_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  policy_version: string | null;
  data_categories: string[];
  /** 来源事件 ID（审计定位；关联体擦除后该投影自然消失） */
  event_id: string;
}

/**
 * 投影每一类治理决定（data_consent/memory_policy/exit_choice）的最后一条当前态。
 * key = governance_kind（同类后发覆盖先发）；已撤销/过期仍返回，由调用方按字段判断时效。
 */
export function projectGovernanceCurrentState(
  triples: readonly EventTriple[],
): Map<string, GovernanceCurrentState> {
  const out = new Map<string, GovernanceCurrentState>();
  for (const triple of triples) {
    const link = triple.link;
    if (!link || link.link_status !== 'present' || link.link_kind !== 'governance') continue;
    out.set(link.governance_kind, {
      governance_kind: link.governance_kind,
      decision: link.decision ?? null,
      provider: link.provider ?? null,
      subject_ref: link.subject_ref ?? null,
      effective_at: link.effective_at ?? null,
      expires_at: link.expires_at ?? null,
      revoked_at: link.revoked_at ?? null,
      policy_version: link.policy_version ?? null,
      data_categories: Array.isArray(link.data_categories) ? [...link.data_categories] : [],
      event_id: triple.envelope.event_id,
    });
  }
  return out;
}
