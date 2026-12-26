'use strict';
/**
 * D3b-5 生产擦除运行时接线。
 *
 * 把 D3b-4 擦除协调器接到真实生产组件（同一 JsonFileStorage 业务存储 +
 * Electron safeStorage 保护器 + EncryptedBackupService + QuarantineStore +
 * 持久维护门 + ErasureCapabilityRegistry），并为 IPC 提供只读投影/执行端口。
 *
 * 边界（D3b-5 设计稿 §0/§8、HANDOVER §6）：
 *  - 不新增 renderer/preload 写通道：本模块只被主进程 IPC 白名单调用；
 *    renderer 永远拿不到 plan/DEK/票据原语，只能读脱敏投影。
 *  - 正式自用数据仍 legacy（MIGRATION_COMPLETE=false）：本 runtime 只在
 *    STORAGE_SESSION.fileWritable（测试/E2E 隔离 userData）时创建；正式 legacy
 *    会话不创建，擦除请求保持"只登记不执行"。
 *  - 启动时先跑 erasureBootstrap 分类（只读+派生垃圾回收），挂维护锁；
 *    续跑/中止/重确认都是显式入口（IPC 驱动），绝不自动续跑。
 *  - hardDelete 继续 BLOCKED 至 D3b-6 复签：execute 端口对 hard_delete=true
 *    请求返回 ERR_ERASURE_HARD_DELETE_BLOCKED，不创建任何执行现场。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KP = require('../migration/key-protector.cjs');
const SafeSeal = require('../migration/safe-seal.cjs');
const Backup = require('../migration/encrypted-backup.cjs');
const Quarantine = require('../migration/quarantine.cjs');
const Maintenance = require('./erasure-maintenance.cjs');
const Bootstrap = require('./erasure-bootstrap.cjs');
const EC = require('./erasure-coordinator.cjs');
// ready 说明单一权威来源在 kernel（domain-erasure EXECUTION_READY_NOTE），
// 登记即 ready 与启动一次性升级共用，避免两处文案漂移。
const KernelBundle = require('../../vendor/kernel-main.cjs');
// D3b-6-5b 专项发现的**生产缺陷**：本模块下方 11 处一律以 `B.` 引用 kernel 权威
// 导出（Iso / computeViewCacheBeforeCommitment / VIEW_CACHE_EMPTY_COMMITMENT 等），
// 但模块内从不定义 `B` —— 于是所有 view_cache 活体路径（executor、verifier、
// locator 构造）在运行期必然抛 `B is not defined`。
//
// 为何长期未被发现：D3b-6-1/4/5/6-0 的**冻结夹具自建** executor/verifier，从不调用
// 生产实现，因此缺陷不在其覆盖范围内。此缺陷由 `verify-m3-d3b-5b.cjs` 层 3
// 直接调用生产工厂（`createCacheKindExecutor` / `createCacheKindVerifier`）暴露。
//
// 教训已固化：**冻结夹具自建实现 ≠ 生产实现被验证**。新增必须有一处直接调用
// 生产工厂的用例，否则生产接线错误无法被任何冻结断言捕获。
const B = KernelBundle;
const Journal = require('./erasure-journal-store.cjs');
const PBS = require('./plan-body-store.cjs');
const Receipts = require('./receipt-store.cjs');
const HmacKeys = require('./hmac-key-store.cjs');
const EvidenceStore = require('./evidence-body-store.cjs');
const PWC = require('./persistence-write-classifier.cjs');

/** hardDelete 执行能力复签门（D3b-6 前恒关闭；UI 可展示预览/确认，执行端口拒绝） */
const HARD_DELETE_BLOCKED_CODE = 'ERR_ERASURE_HARD_DELETE_BLOCKED';

/**
 * D3b-6-5b-2 hardening-2（复判 P0-1）：**运行时不再扫描源码**。
 *
 * 原实现在每次构造 runtime 时从 `__dirname` 向上扫描 electron/packages/apps。
 * 这在打包应用中无效：发布包通常不携带 packages 与 apps 的完整源码树，
 * 且 `readdirSync` 失败与根目录缺失都被静默忽略——扫描零文件或只扫部分目录
 * 仍可能返回 `ok=true`。开发态通过不能证明发布包通过同一套源码范围。
 *
 * 现口径（复判要求）：
 *   - **构建/verify 阶段**做写点分类（`persistence-write-classifier.cjs`），
 *     且必须确认三个生产根**均实际被扫描**，缺根/读失败即失败；
 *   - **运行时**只核随包固化的清单证明，不读取源码树。
 *
 * 随包固化清单的生成与校验由构建脚本负责（见
 * scripts/verify-m3-d3b-5b-2.cjs 层 6 的 `erasure-persistence-manifest.json`）。
 * 运行时若拿到该清单，只校验其 commitment 与矩阵版本，不重新扫描。
 *
 * @param {string} [_projectRoot] 已废弃参数（保留签名兼容，忽略）
 * @returns {{ok:boolean, reason:string, detail:object}} 恒 ok 并说明理由
 * @deprecated 运行时不再扫描源码；请改用构建期清单校验
 */
function assertNoProducerForNotMaterializedKinds(_projectRoot) {
  return {
    ok: true,
    reason: 'runtime-source-scan-removed:see-build-time-manifest',
    detail: {},
  };
}

/**
 * 创建生产擦除运行时。
 * @param {object} deps
 * @param {string} deps.userDataDir Electron userData 目录
 * @param {object} deps.storage 已构造的 JsonFileStorage（同一业务存储实例）
 * @param {object} deps.safeStorage Electron safeStorage
 * @param {object} [deps.gate] 进程级维护门（P0-1 启动门复用；缺省自建）
 * @param {object} [deps.registry] ErasureCapabilityRegistry（P0-1 启动门复用；缺省自建）
 * @param {string} [deps.migrationId] quarantine 迁移批次标识（默认 'production'）
 * @param {object} [deps.bootstrapDecision] 已运行的 erasureBootstrap 结果（缺省启动时运行一次）
 * @returns {object} 冻结的运行时句柄
 */
/**
 * D3b-6-1 closeout-3：**明文/临时/恢复副本 scanner 工厂**（模块级，生产与测试共用）。
 *
 * 提取为独立函数的理由：closeout-2 的专项动态用例在脚本里重新实现了一份 lstat
 * scanner，只能证明测试副本正确——生产 scanner 若发生控制流或运算符错误，动态用例
 * 仍会通过。现在专项直接调用本函数，静态正则只作防退化补充。
 *
 * fail-closed 规则（D3b-3 §2 签认：无扫描器→备份组不可用，禁空数组冒充）：
 *  - root 仅 **ENOENT** 返回 `[]`（确无该固定根）；其他 root 错误（EACCES/ENOTDIR/
 *    其他）一律阻断；
 *  - root 必须是真目录（lstat：symlink/非目录即阻断）；
 *  - 每个目录项必须以 **lstat** 确认普通文件：symlink/目录/设备/未知类型/lstat
 *    失败/读取失败一律阻断，绝不跳过——**不可检查 ≠ 不存在**；
 *  - 目录项名含路径分隔（`/` `\` `..`）一律阻断而非静默跳过。
 *
 * @param {string} plaintextRoot 固定根（与 ErasureDeletionRunner.baseDir 同根）
 * @returns {() => Array<{kind:string, rel:string, before_sha256:string, action:string}>}
 */
function createPlaintextRecoveryScanner(plaintextRoot) {
  return function listPlaintextRecoveryLocators() {
    let rootStat;
    try {
      rootStat = fs.lstatSync(plaintextRoot);
    } catch (e) {
      if (e && e.code === 'ENOENT') return []; // 固定根确不存在 = 扫描器已运行且证明无副本
      throw new Error('明文副本固定根不可检查（' + (e && e.code) + '）');
    }
    if (!rootStat.isDirectory()) {
      // 先算 kind 再拼接：`'x' + cond ? a : b` 受运算符优先级影响会恒取 a 分支
      // （closeout-3 修掉的同类错误）。
      const why = rootStat.isSymbolicLink() ? 'symlink'
        : (rootStat.isFile() ? 'file' : 'other');
      throw new Error('明文副本固定根不是目录（' + why + '）');
    }
    const out = [];
    let names;
    try {
      names = fs.readdirSync(plaintextRoot);
    } catch (e) {
      throw new Error('明文副本固定根不可读取（' + (e && e.code) + '）');
    }
    for (const name of names.sort()) {
      if (name.includes('/') || name.includes('\\') || name.includes('..')
        || name === '.' || name === '..') {
        throw new Error('明文副本目录项名非法（含路径分隔）：' + name);
      }
      const full = path.join(plaintextRoot, name);
      let st;
      try { st = fs.lstatSync(full); } catch (e) {
        throw new Error('明文副本条目无法检查（' + (e && e.code) + '）：' + name);
      }
      if (st.isSymbolicLink()) throw new Error('明文副本条目是符号链接（不得纳入）：' + name);
      if (st.isDirectory()) throw new Error('明文副本条目是目录（固定根只允许普通文件）：' + name);
      if (!st.isFile()) throw new Error('明文副本条目非普通文件（设备/未知类型）：' + name);
      let bytes;
      try { bytes = fs.readFileSync(full); } catch (e) {
        throw new Error('明文副本条目无法读取（' + (e && e.code) + '）：' + name);
      }
      out.push({
        kind: 'local_file',
        rel: name,
        before_sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        action: 'delete',
      });
    }
    return out;
  };
}

/**
 * D3b-6-5b：**view_cache 定位符 scanner 工厂**（模块级，生产与测试共用）。
 *
 * 固定根（v0.3 裁决③，已确认）：File/Triple 后端唯一根为
 * `<dataDir>/view-cache.json`（单文件）。`gp:view-cache` 是旧 Browser 存储键，
 * 不构成第二处合格生产根；Browser/Memory 后端不具备 hard-delete 资格。
 *
 * fail-closed 规则（与明文副本 scanner 同口径，D3b-6-1 closeout-3 确立）：
 *  - root 仅 **ENOENT** 返回 `[]`（可信空集：扫描器已运行且证明无副本）；
 *  - 其他 lstat 错误（EACCES 等）、symlink、非普通文件一律阻断——**不可检查 ≠ 不存在**；
 *  - 读取内容失败一律阻断。
 *
 * @param {string} viewCacheFile `<dataDir>/view-cache.json` 绝对路径
 * @returns {() => Array<{rel:string, before_sha256:string}>}
 */
function createViewCacheScanner(viewCacheFile) {
  return function scanViewCacheEntries() {
    let st;
    try {
      st = fs.lstatSync(viewCacheFile);
    } catch (e) {
      if (e && e.code === 'ENOENT') return []; // 确无该文件 = 已运行且证明无副本
      throw new Error('view cache 固定根不可检查（' + (e && e.code) + '）');
    }
    if (st.isSymbolicLink()) throw new Error('view cache 固定根是符号链接（不得纳入）');
    if (!st.isFile()) throw new Error('view cache 固定根非普通文件（设备/未知类型）');
    let bytes;
    try { bytes = fs.readFileSync(viewCacheFile); } catch (e) {
      throw new Error('view cache 固定根不可读取（' + (e && e.code) + '）');
    }
    // 空内容（`{"version":2,"data":{}}` 或空串）视为可信空集：仍返回一条记录以便
    // executor 清空后 verifier 重读对照；调用方按内容判空。
    return [{
      rel: path.basename(viewCacheFile),
      before_sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    }];
  };
}

/**
 * D3b-6-5b-2（v0.2 §2）：缓存定位符清单的**生产工厂**（模块级，零 IO 副作用）。
 *
 * 五类清单的**唯一**生产来源：view_cache 真实扫描 + 四类版本化非物化证明。
 * 四类证明从 registry 显式状态声明派生（`cacheProviderStatus`），并逐类核
 * 声明与注册表一致——不一致即 fail-closed（防"声明与注册表漂移"）。
 *
 * @param {string} dataDir 库根目录
 * @returns {() => Array<object>} 恰含五类的 locator 清单
 */
function createCacheLocatorsLister(dataDir) {
  return function listCacheLocators() {
    const entries = createViewCacheScanner(path.join(dataDir, 'view-cache.json'))();
    const notMat = (kind) => {
      const s = B.cacheProviderStatus(kind);
      if (!s || s.status !== 'not_materialized') {
        throw new Error('registry 声明与注册表不一致（' + kind + '），阻断缓存组扫描');
      }
      return { kind, evidence_gap: 'not_materialized', matrix_version: s.matrix_version };
    };
    return [
      {
        kind: 'view_cache',
        entries,
        before_commitment: B.computeViewCacheBeforeCommitment(entries),
      },
      notMat('session_projection'),
      notMat('derived_index'),
      notMat('export_cache'),
      notMat('coordinator_temp'),
    ];
  };
}

/**
 * D3b-6-5b hardening P0-4：`view-cache.json` 是否**严格空态**。
 *
 * 只接受两种形态（fail-closed，不得 fail-open）：
 *  - 文件明确不存在（由调用方以 ENOENT 判定，不进本函数）；
 *  - **严格 `{version:2,data:{}}` 信封**：恰含 `version` 与 `data` 两个键、
 *    `version === 2`、`data` 为空对象，**无未知字段**。
 *
 * 拒绝（旧实现曾误判为空态）：
 *  - 空字节 / 空白串；
 *  - `{}`（缺 version/data）；
 *  - 任何缺 `data` 的 JSON（如 `{"secret":"仍在"}`）；
 *  - `data` 非对象、或 `data` 非空；
 *  - 含未知顶层字段（如 `{"version":2,"data":{},"extra":1}`）。
 */
function isViewCacheEmptyFile(bytes) {
  if (!bytes || bytes.length === 0) return false;
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch { return false; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const keys = Object.keys(parsed).sort();
  if (keys.length !== 2 || keys[0] !== 'data' || keys[1] !== 'version') return false;
  if (parsed.version !== 2) return false;
  const data = parsed.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  return Object.keys(data).length === 0;
}

/**
 * D3b-6-5b hardening P0-3：**缓存 executor 工厂**（逐类端口）。
 *
 * view_cache 的执行**必须经存储层持票事务端口** `storage.clearCachesAndDerivatives`，
 * 不得另写裸文件事务。理由（复验 P0-3）：
 *  - 该端口已消费能力票据（`assertErasurePort`）并核 `erasure_request_id` /
 *    `expected_execution_version`（L2 版本）——裸写盘完全绕过这三道；
 *  - 它经 `cloneWorkView` + `commitBuckets(['view'])` + `swapLiveView` 同步
 *    `JsonFileStorage.viewCache` **内存态**——裸写盘只改磁盘，内存里旧正文会被
 *    后续读取命中或复活；
 *  - 它复用既有 `FileTransaction` 的耐久语义（写入 + 回读 + 失败不交换 live）。
 *
 * 前像 CAS（复验要求）：执行前必须核"当前现场 SHA = 冻结前像，或已严格为空"，
 * 第三方漂移一律阻断，不得直接覆盖。
 *
 * 幂等语义（v0.3 §4.1）：通过条件是 `verified_empty=true`，**允许 `changed=false`**
 * ——存储端口对已空 view cache 返回 `changed=false, cleared:[]`，且 redaction 阶段
 * 本身也可能先清空它；否则阶段 5 崩溃 resume 后的幂等重放会被误阻断。
 *
 * @param {object} p
 * @param {string} p.viewCacheFile `<dataDir>/view-cache.json`
 * @param {() => object} p.getStorage 返回当前 JsonFileStorage
 * @returns {(kind:string, locator:object, ticket?:object) => object}
 */
function createCacheKindExecutor(p) {
  const { viewCacheFile, getStorage } = p;
  const scan = createViewCacheScanner(viewCacheFile);
  return function clearCacheKind(kind, locator, ticket) {
    if (kind !== 'view_cache') {
      // 未实现四类：无 executor（plan_bound 保持 false，不提供"永远 ok"假执行器）
      throw new Error('缓存类别 ' + String(kind) + ' 无生产 executor（未实现证据源）');
    }
    // ── hardening P0-3：无论现场是否已空，**都必须**具备存储端口与有效票据 ──
    // 旧实现在已空路径上"任一缺失即直接返回成功"，使 executor 在运行期可退化成
    // 无票成功——与"必须经持票执行端口"的冻结语义冲突。
    const storage = getStorage();
    if (!storage || typeof storage.clearCachesAndDerivatives !== 'function') {
      throw new Error('view cache 执行缺少存储端口（clearCachesAndDerivatives），拒绝裸文件事务');
    }
    if (!ticket || !ticket.token) {
      throw new Error('view cache 执行缺少能力票据，拒绝无票清缓存');
    }
    // 时间由协调器**单次冻结**注入（hardening P1）。复用 kernel 的权威 ISO 校验器
    // （`z.string().datetime()` 同时做正则与**日历合法性**校验，`2026-99-99T99:99:99Z`
    // 会被拒）——手写正则挡不住这种值。缺失或非法即抛错，不再自取系统时间。
    const nowParsed = B.Iso && B.Iso.safeParse ? B.Iso.safeParse(ticket.now) : null;
    if (!nowParsed || nowParsed.success !== true) {
      throw new Error('view cache 执行缺少合法冻结时间（ticket.now 须为合法 ISO 时间戳），拒绝自取系统时间');
    }
    const stamp = ticket.now;
    // 前像 CAS：当前现场必须等于冻结前像，或已严格为空
    const entries = Array.isArray(locator && locator.entries) ? locator.entries : [];
    const frozenBefore = typeof locator?.before_commitment === 'string'
      ? locator.before_commitment : null;
    const current = scan();
    const isEmptyNow = current.length === 0
      || (current.length === 1 && (() => {
        try { return isViewCacheEmptyFile(fs.readFileSync(viewCacheFile)); } catch { return false; }
      })());
    if (!isEmptyNow) {
      const currentSha = current[0] ? current[0].before_sha256 : null;
      const frozenSha = entries[0] ? entries[0].before_sha256 : null;
      if (frozenBefore === null || currentSha !== frozenSha
        || B.computeViewCacheBeforeCommitment(current) !== frozenBefore) {
        throw new Error('view cache 前像漂移（当前现场与冻结定位符不一致），拒绝覆盖（fail-closed）');
      }
    }
    // ── 持票执行（已空时为幂等重放，端口返回 changed=false）──
    const receipt = storage.clearCachesAndDerivatives({
      erasure_request_id: ticket.requestId,
      expected_execution_version: ticket.executionVersion,
      now: stamp,
    }, ticket.token);
    // ── 执行后活体重读（不信回执）──
    const after = scan();
    const emptyAfter = after.length === 0
      || (after.length === 1 && (() => {
        try { return isViewCacheEmptyFile(fs.readFileSync(viewCacheFile)); } catch { return false; }
      })());
    if (!emptyAfter) {
      throw new Error('view cache 执行后活体重读非空（fail-closed）');
    }
    return {
      // changed 取真实端口回执，不固定 false
      changed: !!(receipt && receipt.changed === true),
      verified_empty: true,
      after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT,
    };
  };
}

/**
 * D3b-6-5b：**缓存活体 verifier 工厂**（阶段封位与最终终验两次调用，均重读真实现场）。
 *
 * hardening P0-2：verifier 回报 `after_commitment`（真实类为当前空态承诺，
 * gap 类为 null）——收尾重验据此与哨兵终态承诺**逐字比对**，不得只看 `ok=true`。
 *
 * @param {string} viewCacheFile `<dataDir>/view-cache.json`
 * @returns {(kind:string) => {ok:boolean, reason?:string, after_commitment?:string|null}}
 */
function createCacheKindVerifier(viewCacheFile) {
  return function verifyCacheKindLive(kind) {
    if (kind !== 'view_cache') {
      // 未实现四类：无 verifier（plan_bound 保持 false，不提供"永远返回 ok"假 verifier）
      return { ok: false, reason: 'no_production_verifier', after_commitment: null };
    }
    let st = null;
    try { st = fs.lstatSync(viewCacheFile); } catch (e) {
      if (e && e.code === 'ENOENT') {
        // 文件已删 = 空态；回报空态承诺供收尾比对
        return { ok: true, after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT };
      }
      return { ok: false, reason: 'unreadable:' + (e && e.code), after_commitment: null };
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, reason: 'not_regular_file', after_commitment: null };
    }
    let bytes;
    try { bytes = fs.readFileSync(viewCacheFile); } catch (e) {
      return { ok: false, reason: 'read_failed:' + (e && e.code), after_commitment: null };
    }
    return isViewCacheEmptyFile(bytes)
      ? { ok: true, after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT }
      : { ok: false, reason: 'not_empty', after_commitment: null };
  };
}

/* ─────────── D3b-6-5：workspace_content 组三件套（真实接线） ─────────── */

/**
 * workspace kind 的**活体集合**——直接由 kernel 权威常量 `WORKSPACE_CONTENT_KINDS`
 * 构造（M4 最终复验 §3：删除第二份手写五类字面量，杜绝与 kernel 漂移）。
 * 初始化时 fail-closed 核对：kernel 常量缺失/为空/含未知成员即抛错，绝不带病启动。
 */
const WORKSPACE_KIND_SET = (() => {
  const kinds = B && B.WORKSPACE_CONTENT_KINDS;
  if (!Array.isArray(kinds) || kinds.length === 0) {
    throw new Error('erasure-runtime 初始化失败：kernel 未导出 WORKSPACE_CONTENT_KINDS（workspace 判定权威缺失）');
  }
  const seen = new Set();
  for (const k of kinds) {
    if (typeof k !== 'string' || k.length === 0) {
      throw new Error('erasure-runtime 初始化失败：WORKSPACE_CONTENT_KINDS 含非法成员=' + String(k));
    }
    if (seen.has(k)) {
      throw new Error('erasure-runtime 初始化失败：WORKSPACE_CONTENT_KINDS 含重复成员=' + k);
    }
    seen.add(k);
  }
  return new Set(kinds);
})();

/**
 * D3b-6-5（路径 A）：`workspace_content` 组 **scanner**。
 *
 * 为什么该组需要独立 scanner：此前该组四项恒假（coordinator 硬编码返回），
 * 而这四个 kind 是**真实对象类型**（`objects.ts` 独立 Schema）且有**独立引用语义**
 * （`message.thread_id` 是 `required-uuid`：不可置空，必须随线程删除）。
 * 它们实际由 authoritative 的 `target_groups[].object_ids` 统一携带、走同一个
 * `eraseDomainObjects` 端口擦除——即"对象已被擦，但没有独立证据证明这件事"。
 * 本 scanner 补上这份独立证据：prepare 期把本组覆盖的线程/对象/计数冻结成
 * `workspace_locator`，供崩溃恢复与能力门使用。
 *
 * 语义（与 view_cache scanner 同口径）：
 *  - 读不到对象一律阻断（**不可检查 ≠ 不存在**，不得 fail-open 成空集）；
 *  - 空数组合法 = 已运行且证明无 workspace 对象（可信空集）；
 *  - `thread_message_counts` 按线程聚合本组成员数（drift 检测基线，
 *    与登记 scope_snapshot 的 `thread_message_counts` 同源）。
 *
 * **P0-2（复判修正）：scanner 必须按本次 scope 过滤，不得扫全库。**
 * hard_delete 合法支持 `single_object` 与 `conversation_thread`——范围外的
 * workspace 对象（例如另一条对话线程）若被错误冻结进本组 locator，将来接入
 * executor 后又会因不属于 `authoritative_object_ids` 而被拒，形成
 * "能扫描但不能执行"的半死状态。现改为按调用方传入的成员集合过滤：
 *  - `scopeObjectIds`（本次擦除权威成员集，通常来自 scope_snapshot）：
 *    只有落在其中的四类对象才进 locator；
 *  - 范围外的四类对象一律**不纳入**，即保留为 survivor；
 *  - `scopeObjectIds` 缺席时 fail-closed 拒绝扫描（不得退化为全库）。
 *
 * @param {() => object} getStorage 返回当前 JsonFileStorage
 * @returns {(opts?:{scopeObjectIds?: readonly string[]}) => {thread_ids:string[], object_ids:string[], thread_message_counts:Record<string,number>, skipped_out_of_scope:number}}
 */
function createWorkspaceContentScanner(getStorage) {
  return function scanWorkspaceContent(opts) {
    const storage = getStorage();
    if (!storage || typeof storage.getAllObjects !== 'function') {
      throw new Error('workspace scanner 缺存储读取端口（getAllObjects），不可检查');
    }
    // P0-2：成员集合必须显式传入。缺席即拒绝——不得退化为"扫全库"。
    const scopeIds = opts && Array.isArray(opts.scopeObjectIds) ? opts.scopeObjectIds : null;
    if (!scopeIds) {
      throw new Error('workspace scanner 缺 scopeObjectIds（本次擦除成员集合），拒绝扫描（不得退化为全库）');
    }
    const inScope = new Set(scopeIds);
    let objects;
    try {
      objects = storage.getAllObjects();
    } catch (e) {
      throw new Error('workspace scanner 读取对象失败（' + (e && e.code ? e.code : e && e.message) + '）');
    }
    const threadIds = [];
    const objectIds = [];
    const counts = {};
    let skipped = 0;
    for (const o of objects) {
      if (!o || !WORKSPACE_KIND_SET.has(o.type)) continue;
      // P0-2：范围外四类对象一律不纳入（保留为 survivor）
      if (!inScope.has(o.id)) { skipped += 1; continue; }
      objectIds.push(o.id);
      if (o.type === 'conversation_thread') threadIds.push(o.id);
      // 成员归属线程：线程自身、message/turn 的 thread_id、context_input 的 scope_ref
      const rec = o;
      let owner = null;
      if (o.type === 'conversation_thread') owner = o.id;
      else if (typeof rec.thread_id === 'string') owner = rec.thread_id;
      else if (typeof rec.scope_ref === 'string') {
        const m = /^conversation_thread:(.+)$/.exec(rec.scope_ref);
        if (m) owner = m[1];
      }
      if (owner) counts[owner] = (counts[owner] || 0) + 1;
    }
    return {
      thread_ids: threadIds.sort(),
      object_ids: objectIds.sort(),
      thread_message_counts: counts,
      skipped_out_of_scope: skipped,
    };
  };
}

/**
 * D3b-6-5：`workspace_content` 组 **executor**（逐类端口，与 cache 组同构）。
 *
 * **设计要点（为什么不是"再擦一次"）**：workspace 四类的物理擦除在阶段 2
 * （business_erased）已由 `storage.eraseDomainObjects` 完成——该端口按对象 ID
 * 擦除、不区分 type，而 `authoritative_business_content` 的 `target_groups[]
 * .object_ids` 本就包含全部 scope 成员（含 workspace 对象）。这是既有事实。
 *
 * 若本 executor 再发起一次 `eraseDomainObjects`，会产生**重复审计事件**与
 * 二次 generation 推进，且需要 `audit_triple`/`plan_commitment`/`unlink` 等一整套
 * 仅协调器持有的上下文——runtime 无从正确拼装。
 *
 * 因此本端口的职责是**核验型执行**：
 *  ① 持票（无票据即拒，与 cache executor 同口径，不得 fail-open）；
 *  ② 核本组 frozen `object_ids` **确实被阶段 2 的同一次擦除覆盖**——
 *     即 frozen 集合是 authoritative 冻结集合的子集（`authoritative_object_ids`
 *     由 locator 携带，缺失即拒绝：不得假设"反正会被覆盖"）；
 *  ③ 现场已无 frozen 对象（零残留）时回报 verified_empty；
 *     若现场仍有 frozen 对象，说明阶段 2 未覆盖本组——**如实报 not_cleaned**，
 *     绝不伪造"已清空"。
 *
 * @param {object} p
 * @param {() => object} p.getStorage 返回当前 JsonFileStorage
 * @returns {(locator:object, ticket:object) => {changed:boolean, verified_empty:boolean, reason?:string}}
 */
function createWorkspaceContentExecutor(getStorage) {
  return function clearWorkspaceContentKind(locator, ticket) {
    const storage = getStorage();
    if (!storage || typeof storage.getAllObjects !== 'function') {
      throw new Error('workspace executor 缺存储读取端口（getAllObjects），拒绝执行');
    }
    if (!ticket || !ticket.token) {
      // 无票据一律拒绝（与 cache executor 同口径：不得 fail-open）
      throw new Error('workspace 执行缺少能力票据，拒绝无票执行');
    }
    const objectIds = Array.isArray(locator && locator.object_ids) ? locator.object_ids : [];
    if (objectIds.length === 0) {
      // 可信空集：scanner 已证明无 workspace 对象，无需任何动作
      return { changed: false, verified_empty: true };
    }
    // ① frozen 集合必须被 authoritative 的同一次擦除覆盖（子集核验）。
    //    locator.authoritative_object_ids 缺失即拒绝——不得假设"反正会被覆盖"。
    const authIds = Array.isArray(locator && locator.authoritative_object_ids)
      ? locator.authoritative_object_ids : null;
    if (!authIds) {
      throw new Error('workspace executor 缺 authoritative_object_ids，无法证明本组已被同次擦除覆盖');
    }
    const authSet = new Set(authIds);
    const uncovered = objectIds.filter((id) => !authSet.has(id));
    if (uncovered.length > 0) {
      throw new Error('workspace executor 发现 ' + uncovered.length
        + ' 个对象未被 authoritative 同次擦除覆盖，拒绝伪造已清空');
    }
    // ② 现场零残留核验（阶段 2 已执行则此处应为空）
    let objectsNow;
    try { objectsNow = storage.getAllObjects(); } catch (e) {
      throw new Error('workspace executor 读取现场失败（' + (e && e.message) + '）');
    }
    const residue = objectsNow.filter((o) => o && authSet.has(o.id)
      && objectIds.indexOf(o.id) >= 0);
    if (residue.length > 0) {
      // 如实报未清空（不抛错：由协调器按 reason 归一化为稳定码，与 cache verifier 同口径）
      return { changed: false, verified_empty: false, reason: 'not_cleared:' + residue.length };
    }
    return { changed: true, verified_empty: true };
  };
}

/**
 * D3b-6-5：`workspace_content` 组 **verifier**（活体重读副本桶）。
 *
 * 与 authoritative 的 `assertBusinessResidueAbsent` 同口径，但**只核本组**：
 *  ① 本组冻结 object_ids 全部消失（不得有残留对象）；
 *  ② 入向引用闭包无 unlink/blocking 残留（`message.thread_id` 为 required-uuid，
 *     必须随线程删除而非置空——残留即引用悬空，fail-closed）；
 *  ③ 每线程成员计数归零（drift 基线收敛）。
 *
 * 返回 `ok:false` 时不抛错：协调器按 reason 归一化为稳定错误码（与 cache
 * verifier 同口径，便于阶段封位与终验共用同一判定）。
 *
 * @param {() => object} getStorage 返回当前 JsonFileStorage
 * @returns {(locator:object) => {ok:boolean, reason?:string}}
 */
function createWorkspaceContentVerifier(getStorage) {
  return function verifyWorkspaceContentLive(locator) {
    const storage = getStorage();
    if (!storage || typeof storage.getAllObjects !== 'function') {
      return { ok: false, reason: 'no_storage_read_port' };
    }
    const frozen = new Set(
      Array.isArray(locator && locator.object_ids) ? locator.object_ids : [],
    );
    let objectsNow;
    try { objectsNow = storage.getAllObjects(); } catch (e) {
      return { ok: false, reason: 'read_failed:' + (e && e.code ? e.code : 'unknown') };
    }
    // ① 残留对象（含"内容已改得不再引用目标"的假残留形态）
    if (objectsNow.some((o) => o && frozen.has(o.id))) {
      return { ok: false, reason: 'residue_object' };
    }
    // ①b **同 scope 新对象残留**（复判 P0-1 修正，二次修正见 P0-3）。
    //
    // 为什么需要这条：仅核 frozen 集合消失是不够的——封位后第三方可能写回**新的**
    // 四类对象（UUID 不同），那同样是"本次擦除目标仍能在现场找到"。
    //
    // **必须按归属 scope 判定，不得因任意 workspace 对象存在就拒**（复判 P0-3）：
    // hard_delete 合法支持 `single_object` / `conversation_thread`，范围外的对话线程
    // （survivor）本就应保留。旧实现把现场所有四类对象一律判残留，导致 scoped
    // hard-delete 在 terminalVerify / 重启收敛阶段**被合法幸存数据永久阻断**。
    //
    // 判定归属（命中任一即属本次 scope，判残留）：
    //  - frozen ID 自身重新出现（① 已覆盖，此处不再重复）；
    //  - `message` / `conversation_turn` 的 `thread_id` 命中冻结线程；
    //  - `conversation_thread` 自身 id 命中冻结线程；
    //  - `context_input` 的 `scope_ref` 形如 `conversation_thread:<冻结线程>`。
    // 范围外对象（thread_id / scope_ref 不指向任何冻结线程）一律不判残留。
    //
    // frozen 为空集（本组无目标）时不适用——那说明本次 scope 内本组就没有对象，
    // 不能因别处的对象误判本组未清空。
    if (frozen.size > 0) {
      const frozenThreads = new Set(
        Array.isArray(locator && locator.thread_ids) ? locator.thread_ids : [],
      );
      const inScope = (o) => {
        if (!o) return false;
        if (WORKSPACE_KIND_SET.has(o.type) === false) return false;
        const rec = o;
        // thread_id 命中冻结线程（message / conversation_turn）
        if (typeof rec.thread_id === 'string' && frozenThreads.has(rec.thread_id)) return true;
        // scope_ref 指向冻结线程（context_input）
        if (typeof rec.scope_ref === 'string') {
          const m = /^conversation_thread:(.+)$/.exec(rec.scope_ref);
          if (m && frozenThreads.has(m[1])) return true;
        }
        // 线程自身在冻结集合内
        if (o.type === 'conversation_thread' && frozenThreads.has(o.id)) return true;
        return false;
      };
      const kindResidue = objectsNow.filter(inScope);
      if (kindResidue.length > 0) {
        return {
          ok: false,
          reason: 'kind_residue:' + kindResidue.length,
          residue_ids: kindResidue.map((o) => o.id),
        };
      }
    }
    // ② 入向引用闭包：不得有 unlink（悬空引用）或 blocking（必填引用指向已删对象）
    if (frozen.size > 0) {
      let reClosure = null;
      try {
        reClosure = B.computeInboundReferenceClosure({ objects: objectsNow, deletedIds: frozen });
      } catch (e) {
        return { ok: false, reason: 'closure_failed:' + (e && e.code ? e.code : 'unknown') };
      }
      if ((reClosure.unlink && reClosure.unlink.length > 0)
        || (reClosure.blocking && reClosure.blocking.length > 0)) {
        return { ok: false, reason: 'inbound_reference_residue' };
      }
    }
    // ③ 每线程成员计数归零（drift 基线收敛）
    const counts = (locator && locator.thread_message_counts) || {};
    for (const tid of Object.keys(counts)) {
      if (objectsNow.some((o) => o && o.type === 'conversation_thread' && o.id === tid)) {
        return { ok: false, reason: 'thread_residue:' + tid };
      }
    }
    return { ok: true, reason: 'verified_empty' };
  };
}

/** 创建擦除运行时。 */
function createErasureRuntime({ userDataDir, storage, safeStorage, gate, registry, migrationId, bootstrapDecision }) {
  if (!userDataDir || typeof userDataDir !== 'string') {
    throw new Error('createErasureRuntime 需要 userDataDir');
  }
  if (!storage || typeof storage !== 'object') {
    throw new Error('createErasureRuntime 需要 JsonFileStorage 实例');
  }
  if (!safeStorage || typeof safeStorage.encryptString !== 'function') {
    throw new Error('createErasureRuntime 需要 Electron safeStorage');
  }
  const dataDir = path.join(userDataDir, 'growth-data');
  const configDir = path.join(userDataDir, 'config');
  const backupDir = path.join(userDataDir, 'backups');
  const quarantineDir = path.join(userDataDir, 'quarantine');

  const protector = KP.createSafeStorageKeyProtector(safeStorage);
  // P0-1：启动门优先使用进程级单例；缺省时才自建（隔离测试/独立进程场景）
  const maintenanceGate = gate || Maintenance.createErasureMaintenanceGate();
  const bundle = require('../../vendor/kernel-main.cjs');
  const capabilityRegistry = registry || bundle.createErasureCapabilityRegistry();
  storage.bindErasureCapabilityRegistry(capabilityRegistry);

  const quarantineSeal = SafeSeal.createProtectedSeal(protector);
  const quarantineStore = new Quarantine.QuarantineStore(quarantineDir, {
    migrationId: migrationId || 'production',
    seal: quarantineSeal.seal,
    open: quarantineSeal.open,
    alg: quarantineSeal.alg,
  });
  const backupService = new Backup.EncryptedBackupService(backupDir, {
    protector,
    creationGate: {
      assertAllowed: () => {
        // erasure 维护期禁止新建备份（保守策略，防止数据在擦除中被带出）
        const snap = maintenanceGate.snapshot();
        if (snap && snap.in_progress) {
          const err = new Error('擦除执行期间禁止新建备份');
          err.code = 'ERR_ERASURE_IN_PROGRESS';
          throw err;
        }
      },
    },
  });

  // P0-1：启动门优先复用主进程已运行的 bootstrap 结果；缺省（独立进程）时运行一次。
  // 只读分类 + 挂持久门；不自动续跑/中止——由 IPC 显式驱动。
  const boot = bootstrapDecision || Bootstrap.erasureBootstrap(dataDir, { gate: maintenanceGate, protector, configDir });
  if (!boot || typeof boot.decision !== 'string') {
    throw new Error('erasureBootstrap 未返回分类结果');
  }

  // D3b-6-5b-2 hardening-2（复判 P0-1）：非物化证明**不在运行时做源码扫描**。
  // 打包应用不保证携带 packages/*/src、apps/*/src 完整源码树，且 readdir 失败与
  // 根缺失曾被静默忽略（零扫描也 ok）。现改为：
  //   - 构建/verify 阶段扫描并生成随包固化的写点清单 commitment；
  //   - 运行时只该校验（见 docs/HANDOVER.md 的本片记录）。
  // 此处保留调用仅为记录"运行时不再扫描"这一事实，不再产生 fail-closed。
  const producerGateNote = assertNoProducerForNotMaterializedKinds();
  if (producerGateNote.reason !== 'runtime-source-scan-removed:see-build-time-manifest') {
    throw new Error('非物化证明守卫口径已变更，拒绝按未知理由构造运行时');
  }

  // quarantine 可信扫描器（coordinator 与 preview 共用；无文件 = 空数组）
  function listQuarantineLocators() {
    const file = quarantineStore.file;
    if (file && fs.existsSync(file)) {
      return [{ kind: 'migration_quarantine', ref: path.relative(dataDir, file) || 'quarantine.json' }];
    }
    return [];
  }

  const coordinator = EC.createErasureCoordinator({
    dataDir,
    configDir,
    storage,
    gate: maintenanceGate,
    registry: capabilityRegistry,
    protector,
    // hardening-13：重启后 bootstrap 已 adoptPersistent 的门句柄必须作为默认句柄交给
    // 协调器——续跑至收敛（或 abort cleanup）时 gate.release 校验句柄身份，缺它会在
    // 最后一步报 ERR_ERASURE_GATE_HANDLE，导致业务写被永久维护门锁死。
    gateHandle: (boot && boot.gate && boot.gate.adopted && boot.gate.handle)
      ? boot.gate.handle
      : null,
    // E2E 缺口修正：journal/stage_results/receipt 的时间戳全部是 zod Iso 字符串，
    // 必须注入 ISO 字符串而非 Date（verify 夹具恒传字符串 now，此缺口仅真机暴露）。
    now: () => new Date().toISOString(),
    randomUuid: () => crypto.randomUUID(),
    listActiveBackups: () => backupService.listBackups().filter((b) => b.status === 'active'),
    // D3b-6-1 closeout P0-2/P0-3：明文/临时/恢复副本 locator 的**可信扫描器**
    // （D3b-3 §2 签认：无扫描器 → 备份副本组不可用 fail-closed）。实现提取为模块级
    // createPlaintextRecoveryScanner（closeout-3：专项动态用例直接调用生产 scanner，
    // 不得在脚本里复制一份）。固定根 = userData/backups-plaintext（与
    // deletionRunner.baseDir 同根）。
    listPlaintextRecoveryLocators: createPlaintextRecoveryScanner(
      path.join(userDataDir, 'backups-plaintext'),
    ),
    listQuarantineLocators,
    quarantineStore,
    // D3b-6-1：备份组的执行器与活体验证器此前未注入协调器——runtime 构造了
    // backupService 实例却没传下去，导致 backup_and_recovery 的 executor/verifier
    // 恒假、能力门永远缺组（D3b-6-0 基线如实记录为 scanner 真/executor 假/verifier 假）。
    // 现真实注入：settleBackups 会走 batchRevokeForErasure 真事务分支
    // （不再落到"无服务 + 冻结候选集必须为空"的兜底），verifyCopyGroupsLive 也能调
    // verifyErasureRevocation 做活体终验（status/wrapped_dek/凭证/零 active）。
    backupService,
    // D3b-6-1：明文/临时/恢复文件删除器（ErasureDeletionRunner）。固定导出目录为
    // userData/backups-plaintext（与 D2-3 明文备份落位同根），manifestsDir 存删除账本。
    // now 不显式注入：ErasureDeletionRunner 契约是 () => new Date()（返回 Date 而非
    // ISO 字符串，与 journal/receipt 的 zod Iso 不同），由其自带默认生效即可。
    // D3b-6-1（N8 教训）：runtime 内严禁出现裸 `new Date()` 字面量——D3b-5 的 N8 静态
    // 守卫正是用它抓住"注入 Date 而非 ISO 字符串"的真机缺口，不能为了本模块便利破门。
    deletionRunner: new Backup.ErasureDeletionRunner({
      manifestsDir: path.join(userDataDir, 'erasure-delete-manifests'),
      baseDir: path.join(userDataDir, 'backups-plaintext'),
    }),
    // D3b-6-5b：缓存组逐类端口（取代无参布尔端口 `clearRuntimeCaches`）。
    // 布尔端口返回字符串数组即宣称"其余四类已清"，正是设计 v0.3 §4 要废除的虚假通路。
    //
    // D3b-6-5b-2（v0.2 §2/§4）：四类 gap 升级为**版本化非物化证明**——
    // `not_materialized` + `matrix_version`（逐字 = ERASURE_MATRIX_VERSION）。
    // 旧值 `no_production_provider` 不再是新计划的合法值。证明从 registry
    // 显式声明派生（不由"未注册补集"推导），且必须与 `cacheProviderStatus`
    // 查询结果一致——不一致即 fail-closed（防声明与注册表漂移）。
    listCacheLocators: () => createCacheLocatorsLister(dataDir)(),
    // D3b-6-5b hardening P0-3：view_cache 执行**经存储层持票事务端口**，不写裸文件事务。
    // 票据由协调器在阶段 5 调用时作为第三参传入（协调器持有 issueStageToken 与
    // requestId/executionVersion，runtime 无法自取）。
    clearCacheKind: createCacheKindExecutor({
      viewCacheFile: path.join(dataDir, 'view-cache.json'),
      getStorage: () => storage,
    }),
    verifyCacheKindLive: createCacheKindVerifier(path.join(dataDir, 'view-cache.json')),
    // D3b-6-5（路径 A）：workspace_content 组三件套。此前该组四项恒假，而四个 kind
    // 是真实对象类型且有独立引用语义（message.thread_id required-uuid），实际由
    // authoritative 的 target_groups[].object_ids 统一携带——"对象已被擦却没有
    // 独立证据"。现补独立 scanner/executor/verifier，让 plan_bound 由本组自己的
    // 冻结定位符证明，不冒用邻组条目。
    scanWorkspaceContent: createWorkspaceContentScanner(() => storage),
    clearWorkspaceContentKind: createWorkspaceContentExecutor(() => storage),
    verifyWorkspaceContentLive: createWorkspaceContentVerifier(() => storage),
    // legacy-soft 专用（v0.3 §7）：已落盘的旧 prepared/committing 计划无 cache_locators，
    // 重启后仍走旧路径。**新计划不得选用**；hard-delete 字段缺席一律拒绝。
    // 退场条件：证明不存在任何仍可续跑且缺该字段的 journal/槽现场后，另行裁决删除。
    //
    // hardening P0-1：此处返回的是**待尝试的清理动作名**，**不是活体证据**。
    // 旧实现把它的字符串返回值在协调器侧升级为 `verified_empty:true` +
    // `after_commitment: VIEW_CACHE_EMPTY_COMMITMENT` —— 那正是本片要消灭的声明式
    // 自证：四类根本没有 scanner/verifier，却获得了"已核空"证据。
    // 现语义收紧为：协调器只能把它当作"尝试过的类别"，**不得据此写 verified 证据**；
    // 四类一律记 `evidence_gap`。
    legacyClearRuntimeCaches: () => [
      'session_projection',
      'derived_index',
      'export_cache',
      'coordinator_temp',
    ],
  });

    const reader = createReceiptReader({ dataDir, configDir, protector });

  return Object.freeze({
    dataDir,
    configDir,
    backupDir,
    quarantineDir,
    storage,
    gate: maintenanceGate,
    registry: capabilityRegistry,
    protector,
    backupService,
    quarantineStore,
    listQuarantineLocators,
    coordinator,
    hmacKeyStore: reader.hmacKeyStore,
    evidenceBodyStore: reader.evidenceBodyStore,
    readReceiptView: reader.readReceiptView,
    bootstrapDecision: boot.decision,
    bootstrapSubReason: boot.sub_reason || null,
    HARD_DELETE_BLOCKED_CODE,
  });
}

/**
 * 回执读取器工厂（hardening-4）：从 runtime 提取，使真实磁盘现场（缺失/损坏/
 * DEK 吊销/HMAC 密钥不可用）可在测试中用测试保护器直测生产代码。
 * @param {object} p {dataDir, configDir, protector}
 * @returns {{readReceiptView, hmacKeyStore, evidenceBodyStore}}
 */
function createReceiptReader({ dataDir, configDir, protector }) {
  const bundle = require('../../vendor/kernel-main.cjs');
  const hmacKeyStore = HmacKeys.createHmacKeyStore({
    configDir,
    protector,
    now: () => new Date().toISOString(), // keyRecord.created_at 是 Iso 字符串（receipt credential）
  });
  const evidenceBodyStore = EvidenceStore.createEvidenceBodyStore({
    dataDir,
    protector,
    now: () => new Date().toISOString(),
  });

  /**
   * 只读回执视图（S5）：读取回执 + 派生验证四态（verified/evidence_revoked/
   * evidence_absent/key_unavailable）。不返回证据体明文、不返回 HMAC 密钥。
   *
   * hardening-4 P0-2：openEvidence 已区分"文件不存在（null）"与"损坏（抛错）"。
   * 只有明确文件缺失才进入 evidence_absent；信封损坏/解密失败/Schema 错误必须
   * 传播为稳定 ERR_ERASURE_EVIDENCE_CORRUPT（由 classifyCompletedReceipt 分流为
   * receipt_error），绝不降格为合法 absent 掩盖密文篡改或存储损坏。
   * @param {string} receiptId
   * @returns {object|null} 回执视图或 null（回执文件本身不存在）
   */
  function readReceiptView(receiptId) {
    const receipt = Receipts.readReceipt(dataDir, receiptId);
    if (!receipt) return null;
    let hmacKey = null;
    try {
      hmacKey = hmacKeyStore.loadExisting().key;
    } catch {
      // HMAC 密钥不可用（未签发/丢失/损坏）→ key_unavailable 稳定态
    }
    let evidenceBody = null;
    try {
      evidenceBody = evidenceBodyStore.openEvidence(receipt.erasure_request_id);
    } catch (e) {
      const inner = e && typeof e.code === 'string' ? e.code : 'ERR_ERASURE_EVIDENCE_CORRUPT';
      const err = new Error('证据体开封失败（' + inner + '）：密文损坏或存储不一致');
      err.code = 'ERR_ERASURE_EVIDENCE_CORRUPT';
      throw err;
    }
    const verification = bundle.verifyErasureReceipt({ receipt, hmacKey, evidenceBody });
    return {
      receipt: {
        id: receipt.id,
        schema: receipt.schema,
        created_at: receipt.created_at,
        erasure_request_id: receipt.erasure_request_id,
        scope_kind: receipt.scope_kind,
        hard_delete: receipt.hard_delete,
        cutoff_generation: receipt.cutoff_generation,
        cutoff_event_seq: receipt.cutoff_event_seq,
        completed_at: receipt.completed_at,
        groups: receipt.groups,
        legacy_archive_status: receipt.legacy_archive_status,
        backup_status: receipt.backup_status,
        credential: {
          alg: receipt.credential.alg,
          key_id: receipt.credential.key_id,
          issued_at: receipt.credential.issued_at,
        },
      },
      verification,
    };
  }

  return { readReceiptView, hmacKeyStore, evidenceBodyStore };
}

/**
 * prepared + commitment=null 现场的恢复路由分类（hardening-4 P0-1a）。
 *
 * 该现场同时包含 awaiting_begin 与 abort_tuple 两种形态，只按 commitment 是否为空
 * 无法区分（abort 在状态 CAS 后清理失败留下的 abort_tuple 同样 commitment=null）。
 * 冻结口径（erasure-bootstrap §6.2 ②/④ 与 coordinator.classifyAbort 同源）：
 *  - abort_tuple：request=recorded/withdrawn 且 version === baseline+1（begin 的状态
 *    CAS 已提交）→ 幂等续完 abort cleanup，target 必须等于请求当前冻结终态；
 *  - awaiting_begin：version === baseline（begin 未发生）→ reconfirm；
 *  - 其余（含 processing——那是 resume 的领域，由调用方先行分流）→ invalid。
 * @param {object} journal ErasureJournal.readErasureJournal 的 {data}（phase/prepared）
 * @param {object} req erasure_request 当前态
 */
function classifyPreparedResume(journal, req) {
  const baseline = journal && journal.data ? journal.data.plan_body_baseline : null;
  const status = req ? req.request_status : null;
  const version = req ? req.execution_version : null;
  if (
    (status === 'recorded' || status === 'withdrawn')
    && Number.isInteger(baseline) && baseline >= 0
    && typeof version === 'number'
    && req.execution_plan_commitment == null
  ) {
    if (version === baseline + 1) return { action: 'abort', target: status };
    if (version === baseline) return { action: 'reconfirm', target: null };
  }
  return { action: 'invalid', target: null };
}

/**
 * 只读投影：单个擦除请求的 UI 视图（脱敏：不下发 reason 正文、不返回任何 plan/DEK/票据）。
 * @returns {object|null} 请求投影或 null（不存在）
 */
function requestToView(req, journal, bootDecision) {
  if (!req) return null;
  const j = journal;
  const view = {
    id: req.id,
    scope_kind: req.scope_kind,
    subject_ref: req.subject_ref,
    request_status: req.request_status,
    execution_state: req.execution_state || null,
    execution_availability: req.execution_availability,
    execution_note: req.execution_note || null,
    execution_version: req.execution_version,
    hard_delete: !!req.hard_delete,
    requested_at: req.requested_at || req.created_at,
    cutoff_generation: req.cutoff_generation ?? null,
    cutoff_event_seq: req.cutoff_event_seq ?? null,
    // reason 是可擦内容体：UI 不展示正文，只显示"已填写/未填写"最小事实
    has_reason: typeof req.reason === 'string' && req.reason.length > 0,
    // 只读状态徽标用
    completed_at: req.completed_at || null,
    withdrawn_at: req.withdrawn_at || null,
    receipt_ref: req.receipt_ref || null,
  };
  // journal 阶段（仅 processing 相关时附加；UI 据此渲染 S4/S6）
  if (j && j.data && j.data.phase) {
    view.journal_phase = j.data.phase;
    view.current_stage = j.data.current_stage || null;
    view.recovery_required = view.execution_state === 'recovery_required'
      || (j.data && j.data.recovery_required === true);
  }
  // 启动分类（runtime 创建时的 bootstrap decision）作为 availability 的补充事实
  view.bootstrap_decision = bootDecision || null;
  return view;
}

/**
 * 只读闭包预览（D3b-5 S3-a）。在 execute 之外生成脱敏预览：目标/引用/备份/
 * quarantine/命令键/矩阵差异的**计数**，不落盘、不创建执行现场、不返回任何
 * 可关联正文的枚举（引用闭包只给计数，不给 object_id/field）。
 *
 * 注意：这不是权威规划（权威规划在 coordinator.prepare 内，含 drift 检测与
 * 计划体密封）；矩阵差异是提示性的，execute 时的权威检测仍可拒绝。
 * @param {object} p {storage, req, listActiveBackups, listQuarantineLocators}
 */
function buildErasurePreview({ storage, req, listActiveBackups, listQuarantineLocators }) {
  const B = require('../../vendor/kernel-main.cjs');
  const objects = storage.getAllObjects();
  const triples = storage.getEventTriples ? storage.getEventTriples() : [];
  const snapshot = req.scope_snapshot || null;
  const registeredIds = snapshot && Array.isArray(snapshot.scope_object_ids) ? snapshot.scope_object_ids : [];
  // 成员集口径与 coordinator prepare 一致：登记范围 + 知识级联（eraseMemberIds）。
  // 否则 preview 成员数只反映登记范围，与实际删除集合漂移（卡面第二部分）。
  const cascadeExtra = B.expandKnowledgeErasureCascade(objects, new Set(registeredIds));
  const memberIds = [...registeredIds, ...cascadeExtra];
  const memberSet = new Set(memberIds);
  const memberObjects = objects.filter((o) => memberIds.includes(o.id));
  const cutEvent = snapshot && Number.isInteger(snapshot.cutoff_event_seq) ? snapshot.cutoff_event_seq : null;

  // 入向引用闭包（只读；blocking 数量用于"阻断说明"）
  const closure = B.computeInboundReferenceClosure({ objects, deletedIds: memberSet });

  // 事件引用计数（排他 cutoff；只计 present link 命中成员）
  const referencingEvents = triples.filter((t) => {
    if (cutEvent === null) return false;
    if (t.envelope.ledger_seq >= cutEvent) return false;
    const link = t.link;
    if (!link || link.link_status === 'redacted') return false;
    return !!link.object_id && memberSet.has(link.object_id);
  });

  // 备份（可信来源枚举；无来源视为不可扫描，返回 null 供 UI 显示"缺组"）
  let activeBackupCount = null;
  if (typeof listActiveBackups === 'function') {
    const list = listActiveBackups();
    if (Array.isArray(list)) activeBackupCount = list.filter((b) => b.status === 'active').length;
  }

  // quarantine（可信扫描器枚举；无扫描器视为不可扫描）
  let quarantineLocatorCount = null;
  if (typeof listQuarantineLocators === 'function') {
    const list = listQuarantineLocators();
    if (Array.isArray(list)) quarantineLocatorCount = list.length;
  }

  // 命令键分类（Q9 默认 **blocking** 策略：无法归属的数量=真实 unmappable，
  // 供 UI 展示"阻断执行（默认）/ 一并墓碑化（需明确选择）"两项；可归属 scope 的
  // 键在任何策略下都墓碑化）。与 coordinator prepare 口径对齐：link 引用而台账缺失
  // 的键也计入 blocking（missing_idempotency_key，不受 Q9 策略影响——fail-closed）；
  // 同一命令多事件拆分的 ':i' 后缀键主键在台账中存在时不算缺失（E2E 缺口修正）。
  const ledgerKeys = typeof storage.getCommandIdempotencyKeys === 'function'
    ? storage.getCommandIdempotencyKeys()
    : [];
  const ledgerKeySet = new Set(ledgerKeys);
  const governanceKeys = new Set();
  const scopeCommandKeys = new Set();
  const referencedKeys = new Set();
  for (const t of triples) {
    const link = t.link;
    if (!link || typeof link.idempotency_key !== 'string') continue;
    const linkKey = link.idempotency_key;
    referencedKeys.add(linkKey);
    // 事件 link 存带后缀键（cmdKey:0 / cmdKey:cancel:goal / turn-uuid:complete:0），
    // 台账只存命令级主键。统一用 kernel 归一函数求主键（合法 token=整数|对象类型|
    // 封闭阶段词；非法段如 known:foreign → null，fail-closed），主键才是分类/草稿归属口径。
    const primary = B.resolveCommandPrimaryKey(linkKey, ledgerKeySet);
    if (link.link_kind === 'governance') {
      governanceKeys.add(linkKey);
      if (primary) governanceKeys.add(primary); // 治理命令主键同族保留（治理键永久保留立法）
    }
    if (link.object_id && memberSet.has(link.object_id)) {
      scopeCommandKeys.add(linkKey);
      if (primary) scopeCommandKeys.add(primary); // 归属 scope 的命令按主键墓碑化
    }
  }
  // 关联体引用但无法归一到任何台账主键（自身也不在台账）= 清单漂移，计入 blocking；
  // 可归一到台账主键的拆分后缀键不算缺失。
  const referencedMissingKeys = [...referencedKeys].filter(
    (k) => B.resolveCommandPrimaryKey(k, ledgerKeySet) === null,
  );
  const classified = B.classifyCommandKeys({
    entries: ledgerKeys.map((k) => ({ key: k, command: '' })),
    governanceKeys,
    scopeCommandKeys,
    referencedMissingKeys,
    policy: 'blocking', // 默认阻断：无法归属 → blocking（Q9 设计）
  });

  // 矩阵差异（提示性）：hard_delete 要求全部扩展组；子集擦除只提示实际在范围的组
  const matrixDiff = B.diffErasureCoverageMatrix({
    expandedTargetKinds: req.expanded_target_kinds || [],
    inScopeGroups: req.hard_delete ? undefined : [],
    hardDelete: !!req.hard_delete,
  });

  return {
    scope_kind: req.scope_kind,
    hard_delete: !!req.hard_delete,
    subject_ref: req.subject_ref,
    cutoff_generation: req.cutoff_generation ?? null,
    cutoff_event_seq: req.cutoff_event_seq ?? null,
    member_object_count: memberObjects.length,
    referencing_event_count: referencingEvents.length,
    inbound_reference_unlink_count: closure.unlink.length,
    inbound_reference_blocking_count: closure.blocking.length,
    active_backup_count: activeBackupCount,
    quarantine_locator_count: quarantineLocatorCount,
    command_tombstone_count: classified.tombstone.length,
    command_blocking_count: classified.blocking.length,
    command_keep_governance_count: classified.keep_governance.length,
    matrix_requires_reconfirm: matrixDiff.requiresReconfirm,
    matrix_missing_kinds: matrixDiff.missingKinds,
  };
}

/**
 * completed 请求的回执状态分流（hardening-3 P0-3）。
 *
 * D3b-4 立法顺序：Receipt 已耐久提交后请求才转 completed。因此
 * "request_status=completed + receipt_ref 在场但不可读" 或 "completed 但 receipt_ref 缺失"
 * 都是账实损坏/密钥问题的稳定错误，绝不是普通异步延迟——不得被吞成 null 让 UI 无限轮询。
 *
 * 分流：
 *  - receipt_ref 缺失 → { receipt_error: ERR_ERASURE_RECEIPT_MISSING }（账实损坏）；
 *  - receipt_ref 在场、文件缺失或解析损坏 → { receipt_error: 稳定码 }；
 *  - 合法回执 → { receipt: 视图 }，其 verification.state 四态
 *    （verified/evidence_revoked/evidence_absent/key_unavailable）照常返回，key_unavailable
 *    是合法展示态不是错误。
 * @param {object} req erasure_request 当前态
 * @param {(receiptId:string)=>object|null} readView runtime.readReceiptView
 */
function classifyCompletedReceipt(req, readView) {
  if (!req || !req.receipt_ref) {
    return {
      receipt_error: {
        code: 'ERR_ERASURE_RECEIPT_MISSING',
        message: '请求已标记完成但回执凭证缺失（账实不一致）；请停止使用并联系恢复流程',
      },
    };
  }
  try {
    const view = readView(req.receipt_ref);
    if (view) return { receipt: view };
    return {
      receipt_error: {
        code: 'ERR_ERASURE_RECEIPT_MISSING',
        message: '回执凭证文件缺失（账实不一致）；请停止使用并联系恢复流程',
      },
    };
  } catch (e) {
    const code = e && typeof e.code === 'string' ? e.code : 'ERR_ERASURE_RECEIPT_CORRUPT';
    return {
      receipt_error: {
        code,
        message: code === 'ERR_HMAC_KEY_UNAVAILABLE'
          ? '回执签名密钥不可用，暂时无法验签（密钥恢复后可重新验证）'
          : '回执凭证损坏或验签失败（账实不一致）；请停止使用并联系恢复流程',
      },
    };
  }
}

/**
 * 登记时的执行能力判定（E2E 暴露的链路断点修复）。
 *
 * 工厂 buildRequestErasure 恒产 requires_migration_and_activation（D1/D3b-0 口径，
 * "工厂不直接产出 ready"），而协调器 prepare 入口硬性要求对象字段 ready——此前全仓
 * 没有任何升级点，UI 登记的请求永远停在"本地数据尚未完成迁移与激活"，与 UI 设计稿
 * S2 的承诺（"完成迁移与激活后这里会出现执行入口"）矛盾，生产链路不可执行。
 *
 * 冻结口径：库已 triple_authoritative 且擦除启动分类 idle（无未决恢复现场）时，
 * 非 time_range 请求登记即 ready；其余一律保持工厂默认。time_range 恒不升级
 * （policy v2 前只登记不执行）。prepare 的全部硬资格检查（triple/门/journal/票据）
 * 仍由协调器 fail-closed——本判定只决定"是否给用户执行入口"，不放宽执行资格。
 * @param {object} p {ledgerMode, bootstrapDecision, scopeKind}
 * @returns {'ready'|null} 'ready'=主进程应在提交前覆盖工厂默认；null=保持默认
 */
function availabilityAtRegistration({ ledgerMode, bootstrapDecision, scopeKind }) {
  if (scopeKind === 'time_range') return null;
  if (ledgerMode !== 'triple_authoritative') return null;
  if (bootstrapDecision !== 'idle') return null;
  return 'ready';
}

const ERASURE_READY_NOTE = KernelBundle.EXECUTION_READY_NOTE;

module.exports = {
  createErasureRuntime,
  createReceiptReader,
  requestToView,
  buildErasurePreview,
  classifyCompletedReceipt,
  classifyPreparedResume,
  availabilityAtRegistration,
  ERASURE_READY_NOTE,
  HARD_DELETE_BLOCKED_CODE,
  // D3b-6-1 closeout-3：明文副本 scanner 工厂显式导出，供专项**直接调用生产实现**
  // （而不是在 verify 脚本里复制一份 lstat 逻辑——那只能证明副本正确）。
  createPlaintextRecoveryScanner,
  // D3b-6-5b：缓存组工厂显式导出，供专项直接调用生产实现（同 closeout-3 理由）
  createViewCacheScanner,
  createCacheKindExecutor,
  createCacheKindVerifier,
  isViewCacheEmptyFile,
  // D3b-6-5b-2：缓存定位符清单的生产工厂（专项直连生产实现）
  createCacheLocatorsLister,
  // D3b-6-5b-2 closeout：非物化证明的生产自检门（专项直连，不复制其逻辑）
  assertNoProducerForNotMaterializedKinds,
  // D3b-6-5：workspace_content 组工厂显式导出，供专项直接调用生产实现
  // （同 closeout-3 理由：脚本内不得复制一份 scanner/verifier 逻辑自证）
  createWorkspaceContentScanner,
  createWorkspaceContentExecutor,
  createWorkspaceContentVerifier,
};