'use strict';
/**
 * Legacy 资产注册表（M3·D2-0，只读事实清单）。
 *
 * 来源：对 apps/web/src + electron 源码穷尽扫描所有 `gp:*` 字面量后人工分类，与
 * docs/M3-D2-MIGRATION-DESIGN.md §2 矩阵一一对应。迁移器、审计、verify 都以本表为唯一口径，
 * 发现未登记的 gp:* 存储键必须先补表（verify-m3-d2-0 会自动交叉守卫）。
 *
 * 字段：
 *  - kind: 'storage'（localStorage 键）| 'storage-prefix'（动态前缀）| 'deprecated-storage'（废弃存储键）
 *          | 'ipc-channel'（IPC 通道前缀，不是存储）| 'safestorage-file'（safeStorage 加密文件）
 *  - domain: growth | workspace | governance | device | ui | derived | meta | split | special | none
 *  - disposition: migrate（迁文件）| migrate-minimal+archive（事件：最小字段+加密正文归档）
 *      | reconcile（只对账不搬）| rebuild（可重建不迁）| keep-local（纯视觉留 localStorage）
 *      | split（拆分迁移）| inventory-only（只造册）| skip-deprecated（废弃跳过）| n/a
 *  - sensitivity: none | low | may-high | secret
 * 仅描述事实与去向，不含任何读取/迁移逻辑（逻辑见 legacy-audit.cjs）。
 */

/** @typedef {{key:string,kind:string,domain:string,disposition:string,sensitivity:string,target:string,note:string}} LegacyAsset */

/** @type {LegacyAsset[]} */
const LEGACY_ASSETS = [
  {
    key: 'gp:raw-materials', kind: 'storage', domain: 'growth', disposition: 'migrate', sensitivity: 'may-high',
    target: '文件对象存储 growth 域（对象当前态以此快照为来源，不靠事件重放）',
    note: '逐条 schema 重校验进 staging；来源映射进 MigrationProvenanceRecord，不写进对象本体',
  },
  {
    key: 'gp:event-ledger', kind: 'storage', domain: 'growth', disposition: 'migrate-minimal+archive', sensitivity: 'may-high',
    target: 'live ledger 仅最小审计字段；旧正文/敏感 payload 进加密 legacy_event_content_archive',
    note: '保留原物理顺序、旁存 legacy_index/legacy_event_id，不按时间戳重排、不重放覆盖当前态',
  },
  {
    key: 'gp:storage-meta', kind: 'storage', domain: 'meta', disposition: 'reconcile', sensitivity: 'none',
    target: '不搬入文件 meta，file gen/seq 由迁移结果重算；旧值仅入迁移台账对账',
    note: '缺失可接受',
  },
  // ── D3a-2：file 模式 web 后端的三层 shadow / 候选桶 / WAL 键（非 legacy，不参与 D2 迁移）──
  {
    key: 'gp:event-erasable', kind: 'file-shadow-storage', domain: 'mixed', disposition: 'n/a', sensitivity: 'may-high',
    target: 'file 模式 web 后端三层 shadow（envelopes/links/bodies 合并单键）；激活留 D3a-3，不属 legacy 迁移对象',
    note: 'legacy 模式永不写入；D2 迁移只处理 gp:event-ledger，不处理本键',
  },
  {
    key: 'gp:proposals', kind: 'file-shadow-storage', domain: 'workspace', disposition: 'n/a', sensitivity: 'may-high',
    target: 'file 模式 web 后端候选当前态权威桶（ProposalRecord）',
    note: 'legacy 模式永不写入；非 legacy 迁移对象',
  },
  {
    key: 'gp:tx-journal', kind: 'file-shadow-storage', domain: 'meta', disposition: 'n/a', sensitivity: 'may-high',
    target: 'file 模式 web 后端 WAL（prepared→收敛后立即清除；含 after-image 故纳入擦除/重置矩阵）',
    note: '非业务数据、非 legacy 迁移对象；localStorage 无 fsync，只提供键级崩溃收敛',
  },
  {
    key: 'gp:activation-journal', kind: 'file-shadow-storage', domain: 'meta', disposition: 'n/a', sensitivity: 'none',
    target: 'D3a-3-4 事件三层激活事务日志（prepared/committed；激活完成后收敛归档）',
    note: 'D3a-3-0 起只读识别、不创建不写入；刻意不进业务键/事务键白名单；非 legacy 迁移对象',
  },
  {
    key: 'gp:view-cache', kind: 'storage', domain: 'derived', disposition: 'rebuild', sensitivity: 'low',
    target: '不迁移，切换后由内核重算（D5）',
    note: '派生品，可直接丢弃；可能缓存正文片段故不进备份',
  },
  {
    key: 'gp:reminder-state', kind: 'storage', domain: 'device', disposition: 'split', sensitivity: 'low',
    target: '可重建展示态/冷却→重建不迁；用户主动关闭+期限→迁设备/治理状态',
    note: 'D2-0 只登记两类区分，具体转换在 D2-2',
  },
  {
    key: 'gp:chat-threads', kind: 'storage', domain: 'workspace', disposition: 'migrate', sensitivity: 'may-high',
    target: 'conversation_thread/message/conversation_turn（workspace 域）',
    note: '对话原文高敏；provenance 补齐；坏线程整组 quarantine',
  },
  {
    key: 'gp:context-snapshot', kind: 'storage', domain: 'workspace', disposition: 'migrate', sensitivity: 'may-high',
    target: 'context_input（scope=global_workspace, origin=user_statement）',
    note: '不自动设线程 current、不自动进 AI 请求、不进长期记忆',
  },
  {
    key: 'gp:model-config', kind: 'storage', domain: 'split', disposition: 'split', sensitivity: 'secret',
    target: '模型名/普通参数/baseUrl→设备配置；API Key→safeStorage；云端授权→治理 data_consent',
    note: '历史明文 Key 在 D2 专项扫描→迁 safeStorage→提示轮换→只清 legacy 密钥字段；baseUrl 不入可分享导出',
  },
  {
    key: 'gp:flags', kind: 'storage', domain: 'split', disposition: 'split', sensitivity: 'none',
    target: '影响 AI 行为/能力的→治理/设备配置；纯显示开关→UI 偏好',
    note: '逐 key 分类（domainModes 影响行为，非纯视觉）；无法识别默认关并记录',
  },
  {
    key: 'gp:exit-choice', kind: 'storage', domain: 'governance', disposition: 'migrate', sensitivity: 'none',
    target: '治理 exit_choice（带 scope/有效期的行为决定）',
    note: '不是人格/兴趣偏好，不得参与长期人格推断',
  },
  {
    key: 'gp:cloud-notice-dismissed', kind: 'storage', domain: 'device', disposition: 'migrate', sensitivity: 'none',
    target: '设备级安全提示状态（非纯视觉），可重开/定期复核',
    note: '不得被当成云端授权 consent',
  },
  {
    key: 'gp:p7-recall-settings', kind: 'storage', domain: 'split', disposition: 'split', sensitivity: 'low',
    target: '影响自动召回行为的部分（mode/cadence/learningGoal）→设备偏好；ignoredRefs 只留引用 ID 随治理状态走',
    note: '只含偏好字段与来源引用 ID，绝不含复盘正文/旧行动标题；迁移时不得把引用展开成正文',
  },
  {
    key: 'gp:appearance', kind: 'storage', domain: 'ui', disposition: 'keep-local', sensitivity: 'none',
    target: '留 localStorage（主题/字号/布局等纯视觉偏好）',
    note: '只有纯视觉偏好可留本地',
  },
  {
    key: 'gp:dark', kind: 'storage', domain: 'ui', disposition: 'keep-local', sensitivity: 'none',
    target: '留 localStorage（明暗主题）', note: '',
  },
  {
    key: 'gp:list-expanded', kind: 'storage', domain: 'ui', disposition: 'keep-local', sensitivity: 'none',
    target: '留 localStorage（列表折叠）', note: '',
  },
  {
    key: 'gp:backup-', kind: 'storage-prefix', domain: 'special', disposition: 'inventory-only', sensitivity: 'may-high',
    target: '止血前历史应用内明文快照：只造册（id/时间/覆盖 gen/大小/校验），不当权威源、不自动删',
    note: '纳入 D3b 擦除传播；D2 不自动删除、不与正式数据合并',
  },
  {
    key: 'gp:action-drafts', kind: 'deprecated-storage', domain: 'none', disposition: 'skip-deprecated', sensitivity: 'low',
    target: '草稿已迁主进程 growth-drafts.json（IPC gp:drafts）；此 localStorage 键废弃',
    note: 'e2e 断言不存在；真实用户无草稿存量，无迁移需求；若残留只造册不迁',
  },

  // ── 以下不是 localStorage 存储键，显式列出以免审计/扫描误判 ──
  { key: 'gp:data', kind: 'ipc-channel', domain: 'none', disposition: 'n/a', sensitivity: 'none', target: 'IPC 通道前缀（gp:data:command/state/session）', note: '非存储' },
  { key: 'gp:conversation', kind: 'ipc-channel', domain: 'none', disposition: 'n/a', sensitivity: 'none', target: 'IPC 通道前缀（run-turn/abort/event）', note: '非存储' },
  { key: 'gp:drafts', kind: 'ipc-channel', domain: 'none', disposition: 'n/a', sensitivity: 'none', target: 'IPC 通道（save/delete），草稿落主进程 growth-drafts.json', note: '非 localStorage' },
  { key: 'gp:keys', kind: 'ipc-channel', domain: 'none', disposition: 'n/a', sensitivity: 'none', target: 'IPC 通道（set/status/delete），明文只到 safeStorage', note: '非存储' },
  { key: 'gp:endpoints', kind: 'ipc-channel', domain: 'none', disposition: 'n/a', sensitivity: 'none', target: 'IPC 通道（端点白名单注册）', note: '非存储' },
  { key: 'gp:net', kind: 'ipc-channel', domain: 'none', disposition: 'n/a', sensitivity: 'none', target: 'IPC 通道（legacy 模型代理，file 模式已封口）', note: '非存储' },
  // D2·M0 档案迁移只读投影：只回阶段/凭证/计数，无写通道（开始迁移是 M1 的事）
  { key: 'gp:migration', kind: 'ipc-channel', domain: 'meta', disposition: 'n/a', sensitivity: 'none', target: 'IPC 通道（gp:migration:state 只读投影 + M1 八通道）', note: '非存储；M1 起有 preview/accept/begin/stage/backup/verify/commit/abort 写通道，但只操作迁移治理区，不改 localStorage 数据本身' },
  {
    key: 'gp:erasure-ready-promotion', kind: 'idempotency-key', domain: 'meta', disposition: 'n/a', sensitivity: 'none',
    target: '主进程 commitDomain 的幂等键前缀（gp:erasure-ready-promotion:<erasure_request_id>）',
    note: '非存储键、非 IPC 通道；启动时把激活前登记的擦除请求升级为 ready 的无事件当前态更新，键里只有请求 id',
  },
  { key: 'gp-keys.bin', kind: 'safestorage-file', domain: 'device', disposition: 'n/a', sensitivity: 'secret', target: 'userData 内 safeStorage 加密密钥库', note: '不是 localStorage；不进任何普通备份/导出' },
];

const BY_KEY = new Map(LEGACY_ASSETS.map((a) => [a.key, a]));

function getLegacyAsset(key) { return BY_KEY.get(key) || null; }
function listLegacyKeys(kind) {
  return LEGACY_ASSETS.filter((a) => !kind || a.kind === kind).map((a) => a.key);
}
/** 真正的 localStorage 存储键（含动态前缀与废弃键），用于审计遍历 */
const STORAGE_KEYS = LEGACY_ASSETS.filter(
  (a) => a.kind === 'storage' || a.kind === 'storage-prefix' || a.kind === 'deprecated-storage',
);
/** 需要迁移到文件事实源的键（不含重建/留本地/造册/废弃） */
const MIGRATING_KEYS = LEGACY_ASSETS.filter(
  (a) => a.disposition === 'migrate' || a.disposition === 'migrate-minimal+archive' || a.disposition === 'split',
);

module.exports = {
  LEGACY_ASSETS,
  getLegacyAsset,
  listLegacyKeys,
  STORAGE_KEYS,
  MIGRATING_KEYS,
};
