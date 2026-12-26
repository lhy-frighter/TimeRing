/**
 * 稳定存储错误码（M3·D1 统一存储语义契约 §6）。
 * 分支判断只依赖 code，不依赖错误文案；两个适配器、主进程命令管线共用。
 */
export type StorageErrorCode =
  | 'ERR_ID_CONFLICT' // 同 id 但内容不同，禁止静默覆盖
  | 'ERR_IDEMPOTENCY_CONFLICT' // 同幂等键，但命令或 canonical 内容不同
  | 'ERR_NOT_FOUND' // 更新/读取目标不存在
  | 'ERR_VERSION_CONFLICT' // 携带的 generation/base 已过期
  | 'ERR_INVALID_STATE' // 领域状态机拒绝（如非 active 承诺不可编辑/撤回）
  | 'ERR_LINK_CONFLICT' // 关联冲突：行动已挂其他承诺（需 Reassign）或 Unlink expected 不符
  | 'ERR_SCOPE_DENIED' // scope 缺失/未知/不属于该空间（fail-closed，本地单所有者策略）
  | 'ERR_NOT_MIGRATED' // 该写入尚未迁移到主进程权威管线（M3 逐类迁移中）
  | 'ERR_CAPABILITY_NOT_READY' // 命令合法，但该纵切尚未支持此能力（如完整 L2 复盘，待后续纵切）
  | 'ERR_CHECKSUM' // 落盘校验和不符 / 文件被截断
  | 'ERR_WRITE_FAILED' // 持久化失败（配额、IO 等）
  | 'ERR_STORAGE_CORRUPT' // 关键桶损坏，无法解析
  | 'ERR_STORAGE_RECOVERY_REQUIRED' // D3a-2-hardening：WAL prepared 后发生异常，实例进入恢复必需态，拒绝继续读写
  | 'ERR_PAYLOAD_TOO_LARGE' // 超出容量上限
  | 'ERR_PAYLOAD' // 入参非法（如按对象历史只接受合法对象 UUID，拒绝 body_id/其他定位符）
  | 'ERR_UNTRUSTED_SENDER' // IPC 发送方不可信
  | 'ERR_BAD_IDEMPOTENCY_KEY' // 幂等键为空/超长/含非法字符（D2-6）
  | 'ERR_EVENT_UNREGISTERED' // D3a：事件类型/来源/对象类型未在 EventRegistry 登记（fail-closed）
  | 'ERR_EVENT_UNKNOWN_FIELD' // D3a：事件 payload 出现未被任何投影认领的字段
  | 'ERR_EVENT_CORRUPT' // D3a：三层记录信封标记与关联体/内容体实际不一致
  | 'ERR_PROPOSAL_INVALID_STATE' // D3a：候选当前态状态机拒绝该转移
  | 'ERR_PROPOSAL_INVALID_TARGET' // D3a-hardening：候选试图创建非成长对象或 proposed_object 不符对象 Schema
  | 'ERR_CONTENT_ERASED' // D3a 定接口/D3b 实现：命中已擦命令 tombstone，旧幂等键不得复活内容
  | 'ERR_LEDGER_STATE' // D3a-3-2：ledger_mode 不允许该写入路径（activating/recovery/triple 拒旧内联写；非 triple 拒原生三层写）
  | 'ERR_ERASURE_REQUIRES_TRIPLE' // D3b：库未进入 triple_authoritative，擦除只登记不执行（Q4）
  | 'ERR_ERASURE_IN_PROGRESS' // D3b：已有擦除维护事务进行中，业务写与数据外发一律封锁（Q2）
  | 'ERR_ERASURE_SCOPE_DRIFT' // D3b：登记切点后 scope 成员/结构发生变化，唯一出路是撤回重新登记（v0.2.1①）
  | 'ERR_ERASURE_UNMAPPABLE_KEYS' // D3b：范围擦除中存在无法归属到 scope 的非治理命令键（Q9）
  | 'ERR_ERASURE_GROUP_UNAVAILABLE' // D3b：hard_delete 要求的可控副本组缺失/不可达，拒绝进入 processing
  | 'ERR_ERASURE_EVIDENCE_MISMATCH' // D3b：回执与证据体身份不一致（request_id/scope descriptor 错配），拒绝签票
  | 'ERR_ERASURE_CAPABILITY' // D3b-1：擦除阶段能力票据缺失/伪造/跨请求/跨阶段/错端口
  | 'ERR_ERASURE_PLAN_CONFLICT' // D3b-1：对象擦除计划与存储现状不一致（目标缺失、闭包 blocking、解除指令不匹配）
  | 'ERR_ERASURE_SCOPE_INVALID' // D3b：scope subject_ref 非法/对象不存在/类型不符，禁止登记空擦除请求
  | 'ERR_ERASURE_PHASE' // D3b-2：擦除请求状态机拒绝该转移（当前状态/版本不允许此 transition）
  | 'ERR_ARCHIVE_SETTLEMENT' // D3b-3：归档 settlement 链断裂/缺环/承诺不符/对已 revoked purpose reseed
  | 'ERR_ERASURE_PREVIEW_STALE' // D3b-6-3：预览引用绑定的源事实已漂移，需刷新预览后重新确认
  | 'ERR_ERASURE_PREVIEW_INVALID' // D3b-6-3：预览引用缺失/形状非法/伪造
  | 'ERR_ERASURE_CONFIRM_MISMATCH' // D3b-6-3：hard_delete 确认短语不匹配（原文不下发）
  | 'ERR_ERASURE_CONFIRM_REQUIRED' // D3b-6-3：一次性授权已消费，需重新预览并确认
  | 'ERR_ERASURE_PLAN_FIELD_UNCLASSIFIED' // D3b-6-4：冻结计划含未分类字段（新增删除范围字段必须先裁决是否进预览承诺）
  | 'ERR_ERASURE_PREVIEW_CLASSIFICATION_DRIFT' // D3b-6-4：字段分类表与预览白名单/排除清单分叉
  | 'ERR_EXPORT_FORMAT_INVALID' // D4-0：导出包格式版本字段存在但类型/取值非法
  | 'ERR_EXPORT_FORMAT_TOO_NEW' // D4-0：导出包格式版本高于当前支持（不猜测降级）
  | 'ERR_IMPORT_PACKAGE_INVALID' // D4-1h：导入包顶层形状/必需结构非法（含空对象伪装空包）
  | 'ERR_IMPORT_SCHEMA_INVALID' // D4-1h：schema_version 缺失或非整数
  | 'ERR_IMPORT_SCHEMA_UNSUPPORTED' // D4-1h：schema_version 不在支持区间（不猜测降级）
  | 'ERR_WEEKLY_ACTION_UNAVAILABLE' // M4 步 3：本周行动出处缺失/已擦除/已失效（活体核验失败，零写入）
  | 'ERR_WEEKLY_REFLECTION_UNAVAILABLE' // M4 步 3：复盘出处缺失/已擦除/已失效
  | 'ERR_WEEKLY_PLAN_UNAVAILABLE' // M4 步 3：行动计划出处缺失/已擦除/已失效
  | 'ERR_WEEKLY_PHASE_INVALID' // M4 步 3：行动当前状态不支持该阶段操作（候选只能来自已完成闭环）
  | 'ERR_WEEKLY_REF_MISMATCH' // M4 步 3：出处引用错配（复盘/计划与本周行动不符）
  | 'ERR_WEEKLY_NOT_WEEKLY' // M4 步 3：非本周闭环通道的候选不得被裁决/确认
  | 'ERR_KNOWLEDGE_SOURCE_UNAVAILABLE' // M4 步 4A：来源文档缺失/已擦除/已失效，知识候选不可确认
  | 'ERR_KNOWLEDGE_SOURCE_DRIFT' // M4 步 4A：来源文档已改版（登记摘要与当前正文不一致），须重新导入
  | 'ERR_KNOWLEDGE_UNIT_UNAVAILABLE' // M4 步 4A：知识单元缺失/未确认/已失效
  | 'ERR_KNOWLEDGE_COLLECTION_UNAVAILABLE' // M4 步 4A：知识集合缺失/已归档
  | 'ERR_KNOWLEDGE_ACTION_UNAVAILABLE' // M4 步 4A：行动缺失/已擦除，不能作为实践证据
  | 'ERR_KNOWLEDGE_REFLECTION_UNAVAILABLE' // M4 步 4A：复盘缺失/不属于该行动/已失效
  | 'ERR_KNOWLEDGE_PHASE_INVALID' // M4 步 4A：对象当前状态不支持该知识操作
  | 'ERR_KNOWLEDGE_REF_MISMATCH' // M4 步 4A：知识出处/实践引用错配
  | 'ERR_KNOWLEDGE_NOT_KNOWLEDGE' // M4 步 4A：非知识链路候选不得在知识通道裁决
  | 'ERR_KNOWLEDGE_SOURCE_MISSING' // P4/P10：知识单元缺原文出处（source_locations/source_document_ids 为空），不能作枝条材料
  | 'ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH' // P4/P10：判断只能依据/修订这条枝条上已记下的引用
  | 'ERR_QUESTION_BRANCH_REF_REMOVED' // P4/P10：这条引用曾被记进枝条，后来被撤销/擦除摘掉了成员（只在历史里）
  | 'ERR_QUESTION_BRANCH_REF_MISSING' // P4/P10：引用仍在枝条里，但对象已不存在或不再是 active（被归档）
  | 'ERR_QUESTION_BRANCH_OWNER_INVALID' // P4/P10：复盘所属的验证行动已不可用，这条复盘读不到了
  | 'ERR_IMPORT_INVALID'; // D3a-2-hardening：导入整包严格校验失败（唯一性/引用闭合/档位一致性）

export class StorageError extends Error {
  readonly code: StorageErrorCode;
  readonly details?: unknown;
  constructor(code: StorageErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.details = details;
  }
}

export function isStorageError(e: unknown): e is StorageError {
  return e instanceof StorageError;
}
