'use strict';
/**
 * D3b-6-3：hard_delete 产品入口的确认与一次性授权（纯函数层）。
 *
 * 冻结规则（开工卡 2026-10-25）：
 *  - 仅 global + hard_delete 使用短语确认；短语固定「永久删除全部数据」，主进程逐字校验；
 *    前端按钮启用只负责交互，主进程必须自行检查。
 *  - 短语不写入日志/Receipt/Evidence——本模块与调用方永不序列化短语原文，只做恒时等值比较。
 *  - 确认绑定：requestId / execution_version / scope_kind / hard_delete / 矩阵版本 /
 *    **preview_commitment**。预览承诺由 kernel computeErasurePreviewCommitment 从
 *    冻结计划的**源事实子集**派生（成员集、cutoff、存储基线、各组定位符与前像、
 *    处置动作、归档 purpose/key/密文身份与过滤集合、影响可执行性的能力事实），
 *    刻意排除本次执行才生成的 credential / 批次 / 审计 UUID / 预分配事件 ID。
 *    因此同现场重复预览稳定；execution_plan_commitment 仍完整覆盖含生成身份的计划，
 *    用于 prepare 持久化与篡改检测，两者分工不混用。
 *  - 一次性授权：主进程内签发与消费（同一串行队列）；renderer 只提交短语与预览引用，
 *    不接触 capability/stage token。
 *  - 双击/并发提交/过期预览/跨请求借用预览都不得启动第二次执行；prepared reconfirm 与
 *    committing/committed 的恢复沿用已授权计划（授权钩子只作用于"新开 prepare"分支）。
 */

/** 冻结短语（用户逐字输入；仅 global+hard_delete 场景） */
const HARD_DELETE_CONFIRM_PHRASE = '永久删除全部数据';

const PREVIEW_REF_SCHEMA = 'gp-erasure-preview-ref/v1';

/**
 * 恒时等值比较：长度不同直接 false（长度本身不敏感）；等长逐码 XOR 累积后判零。
 * 用于短语校验，避免时序侧信道区分正确前缀。
 */
function constantTimeEquals(a, b) {
  const ta = typeof a === 'string' ? a : '';
  const tb = typeof b === 'string' ? b : '';
  if (ta.length !== tb.length || ta.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < ta.length; i += 1) diff |= ta.charCodeAt(i) ^ tb.charCodeAt(i);
  return diff === 0;
}

/** 主进程逐字校验确认短语（恒时比较；不记录、不下发短语原文） */
function verifyHardDeletePhrase(input) {
  return constantTimeEquals(input, HARD_DELETE_CONFIRM_PHRASE);
}

/**
 * 由权威预览身份构造预览引用（renderer 持有 + execute 重算核对）。
 * @param {object} identity 协调器 previewExecution 返回的 identity：
 *   {request_id, execution_version, scope_kind, hard_delete, matrix_version,
 *    preview_commitment}
 */
function buildPreviewRef(identity) {
  return {
    schema: PREVIEW_REF_SCHEMA,
    request_id: identity.request_id,
    execution_version: identity.execution_version,
    scope_kind: identity.scope_kind,
    hard_delete: identity.hard_delete === true,
    matrix_version: identity.matrix_version,
    // D3b-6-3：绑定 **preview_commitment**（只覆盖源事实：成员集、cutoff、存储基线、
    // 各组定位符与前像、处置动作、归档 purpose/key/密文身份与过滤集合、会影响
    // 可执行性的能力事实），不绑定 execution_plan_commitment（后者含本次执行才
    // 生成的 credential/批次/审计 UUID 与预分配事件 ID，每次构造都不同 ⇒ 必然过期）。
    preview_commitment: identity.preview_commitment,
  };
}

/**
 * 预览引用绑定核对：与权威重算身份逐字一致。任一字段漂移（请求版本/范围/矩阵/
 * 成员集/存储基线/定位符/处置动作/能力状态变化都会改变 preview_commitment）
 * → 过期，要求刷新预览。
 * @returns {{ok:true}|{ok:false,code:string,message:string}}
 */
function verifyPreviewRef(ref, currentIdentity) {
  if (!ref || typeof ref !== 'object' || ref.schema !== PREVIEW_REF_SCHEMA) {
    return {
      ok: false,
      code: 'ERR_ERASURE_PREVIEW_INVALID',
      message: '确认缺少有效预览引用，请重新预览',
    };
  }
  const expect = buildPreviewRef(currentIdentity);
  for (const k of Object.keys(expect)) {
    if (ref[k] !== expect[k]) {
      return {
        ok: false,
        code: 'ERR_ERASURE_PREVIEW_STALE',
        message: '预览已过期（请求或数据已变化），请刷新预览后重新确认',
      };
    }
  }
  return { ok: true };
}

/**
 * 预览引用的**形状预检**（主进程串行队列内、调用 prepare 之前的快速失败）。
 *
 * 只校验：schema 标签正确、七个绑定字段都存在且类型合法、无未知字段。
 * **不校验字段值**——值的实质核对由 coordinator.prepare 在构造出本次实际候选计划后
 * 重算 preview 承诺完成（避免检查/执行用两份不同计划）。
 */
function assertPreviewRefShape(ref) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
    return { ok: false, code: 'ERR_ERASURE_PREVIEW_INVALID', message: '确认缺少有效预览引用，请重新预览' };
  }
  if (ref.schema !== PREVIEW_REF_SCHEMA) {
    return { ok: false, code: 'ERR_ERASURE_PREVIEW_INVALID', message: '确认缺少有效预览引用，请重新预览' };
  }
  const allowed = new Set([
    'schema', 'request_id', 'execution_version', 'scope_kind',
    'hard_delete', 'matrix_version', 'preview_commitment',
  ]);
  for (const k of Object.keys(ref)) {
    if (!allowed.has(k)) {
      return { ok: false, code: 'ERR_ERASURE_PREVIEW_INVALID', message: '确认缺少有效预览引用，请重新预览' };
    }
  }
  const isUuid = (v) => typeof v === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  const isSha = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);
  if (!isUuid(ref.request_id)
    || !Number.isInteger(ref.execution_version) || ref.execution_version < 0
    || typeof ref.scope_kind !== 'string' || ref.scope_kind.length === 0
    || typeof ref.hard_delete !== 'boolean'
    || typeof ref.matrix_version !== 'string' || ref.matrix_version.length === 0
    || !isSha(ref.preview_commitment)) {
    return { ok: false, code: 'ERR_ERASURE_PREVIEW_INVALID', message: '确认缺少有效预览引用，请重新预览' };
  }
  return { ok: true };
}

/**
 * 一次性授权台账（主进程内存；授权对象不进 IPC/日志/序列化）。
 * 签发与消费必须处于同一串行队列任务内（main enqueue）；消费恰一次。
 */
function createHardDeleteAuthorizationLedger() {
  const pending = new Map(); // requestId -> {issuedAt}（消费即删除）
  return {
    /** 签发（同请求旧未消费授权被覆盖——新确认取代旧确认） */
    issue(requestId) {
      if (typeof requestId !== 'string' || !requestId) {
        throw new Error('authorization issue 需要 requestId');
      }
      pending.set(requestId, { issuedAt: Date.now() });
    },
    /**
     * 消费：恰一次。不存在或已消费 → false（表示本次不是合法首次执行，
     * 调用方必须拒绝并要求重新预览确认）。
     */
    consume(requestId) {
      if (!pending.has(requestId)) return false;
      pending.delete(requestId);
      return true;
    },
    hasPending(requestId) { return pending.has(requestId); },
    size() { return pending.size; },
  };
}

module.exports = {
  HARD_DELETE_CONFIRM_PHRASE,
  PREVIEW_REF_SCHEMA,
  constantTimeEquals,
  verifyHardDeletePhrase,
  buildPreviewRef,
  verifyPreviewRef,
  assertPreviewRefShape,
  createHardDeleteAuthorizationLedger,
};
