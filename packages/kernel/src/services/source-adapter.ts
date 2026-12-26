/**
 * source-adapter — 时之环 M4 步 2：首个只读 SourceAdapter 的最小契约（纯函数层）。
 *
 * 依据：docs/SOURCE-AND-SKILL-SPEC.md §二「SourceAdapter 契约」与四条规则。
 *
 * 本模块只实现**契约形状与纯函数语义**，不持有任何存储：
 * - 不读盘、不联网、不写库、不打日志；
 * - 不产生内核对象，不碰确认门；
 * - 撤销只描述「该失效什么」，实际清理由调用方（主进程会话态）执行。
 *
 * 存续范围（重要）：本片是**会话级只读来源**。来源描述、游标与规范化条目都只在
 * 当前进程内存在，退出即消失；没有任何持久化、没有 Evidence Vault 桶。
 * 持久化来源闭环（授权证据落盘 + 撤销后按四范围清理）需要新的存储契约，
 * 属独立设计边界，见 docs/M4-EVIDENCE-VAULT-MINIMAL-PLAN.md。
 */

/** 本地文件场景下 accountId 的固定取值：文件没有账户概念，用单一隐式账户占位。 */
export const LOCAL_FILE_ACCOUNT_ID = 'local-file';

/** 只读范围声明：当前 Adapter 只声明读取日程字段，不声明任何写权限。 */
export const ICS_SCOPES = Object.freeze(['calendar.events.read'] as const);

/** 契约版本，随字段变化递增。 */
export const SOURCE_CONTRACT_VERSION = 1;

/** 一个来源的稳定描述。sourceId 对渲染进程是不透明标识。 */
export interface SourceDescriptor {
  /** 不透明来源标识；同一份文件同一版本稳定，不同文件不同。 */
  sourceId: string;
  /** Adapter 类型；本片只有本地 ICS。 */
  adapter: 'local-ics';
  /** 同一来源可多账户；本地文件用固定隐式账户。 */
  accountId: string;
  /** 授权范围（只读字段清单）。 */
  scopes: readonly string[];
  /** 展示名（仅文件名，不含路径）。 */
  displayName: string;
  /** 来源版本标记（内容摘要前 16 位）。 */
  version: string;
}

/** 规范化后的来源条目：只带来源、时间、类型与出处，不带解释。 */
export interface SourceItem {
  itemId: string;
  sourceId: string;
  kind: 'calendar_event';
  title: string;
  start: string;
  end: string | null;
  allDay: boolean;
  /** 是否计入时间约束（透明/已取消/重复规则条目不参与）。 */
  counted: boolean;
  unsupportedReason: string | null;
  /** 出处：文件名 + 来源标记，不含绝对路径。 */
  provenance: { fileName: string; sourceMark: string };
}

/**
 * 增量同步游标，可重放：记录读到哪个版本、读到多少条。
 *
 * **只含版本与条目稳定信息**：刻意不放读取时间（readAt）这类每次读取都会变的字段，
 * 否则「同一来源同一版本重复读取得到同一游标」不成立，游标也就不能用于
 * 判定「内容没变就不用重读」。读取时间属于本次读取的回执，不属于游标。
 */
export interface SourceSyncCursor {
  sourceId: string;
  contractVersion: number;
  version: string;
  itemCount: number;
}

/** 撤销计划：说明该失效什么、哪些范围会清、哪些不会（诚实标注未持久化）。 */
export interface SourceRevokePlan {
  sourceId: string;
  invalidatedScopes: readonly string[];
  voidedCursor: boolean;
  /** 本次真正清掉的范围。 */
  clearedRanges: readonly string[];
  /** 未持久化的范围：撤销无需清理，因为从未落盘。 */
  notPersisted: readonly string[];
}

/** 输入给描述函数的规范化事件（来自 ics-calendar 的 IcsEvent 子集）。 */
export interface NormalizableIcsEvent {
  uid: string;
  title: string;
  start: string;
  end: string | null;
  allDay: boolean;
  counted: boolean;
  unsupportedReason: string | null;
}

/**
 * 由内容摘要派生不透明 sourceId；同一内容同一版本稳定，与文件名无关。
 *
 * 摘要可能带算法前缀（如 `sha256:abc…`）：版本号只取十六进制主体，
 * 否则前缀会占满 16 位、把真正的摘要截掉，既不稳定也不可比对。
 *
 * **缺少可信摘要时返回 null（拒绝登记）**，不再退化为 `ics:unknown` 之类的
 * 固定占位——那会让所有无法计算摘要的来源共享同一个 id，既无法区分，
 * 也会把「不知道这是哪份内容」伪装成「已确认这是某份内容」。
 * 返回 null 时调用方必须拒绝本次来源登记，而不是降级收下。
 */
export function describeLocalIcsSource(input: {
  fileName: string;
  digest: string;
  eventCount: number;
}): SourceDescriptor | null {
  const raw = String(input.digest ?? '');
  const body = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1) : raw;
  const hex = body.replace(/[^0-9a-f]/gi, '').toLowerCase();
  if (hex.length < 8) return null;
  // sourceId（登记身份）与 version（内容版本）是两个概念：
  // 本地内容寻址来源的登记身份从首次观察到的版本派生；version 保留完整主体，
  // 便于与游标、回执比对。持久化方案里 source_registration 另有独立 id。
  const version = hex.slice(0, 16);
  return {
    // 只暴露摘要派生值，不暴露文件名或路径：渲染进程无法据此反查磁盘。
    sourceId: `ics:${version}`,
    adapter: 'local-ics',
    accountId: LOCAL_FILE_ACCOUNT_ID,
    scopes: ICS_SCOPES,
    displayName: String(input.fileName ?? ''),
    version,
  };
}

/** 把解析后的事件规范化成 SourceItem；只搬运事实，不产生任何解释。 */
export function normalizeIcsSourceItems(
  descriptor: SourceDescriptor,
  events: readonly NormalizableIcsEvent[],
  sourceMark: string,
): SourceItem[] {
  return events.map((ev, index) => ({
    itemId: `${descriptor.sourceId}:item:${index}`,
    sourceId: descriptor.sourceId,
    kind: 'calendar_event' as const,
    title: ev.title,
    start: ev.start,
    end: ev.end,
    allDay: ev.allDay,
    counted: ev.counted,
    unsupportedReason: ev.unsupportedReason,
    provenance: { fileName: descriptor.displayName, sourceMark: String(sourceMark ?? '') },
  }));
}

/**
 * 构造游标。只含版本与条目稳定信息：同一来源同一版本重复读取，
 * 无论何时读，都得到完全相同的游标（读取时间不入游标）。
 */
export function buildSyncCursor(
  descriptor: SourceDescriptor,
  items: readonly SourceItem[],
): SourceSyncCursor {
  return {
    sourceId: descriptor.sourceId,
    contractVersion: SOURCE_CONTRACT_VERSION,
    version: descriptor.version,
    itemCount: items.length,
  };
}

/** 游标是否仍对应该来源的当前版本（撤销后调用方会作废游标）。 */
export function cursorMatchesSource(cursor: SourceSyncCursor | null, descriptor: SourceDescriptor): boolean {
  if (!cursor) return false;
  return cursor.sourceId === descriptor.sourceId
    && cursor.version === descriptor.version
    && cursor.contractVersion === SOURCE_CONTRACT_VERSION;
}

/**
 * 撤销计划：scopes 失效 + 游标作废 + 声明清理范围。
 * 会话级来源不落盘，因此 clearedRanges 只含内存态与派生视图，
 * 并显式列出 notPersisted，避免把「没有持久化」说成「已经清理过」。
 */
export function buildRevokePlan(
  descriptor: SourceDescriptor,
  cursor: SourceSyncCursor | null,
): SourceRevokePlan {
  return {
    sourceId: descriptor.sourceId,
    invalidatedScopes: [...descriptor.scopes],
    voidedCursor: cursor !== null,
    clearedRanges: ['session_items', 'derived_constraint_view'],
    notPersisted: ['evidence_vault', 'source_item_store', 'export_snapshot', 'backup'],
  };
}
