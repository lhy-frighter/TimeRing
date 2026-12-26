// @persistence-group: none
// P7 复验收口（R4）：草稿提交前的来源活体门禁（纯函数，零 IO）。
// 不新增草稿持久字段——来源引用只编码在 title 的安全泛称里（由 P7 首片的
// deriveSuggestedStep 写入：「…（出处：行动 <uuid>）」）。提交入口解析它并
// 在读模型/权威存储里复核；失效时阻断提交，保留用户手写内容，另给独立保存入口。

/** 草稿标题里的来源行动引用（P7 安全泛称写入的稳定 UUID）。 */
export const DRAFT_SOURCE_REF_RE = /出处：行动\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

/** 解析草稿标题里的来源行动 ID；没有合法引用时返回 null。 */
export function parseDraftSourceRef(title: string): string | null {
  if (typeof title !== 'string') return null;
  const m = DRAFT_SOURCE_REF_RE.exec(title);
  return m ? m[1].toLowerCase() : null;
}

/**
 * 来源是否仍有效。只认「仍是可读的行动对象」；软擦除/墓碑/非行动一律失效。
 * 注意：来源行动通常是**已完成**（status='done'）而非 active，不能用 active 判定。
 */
export function isDraftSourceLive(record: unknown): boolean {
  if (!record || typeof record !== 'object') return false;
  const o = record as Record<string, unknown>;
  if (o.type !== 'action') return false;
  const status = String(o.status ?? '');
  if (status === 'erased' || status === 'tombstone' || status === 'deleted') return false;
  if (o.erased === true || o.tombstone === true) return false;
  return true;
}

/** 去掉失效来源引用，保留用户自写的其余内容（独立保存用）。 */
export function withoutSourceRef(title: string): string {
  if (typeof title !== 'string') return '';
  return title.replace(DRAFT_SOURCE_REF_RE, '出处已失效').replace(/\s{2,}/g, ' ').trim();
}
