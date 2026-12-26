'use strict';
/**
 * D3b-2 步骤 5：启动擦除恢复分类 + 持久维护门接管（设计 v0.2.2 §6.1–§6.3）。
 *
 * 新主进程启动、构造任何业务存储（JsonFileStorage）之前，必须先跑本模块；
 * activation bootstrap 同层且优先级更高——激活证据未收敛时先走激活恢复，
 * 不进入擦除恢复。本模块全程**只读分类**，唯一允许的写是两类派生垃圾回收：
 *   ① journal 验证通过、活动槽解封成功后，删除未被 journal 命名的另一槽
 *      （collectInactiveSlot，幂等，结果只进 diagnostics，不进 PlanBody/stage_result）；
 *   ② 无 journal 的孤槽/孤 keys（orphan_plan_delete）：吊销 DEK entry → 删双槽，
 *      幂等收敛到 idle。
 * 绝不自动续跑 abort/resume——普通启动看到 journal 只挂维护锁并分类，
 * 续跑/中止都是显式入口（步骤 6 协调器 / D3b-5 UI）。
 *
 * 六步优先级（§6.2，v0.2.x 只允许在九格 decision 下加 sub_reason，不新增 decision）：
 *   ① journal malformed 或 erasure_request 缺失/不可严格解析 → recovery_required_preserve；
 *   ② abort tuple（prepared + recorded/withdrawn + commitment=null +
 *      request.version === journal.plan_body_baseline+1，begin 状态 CAS 已发生）
 *      → abort_or_resume（只允许幂等续完 abort，禁 resume），允许 key/槽缺失，
 *      跳过三方一致性，sub_reason = abort_status_done / abort_dek_revoked / abort_cleanup；
 *   ③ 缺件（请求 processing，或 prepared 关系不符）：命名槽缺失、keys/DEK 缺失、
 *      承诺不符、信封损坏、GCM/AAD 失败、PlanBody 严格解析失败 → recovery_required_preserve；
 *   ④ awaiting_begin（prepared + recorded/withdrawn + commitment=null +
 *      request.version === journal.plan_body_baseline，含首次 v0 与 re-prepare n≥1，
 *      槽/key 完整可验）→ precommit_crash_abort_or_reconfirm；
 *   ⑤ 无 journal：槽/keys 残留 → orphan_plan_delete（吊销→清理→idle），
 *      无残留 → idle；无 journal 且 processing 无证据 → recovery_required_fail_closed；
 *   ⑥ 其余现场解封并做三方一致（request↔journal↔PlanBody），通过后交 kernel
 *      classifyErasureRecovery 出九格结论；不一致一律 recovery_required_preserve。
 *
 * v0.2.3（方案 A）：openSlot 的 AAD 版本一律取 journal.plan_body_baseline（密封基线 n），
 * 不用 request.version、不做「先试 n 再试 n-1」双密钥试探；prepared 下 awaiting_begin /
 * abort_tuple 用 request.version 与 baseline 的关系判定（==n / ==n+1），等价于
 * body.version===request.version / body.version+1===request.version（body 版本恒为 baseline）。
 *
 * Receipt 在场证据（D3b-4 起）：无 journal 的 completed 请求必须凭永久 Receipt 严格自证
 * 完成（HMAC 三域验签 + Evidence 在场/已吊销），才能判 idle 放行业务写；
 * Receipt 缺失/损坏/身份错配/密钥不可用/证据缺失一律 fail-closed 装门（hardening-9）。
 * hardening-10：多条 erasure_request 共存时，放行业务写前必须遍历核验【全部】completed
 * 请求的 Receipt，任一不过即 fail-closed；结论与 raw-materials 数组顺序无关。
 * 不引 Electron、不接 IPC、不碰业务桶写入；hardDelete 继续 BLOCKED。
 */
const fs = require('fs');
const path = require('path');
const B = require('../../vendor/kernel-main.cjs');
const { erasureError, sha256Bytes } = require('./erasure-fs.cjs');
const PBS = require('./plan-body-store.cjs');
const Journal = require('./erasure-journal-store.cjs');
const Maintenance = require('./erasure-maintenance.cjs');
const ReceiptStore = require('./receipt-store.cjs');
const HmacKeys = require('./hmac-key-store.cjs');
const EvidenceStore = require('./evidence-body-store.cjs');

const OBJECTS_FILE = 'raw-materials.json';
const HEX64_RE = /^[0-9a-f]{64}$/;

/** openSlot 错误码 → 稳定 sub_reason（步骤③缺件分类） */
function openSlotFailureSubReason(code) {
  switch (code) {
    case 'ERR_ERASURE_KEYS_MALFORMED':
      return 'keys_malformed';
    case 'ERR_ERASURE_DEK_MISSING':
      return 'dek_missing';
    case 'ERR_ERASURE_DEK_UNWRAP_FAILED':
      return 'dek_unwrap_failed';
    case 'ERR_ERASURE_PLAN_DECRYPT_FAILED':
      return 'plan_decrypt_failed';
    case 'ERR_ERASURE_PLAN_CONFLICT':
      return 'plan_schema_conflict';
    case 'ERR_ERASURE_PLAN_ENVELOPE_INVALID':
      return 'slot_envelope_invalid';
    default:
      return 'slot_unopenable:' + String(code || 'unknown');
  }
}

/**
 * 离线只读 raw-materials.json，提取全部可严格解析的 erasure_request 对象。
 * 不经业务 StorageAdapter（fail-closed 的正常加载器可能根本无法构造）。
 * @returns {{ok:true, requests:object[], malformed_request:boolean, unreadable:false}
 *   |{ok:false, unreadable:true, reason:'objects_unreadable'}}
 */
function readErasureRequestsRaw(dataDir) {
  const file = path.join(dataDir, OBJECTS_FILE);
  if (!fs.existsSync(file)) return { ok: true, requests: [], malformed_request: false, unreadable: false };
  let wrap;
  try {
    wrap = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { ok: false, unreadable: true, reason: 'objects_unreadable' };
  }
  if (!wrap || typeof wrap !== 'object' || Array.isArray(wrap)
    || !Number.isInteger(wrap.version) || wrap.version < 1
    || !Array.isArray(wrap.data)) {
    return { ok: false, unreadable: true, reason: 'objects_unreadable' };
  }
  const requests = [];
  let malformedRequest = false;
  for (const entry of wrap.data) {
    if (!entry || typeof entry !== 'object' || entry.type !== 'erasure_request') continue;
    const parsed = B.AnyObjectSchema.safeParse(entry);
    if (parsed.success) {
      requests.push(parsed.data);
    } else {
      malformedRequest = true;
    }
  }
  return { ok: true, requests, malformed_request: malformedRequest, unreadable: false };
}

/** 只读探测 journal 命名槽的字节/信封证据（不解密） */
function probeNamedSlot(store, dataDir, ref) {
  const fileName = ref === PBS.SLOT_A ? PBS.SLOT_A
    : ref === PBS.SLOT_B ? PBS.SLOT_B : null;
  if (!fileName) return { exists: false, validEnvelope: false, hash: null };
  const file = path.join(dataDir, fileName);
  if (!fs.existsSync(file)) return { exists: false, validEnvelope: false, hash: null };
  const bytes = fs.readFileSync(file);
  const hash = sha256Bytes(bytes);
  let envelope = null;
  try {
    envelope = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { exists: true, validEnvelope: false, hash };
  }
  const envErr = PBS.validatePlanEnvelope(envelope);
  return { exists: true, validEnvelope: envErr === null, hash };
}

/** 只读 keys，区分：缺失 / 严格可读（返回信封）/ malformed（抛错由调用方归类） */
function readKeysOrNull(store) {
  return store.readKeys(); // null = 文件不存在；损坏抛 ERR_ERASURE_KEYS_MALFORMED
}

function makeResult(init) {
  return Object.assign(
    {
      decision: null,
      sub_reason: null,
      canAbort: false,
      canResume: false,
      mustPreserve: false,
      request_id: null,
      journal_phase: null,
      gate: { adopted: false, state: Maintenance.ERASURE_GATE_STATES.IDLE },
      gc: { inactive_slot_removed: null, orphan: null },
      diagnostics: [],
    },
    init || {},
  );
}

/**
 * 按分类结果装持久维护门。非 idle 分类一律挂锁（含 preserve/fail_closed），
 * 业务存储在恢复收敛前不得构造开放；同一 request 重复 bootstrap 幂等。
 */
function adoptLock(gate, requestId, diagnostics) {
  const snap = gate.snapshot();
  if (snap.state === Maintenance.ERASURE_GATE_STATES.PERSISTENT) {
    if (snap.request_id === requestId) {
      return { adopted: true, state: snap.state, already: true };
    }
    throw erasureError('ERR_ERASURE_GATE_INVALID_STATE',
      'bootstrap 发现持久维护门已被另一请求占用：' + snap.request_id);
  }
  if (snap.state !== Maintenance.ERASURE_GATE_STATES.IDLE) {
    throw erasureError('ERR_ERASURE_GATE_INVALID_STATE',
      'bootstrap 时维护门处于 ' + snap.state + '，不能接管：' + snap.request_id);
  }
  if (!requestId) {
    diagnostics.push('lock_without_request_id');
    return { adopted: false, state: snap.state };
  }
  const handle = gate.adoptPersistent(requestId);
  return { adopted: true, state: Maintenance.ERASURE_GATE_STATES.PERSISTENT, handle };
}

/**
 * 统一锁身份解析（v0.2.2 §6）：严格有效 journal request_id > 严格有效 keys owner >
 * 唯一严格可读活动请求；多个来源给出不同 id 时属于身份冲突，不得按数组顺序任选。
 * @param {Array<{source:string,id:?string}>} candidates 按优先级排列的来源
 * @returns {{id:?string, conflict:boolean}}
 */
function resolveLockIdentity(candidates) {
  const distinct = [];
  for (const c of candidates) {
    if (c && c.id && !distinct.includes(c.id)) distinct.push(c.id);
  }
  if (distinct.length === 0) return { id: null, conflict: false };
  if (distinct.length === 1) return { id: distinct[0], conflict: false };
  return { id: null, conflict: true };
}

function preserve(subReason, extra) {
  return makeResult(Object.assign({
    decision: 'recovery_required_preserve',
    sub_reason: subReason,
    mustPreserve: true,
  }, extra || {}));
}

/**
 * D3b-5 hardening-9：无 journal 的 completed 请求必须凭永久 Receipt 严格自证完成。
 * 严格顺序（任一不满足即 {ok:false}，调用方据此 fail-closed 装门，绝不放行业务写）：
 *   receipt_ref 在场 → Receipt 严格可读（损坏抛错也归入失败）→ 请求身份逐字匹配
 *   → HMAC 只读密钥在场（loadExisting，绝不新建密钥）→ Evidence 开封/吊销/缺失三态
 *   → kernel verifyErasureReceipt 终验。
 * 仅 verified（普通子集，证据体密封在场）或 evidence_revoked（hard_delete，DEK 已吊销）
 * 算合法；key_unavailable / evidence_absent / hmac 不符 / 承诺不符一律不合法。
 * 纯只读：configDir 不存在时不构造密钥仓（避免 mkdir 副作用），直接判密钥不可用。
 */
function verifyCompletedReceiptOnDisk(dataDir, configDir, protector, request) {
  const receiptRef = request && request.receipt_ref;
  if (typeof receiptRef !== 'string' || receiptRef.length === 0) {
    return { ok: false, reason: 'receipt_ref_missing' };
  }
  let receipt = null;
  try {
    receipt = ReceiptStore.readReceipt(dataDir, receiptRef);
  } catch (e) {
    return { ok: false, reason: 'receipt_corrupt:' + String((e && e.code) || 'unknown') };
  }
  if (!receipt) return { ok: false, reason: 'receipt_missing' };
  // readReceipt 已保证文件名 id === 内容 id；这里再锁 Receipt↔请求身份
  if (receipt.erasure_request_id !== request.id) {
    return { ok: false, reason: 'receipt_identity_mismatch' };
  }
  if (typeof configDir !== 'string' || configDir.length === 0 || !fs.existsSync(configDir)) {
    return { ok: false, reason: 'hmac_key_unavailable:no_config_dir' };
  }
  let hmacKey = null;
  try {
    const hmacStore = HmacKeys.createHmacKeyStore({ configDir, protector });
    hmacKey = hmacStore.loadExisting().key;
  } catch (e) {
    return { ok: false, reason: 'hmac_key_unavailable:' + String((e && e.code) || 'unknown') };
  }
  const evidenceStore = EvidenceStore.createEvidenceBodyStore({ dataDir, protector });
  let evidenceBody;
  try {
    evidenceBody = evidenceStore.openEvidence(request.id);
  } catch (e) {
    return { ok: false, reason: 'evidence_corrupt:' + String((e && e.code) || 'unknown') };
  }
  const verified = B.verifyErasureReceipt({ receipt, hmacKey, evidenceBody });
  if (!verified.ok) {
    return { ok: false, reason: 'receipt_verify_failed:' + verified.reason };
  }
  if (verified.state !== 'verified' && verified.state !== 'evidence_revoked') {
    // 密钥已在场不应再 key_unavailable；evidence_absent = 普通子集证据体丢失，不合法
    return { ok: false, reason: 'receipt_state_not_terminal:' + verified.state };
  }
  return { ok: true, state: verified.state };
}

/** idle 结论要求门也是空闲的：门被其他请求占用时不得放行业务存储构造 */
function assertGateIdleForIdle(gate) {
  const snap = gate.snapshot();
  if (snap.state !== Maintenance.ERASURE_GATE_STATES.IDLE) {
    throw erasureError('ERR_ERASURE_GATE_INVALID_STATE',
      '现场分类为 idle，但维护门已被请求占用：' + snap.request_id);
  }
}

/**
 * 启动擦除恢复分类主入口。
 * @param {string} dataDir growth-data 根目录
 * @param {{gate:object, protector:object, configDir?:string}} opts gate=进程级唯一维护门实例；
 *   protector=KeyProtector（解封只在 resume 决策需要时发生）；
 *   configDir=用户配置目录（HMAC 回执密钥所在；completed 回执自证必需，hardening-9）
 */
function erasureBootstrap(dataDir, opts) {
  if (typeof dataDir !== 'string' || !dataDir) {
    throw erasureError('ERR_ERASURE_INVALID_PATH', 'erasureBootstrap 需要 dataDir');
  }
  const gate = opts && opts.gate;
  const protector = opts && opts.protector;
  const configDir = opts && opts.configDir;
  if (!gate || typeof gate.snapshot !== 'function' || typeof gate.adoptPersistent !== 'function') {
    throw erasureError('ERR_ERASURE_GATE_INVALID_STATE', 'erasureBootstrap 需要进程级维护门实例');
  }
  if (!protector || typeof protector.protectBuffer !== 'function'
    || typeof protector.unprotectBuffer !== 'function') {
    throw erasureError('ERR_ERASURE_KEY_PROTECTOR', 'erasureBootstrap 需要 KeyProtector');
  }
  const store = PBS.createPlanBodyStore(dataDir, protector);

  // ---------- 证据采集（全部只读） ----------
  const journal = Journal.readErasureJournal(dataDir); // null | {ok:true,...} | {ok:false,reason}
  const objectsEvidence = readErasureRequestsRaw(dataDir);
  const artifacts = store.listArtifacts();
  const anySlotPresent = artifacts.slot_a || artifacts.slot_b;
  let keysEnvelope = null;
  let keysMalformed = false;
  if (artifacts.keys) {
    try {
      keysEnvelope = readKeysOrNull(store);
    } catch (e) {
      if (e && e.code === 'ERR_ERASURE_KEYS_MALFORMED') {
        keysMalformed = true;
      } else {
        throw e;
      }
    }
  }
  const keyOwnerId = keysEnvelope ? keysEnvelope.data.keys[0].erasure_request_id : null;

  const findRequest = (id) => objectsEvidence.requests.find((r) => r.id === id) || null;
  const pickActiveRequest = () => {
    // 对象桶不可读时没有可严格解析的请求列表
    const list = objectsEvidence.ok ? objectsEvidence.requests : [];
    // 无 journal 时的选单优先级：processing > failed > 其余（recorded/withdrawn/completed）
    const processing = list.find(
      (r) => r.request_status === 'processing' || r.request_status === 'partially_completed',
    );
    if (processing) return processing;
    const failed = list.find((r) => r.request_status === 'failed');
    if (failed) return failed;
    return list[0] || null;
  };

  // ================= ① journal malformed / 请求不可读 =================
  if (journal && !journal.ok) {
    // journal 已损坏，不能作为身份来源；按 keys owner > 活动请求解析，冲突不任选
    const active = pickActiveRequest();
    const identity = resolveLockIdentity([
      keysEnvelope ? { source: 'keys', id: keyOwnerId } : null,
      active ? { source: 'active', id: active.id } : null,
    ].filter(Boolean));
    const diagnostics = ['journal_reason:' + journal.reason];
    if (identity.conflict) diagnostics.push('identity_conflict:keys_vs_active');
    const result = preserve('journal_malformed', {
      request_id: identity.id,
      journal_phase: null,
      diagnostics,
    });
    result.gate = adoptLock(gate, result.request_id, result.diagnostics);
    return result;
  }
  if (!objectsEvidence.ok) {
    // 对象桶不可读，活动请求不可得；按 journal id > keys owner 解析，冲突不任选
    const identity = resolveLockIdentity([
      journal && journal.ok ? { source: 'journal', id: journal.data.erasure_request_id } : null,
      keysEnvelope ? { source: 'keys', id: keyOwnerId } : null,
    ].filter(Boolean));
    const diagnostics = [];
    if (identity.conflict) diagnostics.push('identity_conflict:journal_vs_keys');
    const result = preserve('objects_unreadable', {
      request_id: identity.id,
      journal_phase: journal && journal.ok ? journal.data.phase : null,
      diagnostics,
    });
    result.gate = adoptLock(gate, result.request_id, result.diagnostics);
    return result;
  }

  // ================= A. journal 在场 =================
  if (journal && journal.ok) {
    const j = journal.data;
    const namedSlot = j.plan_body_ref === PBS.SLOT_A ? 'a'
      : j.plan_body_ref === PBS.SLOT_B ? 'b' : null;
    const req = findRequest(j.erasure_request_id);
    if (!req) {
      // 请求缺失或不可严格解析（raw 存在但 parse 失败同样落到这里）
      const result = preserve('request_missing', {
        request_id: j.erasure_request_id,
        journal_phase: j.phase,
      });
      result.gate = adoptLock(gate, result.request_id, result.diagnostics);
      return result;
    }
    const status = req.request_status;
    const version = req.execution_version;
    const requestCommitment = req.execution_plan_commitment;
    const base = { request_id: req.id, journal_phase: j.phase };
    // v0.2.3：密封基线 n（kernel Schema 保证非负整数；防御性校验其形状）
    const baseline = j.plan_body_baseline;
    const isPreparedTerminal = j.phase === 'prepared'
      && (status === 'recorded' || status === 'withdrawn')
      && requestCommitment === null;

    // ---------- ② abort tuple：request.version === baseline+1（begin 状态 CAS 已发生） ----------
    const isAbortTuple = isPreparedTerminal
      && Number.isInteger(version) && Number.isInteger(baseline)
      && version === baseline + 1;
    if (isAbortTuple) {
      // keys 信封 malformed / entry 异主：单 entry 不变量被破坏，即便 abort tuple 也不猜
      if (keysMalformed) {
        const r = preserve('keys_malformed', base);
        r.gate = adoptLock(gate, req.id, r.diagnostics);
        return r;
      }
      if (keysEnvelope && keyOwnerId !== req.id) {
        const r = preserve('keys_identity_conflict', base);
        r.gate = adoptLock(gate, req.id, r.diagnostics);
        return r;
      }
      const probe = probeNamedSlot(store, dataDir, j.plan_body_ref);
      const dekPresent = !!(keysEnvelope && keyOwnerId === req.id);
      let subReason;
      if (dekPresent && probe.exists && probe.validEnvelope && probe.hash === j.plan_body_commitment) {
        // DEK/槽尚在：状态 CAS 已完成，吊销/删槽/删 journal 尚未开始
        subReason = 'abort_status_done';
      } else if (!dekPresent && probe.exists) {
        // DEK 已吊销，密文槽尚在：续做删槽→删 journal
        subReason = 'abort_dek_revoked';
      } else {
        // DEK 吊销后槽已部分/全部删除，或 DEK 在但命名槽已删：续完清理
        subReason = 'abort_cleanup';
      }
      const result = makeResult(Object.assign({}, base, {
        decision: 'abort_or_resume',
        sub_reason: subReason,
        canAbort: true, // 仅允许幂等续完 abort（语义=继续中止清理），不是重新选择
        canResume: false,
        mustPreserve: false,
      }));
      result.gate = adoptLock(gate, req.id, result.diagnostics);
      return result;
    }

    // prepared 终态：abort(baseline+1) 已处理，余下 version===baseline 才是 awaiting_begin；
    // 其他关系（含 baseline 非法）一律基线矛盾 preserve，不带入解封。
    if (isPreparedTerminal
      && (!Number.isInteger(baseline) || version !== baseline)) {
      const r = preserve('baseline_relationship_mismatch', base);
      r.diagnostics.push('baseline:' + String(baseline)
        + ' request_version:' + String(version));
      r.gate = adoptLock(gate, req.id, r.diagnostics);
      return r;
    }

    // ---------- ③ 缺件（命名槽/承诺/信封/解封/PlanBody） ----------
    if (!namedSlot) {
      const r = preserve('slot_ref_invalid', base);
      r.gate = adoptLock(gate, req.id, r.diagnostics);
      return r;
    }
    const probe = probeNamedSlot(store, dataDir, j.plan_body_ref);
    if (!probe.exists) {
      const r = preserve('slot_missing', base);
      r.gate = adoptLock(gate, req.id, r.diagnostics);
      return r;
    }
    if (probe.hash !== j.plan_body_commitment) {
      const r = preserve('slot_commitment_mismatch', base);
      r.gate = adoptLock(gate, req.id, r.diagnostics);
      return r;
    }
    if (!probe.validEnvelope) {
      const r = preserve('slot_envelope_invalid', base);
      r.gate = adoptLock(gate, req.id, r.diagnostics);
      return r;
    }
    if (keysMalformed) {
      const r = preserve('keys_malformed', base);
      r.gate = adoptLock(gate, req.id, r.diagnostics);
      return r;
    }
    let opened;
    try {
      opened = store.openSlot({
        slot: namedSlot,
        requestId: req.id,
        executionVersion: baseline, // v0.2.3：AAD 版本取密封基线，不用 request.version
        commitment: j.plan_body_commitment,
      });
    } catch (e) {
      const r = preserve(openSlotFailureSubReason(e && e.code), base);
      r.diagnostics.push('open_slot_code:' + String((e && e.code) || 'unknown'));
      r.gate = adoptLock(gate, req.id, r.diagnostics);
      return r;
    }
    const body = opened.body;
    if (body.erasure_request_id !== req.id) {
      const r = preserve('three_way_identity_mismatch', base);
      r.gate = adoptLock(gate, req.id, r.diagnostics);
      return r;
    }

    // ---------- ④ awaiting_begin（request.version===baseline，槽/key 完整可验） ----------
    const isAwaitingBegin = j.phase === 'prepared' && status === 'recorded'
      && version === baseline && requestCommitment === null;
    if (isAwaitingBegin) {
      if (body.execution_version !== baseline) {
        const r = preserve('three_way_identity_mismatch', base);
        r.gate = adoptLock(gate, req.id, r.diagnostics);
        return r;
      }
      const result = makeResult(Object.assign({}, base, {
        decision: 'precommit_crash_abort_or_reconfirm',
        sub_reason: 'awaiting_begin',
        canAbort: true,
        canResume: true,
        mustPreserve: false,
      }));
      // 门身份核验/装门必须先于任何派生写：门被他请求占用时此处抛错，磁盘零修改；
      // GC 若失败，门保持锁定，交恢复流程处理。
      result.gate = adoptLock(gate, req.id, result.diagnostics);
      const gc = store.collectInactiveSlot(namedSlot);
      result.gc = { inactive_slot_removed: gc.removed ? { ref: gc.ref } : null, orphan: null };
      return result;
    }

    // v0.2.3：processing 要求 begin 已发生（request.version===baseline+1），否则基线矛盾
    if (status === 'processing'
      && (!Number.isInteger(version) || version !== baseline + 1)) {
      const r = preserve('baseline_relationship_mismatch', base);
      r.diagnostics.push('processing_version:' + String(version)
        + ' baseline:' + String(baseline));
      r.gate = adoptLock(gate, req.id, r.diagnostics);
      return r;
    }

    // ---------- ⑥ 通用三方一致性 ----------
    if (typeof requestCommitment !== 'string' || !HEX64_RE.test(requestCommitment)) {
      const r = preserve('three_way_commitment_mismatch', base);
      r.gate = adoptLock(gate, req.id, r.diagnostics);
      return r;
    }
    if (requestCommitment !== body.execution_plan_commitment) {
      const r = preserve('three_way_commitment_mismatch', base);
      r.gate = adoptLock(gate, req.id, r.diagnostics);
      return r;
    }
    // v0.2.3：body 版本恒为密封基线 n（processing 时 request=n+1），与 baseline 比对
    if (body.execution_version !== baseline) {
      const r = preserve('three_way_identity_mismatch', base);
      r.gate = adoptLock(gate, req.id, r.diagnostics);
      return r;
    }
    // 三方一致：先交 kernel 九格分类器（纯函数），装门核验通过后才允许派生 GC
    const classified = B.classifyErasureRecovery({
      journalPhase: j.phase,
      journalRequestId: j.erasure_request_id,
      journalMalformed: false,
      planBodyPresent: true,
      requestStatus: status,
      requestId: req.id,
      committedReceiptPresent: false, // journal 在场=未收敛现场；Receipt 自证只用于无 journal 的 completed
    });
    const result = makeResult(Object.assign({}, base, {
      decision: classified.decision,
      sub_reason: 'three_way_verified',
      canAbort: classified.canAbort,
      canResume: classified.canResume,
      mustPreserve: classified.mustPreserve,
    }));
    if (req.execution_state === 'recovery_required') {
      result.diagnostics.push('request_execution_state_recovery_required');
    }
    // 同 precommit：门被他请求占用时此处抛错，不得先 GC 未命名槽
    result.gate = adoptLock(gate, req.id, result.diagnostics);
    const gc = store.collectInactiveSlot(namedSlot);
    result.gc = { inactive_slot_removed: gc.removed ? { ref: gc.ref } : null, orphan: null };
    return result;
  }

  // ================= B. 无 journal（步骤⑤） =================
  const active = pickActiveRequest();

  // keys 信封损坏：无论是否有 journal 都 fail-closed，不做孤儿清理
  if (keysMalformed) {
    const r = preserve('keys_malformed', {
      request_id: active ? active.id : (keyOwnerId || null),
    });
    if (anySlotPresent || artifacts.keys) r.gate = adoptLock(gate, r.request_id, r.diagnostics);
    return r;
  }

  // hardening-10：放行业务写（idle / 孤儿清理收敛）前，必须遍历核验【全部】completed
  // 请求的永久 Receipt，任一不通过即 fail-closed 装门；结论不得依赖 raw-materials 数组顺序
  // （此前只核验 pickActiveRequest 选出的单条请求，recorded 排在前面时，其后损坏的
  // completed 会被完全跳过，bootstrap 误判 idle 放行写）。processing/partially_completed/
  // failed 的唯一活动请求优先级不变——这些分支本身必装门，业务写不会被放行。
  const completedChecks = objectsEvidence.requests
    .filter((r) => r.request_status === 'completed')
    .map((req) => ({
      req,
      check: verifyCompletedReceiptOnDisk(dataDir, configDir, protector, req),
    }));
  const failedCompletedChecks = completedChecks.filter((c) => !c.check.ok);
  const activeHasPriority = !!(active && (
    active.request_status === 'processing'
    || active.request_status === 'partially_completed'
    || active.request_status === 'failed'));
  if (!activeHasPriority && failedCompletedChecks.length > 0) {
    // 多条同时失败时按请求 id 稳定排序取首条装门，保证同一集合交换排列结论一致
    const sorted = failedCompletedChecks.slice()
      .sort((a, b) => (a.req.id < b.req.id ? -1 : a.req.id > b.req.id ? 1 : 0));
    const first = sorted[0];
    const planResidue = anySlotPresent || artifacts.keys;
    const classified = B.classifyErasureRecovery({
      journalPhase: null,
      journalRequestId: null,
      journalMalformed: false,
      planBodyPresent: planResidue,
      requestStatus: 'completed',
      requestId: first.req.id,
      committedReceiptPresent: false,
    });
    const result = makeResult({
      decision: classified.decision,
      sub_reason: 'no_journal_completed_receipt_unverified:' + first.check.reason,
      canAbort: classified.canAbort,
      canResume: classified.canResume,
      mustPreserve: classified.mustPreserve,
      request_id: first.req.id,
      journal_phase: null,
    });
    for (const f of sorted) {
      result.diagnostics.push('completed_receipt_failed:' + f.req.id + ':' + f.check.reason);
    }
    result.gate = adoptLock(gate, first.req.id, result.diagnostics);
    return result;
  }

  // hardening-11：无 journal 但有 PlanBody 残留（槽/keys），且没有 keys 信封可证明唯一
  // recorded/withdrawn 主人时，只要还并存 completed 历史请求，孤槽归属就有歧义——它可能是
  // completed 收敛时漏删的敏感计划体（H9-12：合法 completed + PlanBody 残留不得判 idle、
  // 不得自动删除）。此时 fail-closed、零写入、不做孤儿 GC；本门在 active 分支之前判定，
  // 结论与 raw-materials 排列顺序无关。keys 信封在场时由其单 entry owner 证明归属，不在此门。
  if (!activeHasPriority && (anySlotPresent || artifacts.keys) && !keysEnvelope) {
    const residueCandidates = objectsEvidence.requests.filter(
      (r) => r.request_status === 'recorded'
        || r.request_status === 'withdrawn'
        || r.request_status === 'completed',
    );
    if (residueCandidates.length > 1) {
      const candidateIds = residueCandidates.map((x) => x.id).sort();
      const r = preserve('orphan_owner_ambiguous', {
        request_id: null,
        diagnostics: ['residue_candidates:' + candidateIds.join(',')],
      });
      r.gate = adoptLock(gate, null, r.diagnostics);
      return r;
    }
  }

  if (active) {
    const status = active.request_status;
    if (status === 'processing' || status === 'partially_completed' || status === 'failed') {
      // processing/partially_completed 无 journal → fail_closed；failed → preserve。
      // 两种情况下即使有槽/keys 残留也不得清理（可能是证据）。
      const classified = B.classifyErasureRecovery({
        journalPhase: null,
        journalRequestId: null,
        journalMalformed: false,
        planBodyPresent: anySlotPresent,
        requestStatus: status,
        requestId: active.id,
        committedReceiptPresent: false,
      });
      const result = makeResult({
        decision: classified.decision,
        sub_reason: 'no_journal_active_request',
        canAbort: classified.canAbort,
        canResume: classified.canResume,
        mustPreserve: classified.mustPreserve,
        request_id: active.id,
        journal_phase: null,
      });
      result.gate = adoptLock(gate, active.id, result.diagnostics);
      return result;
    }
    // completed（D3b-4/5 现场）：无 journal 时必须凭永久 Receipt 严格自证完成
    // （hardening-9：此前 committedReceiptPresent 恒 false，导致 completed+合法 Receipt
    // 重启后被永久判 recovery_required_fail_closed 并安装维护锁，普通业务写全被拒）。
    if (status === 'completed') {
      // hardening-10：全部 completed 的 Receipt 已在上方统一遍历核验；这里取本请求结果
      // （理论上必为 ok，防御性兜底为 receipt_ref_missing）。
      const own = completedChecks.find((c) => c.req.id === active.id);
      const receiptCheck = own ? own.check : { ok: false, reason: 'receipt_ref_missing' };
      // PlanBody 残留 = 槽或 PlanBody keys 仍在场（收敛漏删敏感计划体），交九格分类器
      const planResidue = anySlotPresent || artifacts.keys;
      const classified = B.classifyErasureRecovery({
        journalPhase: null,
        journalRequestId: null,
        journalMalformed: false,
        planBodyPresent: planResidue,
        requestStatus: 'completed',
        requestId: active.id,
        committedReceiptPresent: receiptCheck.ok,
      });
      const subReason = !receiptCheck.ok
        ? 'no_journal_completed_receipt_unverified:' + receiptCheck.reason
        : (classified.decision === 'idle'
          ? 'no_journal_completed_receipt_verified'
          : 'no_journal_completed_receipt_verified_plan_residue');
      const result = makeResult({
        decision: classified.decision,
        sub_reason: subReason,
        canAbort: classified.canAbort,
        canResume: classified.canResume,
        mustPreserve: classified.mustPreserve,
        request_id: active.id,
      });
      result.diagnostics.push(receiptCheck.ok
        ? 'receipt_state:' + receiptCheck.state
        : 'receipt_check:' + receiptCheck.reason);
      if (classified.decision === 'idle') {
        // Receipt 合法且无 PlanBody 残留：正常收敛态，不装门，业务写放行
        assertGateIdleForIdle(gate);
      } else {
        result.gate = adoptLock(gate, active.id, result.diagnostics);
      }
      return result;
    }
    // recorded / withdrawn
    if (!anySlotPresent && !artifacts.keys) {
      assertGateIdleForIdle(gate);
      const result = makeResult({
        decision: 'idle',
        sub_reason: null,
        request_id: active.id,
      });
      return result;
    }
    // 孤槽/孤 keys：确定归属后吊销→清理→idle
    let ownerId = null;
    if (keysEnvelope) {
      ownerId = keyOwnerId;
      const ownerExists = objectsEvidence.requests.some(
        (r) => r.id === ownerId && (r.request_status === 'recorded' || r.request_status === 'withdrawn'),
      );
      if (!ownerExists) {
        const r = preserve('orphan_foreign_keys', { request_id: ownerId });
        r.gate = adoptLock(gate, ownerId, r.diagnostics);
        return r;
      }
    } else {
      // 无 keys 证明归属：recorded/withdrawn/completed 都可能是孤槽主人
      //（hardening-11：completed 必须纳入歧义统计；多候选已在上方统一门 fail-closed，
      // 这里是纵深防御，保持同一判据）。
      const terminalRequests = objectsEvidence.requests.filter(
        (r) => r.request_status === 'recorded'
          || r.request_status === 'withdrawn'
          || r.request_status === 'completed',
      );
      if (terminalRequests.length !== 1) {
        const r = preserve('orphan_owner_ambiguous', { request_id: null });
        r.gate = adoptLock(gate, null, r.diagnostics);
        return r;
      }
      ownerId = terminalRequests[0].id;
    }
    // 纵深防御（hardening-11）：孤儿 GC 只允许确定归属的 recorded/withdrawn 未提交制品；
    // 若唯一候选是 completed，残留必须按 H9-12 装门保留，不得自动删除。
    const ownerReq = objectsEvidence.requests.find((r) => r.id === ownerId);
    if (!ownerReq
      || (ownerReq.request_status !== 'recorded' && ownerReq.request_status !== 'withdrawn')) {
      const r = preserve('orphan_owner_ambiguous', { request_id: null });
      r.gate = adoptLock(gate, null, r.diagnostics);
      return r;
    }
    // 孤儿清理是派生写：门被其他请求占用时必须先拒绝，不得先吊销/删槽再发现冲突
    assertGateIdleForIdle(gate);
    const revoke = store.revokeKeyEntry(ownerId);
    const deletedSlots = [];
    for (const slot of ['a', 'b']) {
      const existed = slot === 'a' ? artifacts.slot_a : artifacts.slot_b;
      const deleted = store.deleteSlot(slot);
      if (existed || deleted) deletedSlots.push({ slot, deleted });
    }
    const after = store.listArtifacts();
    const remaining = [];
    if (after.slot_a) remaining.push(PBS.SLOT_A);
    if (after.slot_b) remaining.push(PBS.SLOT_B);
    if (after.keys) remaining.push(PBS.KEYS_FILE);
    const cleaned = remaining.length === 0;
    const orphanGc = {
      revoked: revoke.revoked,
      keys_file_deleted: revoke.keys_file_deleted,
      deleted_slots: deletedSlots,
      remaining,
      cleaned,
    };
    const result = makeResult({
      decision: 'orphan_plan_delete',
      sub_reason: cleaned ? 'orphan_cleaned_idle' : 'orphan_cleanup_pending',
      canAbort: false,
      canResume: false,
      // 未提交制品不是第二事实源：清理干净即 idle，业务可正常启动；未净也不阻塞业务，
      // 下次 bootstrap 幂等重试（固定根文件，业务存储永不读取它们）。
      mustPreserve: false,
      request_id: ownerId,
      gc: { inactive_slot_removed: null, orphan: orphanGc },
    });
    if (!cleaned) result.diagnostics.push('orphan_gc_incomplete_retry_next_bootstrap');
    assertGateIdleForIdle(gate);
    return result;
  }

  // 无任何 erasure_request
  if (anySlotPresent || artifacts.keys) {
    if (objectsEvidence.malformed_request) {
      // 有损坏的 erasure_request 原件又有计划体残留：无法定位归属，保留现场
      const r = preserve('orphan_with_malformed_request');
      r.gate = adoptLock(gate, keyOwnerId, r.diagnostics);
      return r;
    }
    const r = preserve('orphan_without_request', { request_id: keyOwnerId });
    if (keyOwnerId) r.gate = adoptLock(gate, keyOwnerId, r.diagnostics);
    return r;
  }
  assertGateIdleForIdle(gate);
  return makeResult({ decision: 'idle', sub_reason: null });
}

module.exports = {
  OBJECTS_FILE,
  readErasureRequestsRaw,
  erasureBootstrap,
};
