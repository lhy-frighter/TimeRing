'use strict';
/**
 * D4-1h：导入错误的**固定用户文案映射**（主进程侧唯一出口）。
 *
 * 为什么必须做映射而不是截断 `err.message`：
 * kernel 的错误文案里明确包含
 *  - 原始 candidate 的 `id`（**未经 Schema 校验**，攻击者可控）；
 *  - 对象/事件/proposal 的 ID；
 *  - Zod 的校验路径与 issue message。
 *
 * 攻击场景：恶意包把文件路径或正文片段塞进某个对象的 `id` 字段，
 * 校验失败时该值被拼进 message，直接下发 renderer 就是泄漏。
 * 截断 300 字符不构成脱敏。
 *
 * 规则：
 *  ① 已登记的错误码 ⇒ 固定文案（不含任何动态内容）；
 *  ② 未登记的错误码 ⇒ 统一兜底文案（同样不含动态内容）；
 *  ③ 无论哪种，**永不**把 err.message 下发。
 *
 * 新增错误码时在此登记文案；未登记的会被兜底吸收（不会泄漏，只是文案笼统）。
 */

/** 稳定码 → 固定用户文案（每条都不得包含任何动态内容） */
const IMPORT_ERROR_MESSAGES = Object.freeze({
  // 包级识别（D4-1h）
  ERR_IMPORT_PACKAGE_INVALID: '这个文件不是可导入的数据包（结构无法识别）',
  ERR_IMPORT_SCHEMA_INVALID: '这个文件的版本标识无效，无法确定如何导入',
  ERR_IMPORT_SCHEMA_UNSUPPORTED: '这个文件的版本不受当前应用支持，请先升级应用',
  // 包格式版本（D4-0）
  ERR_EXPORT_FORMAT_INVALID: '这个文件的格式版本标识无效',
  ERR_EXPORT_FORMAT_TOO_NEW: '这个文件的格式版本高于当前应用支持的版本',
  // 内容校验
  ERR_IMPORT_INVALID: '这个文件的内容没有通过完整性校验，未做任何修改',
  ERR_ID_CONFLICT: '文件中的部分内容与当前数据冲突，本次导入已整体取消',
  ERR_CONTENT_ERASED: '文件中包含已被彻底删除的内容，出于数据安全本次导入已取消',
  ERR_NOT_MIGRATED: '当前数据尚未完成迁移，暂时无法导入',
  // 预览与确认（D4-1/D4-2）
  ERR_IMPORT_PREVIEW_MISSING: '缺少有效的预览信息，请重新选择文件',
  ERR_IMPORT_PREVIEW_EXPIRED: '预览已失效（可能已过期或已使用），请重新选择文件',
  ERR_IMPORT_PREVIEW_WRONG_WINDOW: '预览不属于当前窗口，请重新选择文件',
  ERR_IMPORT_TARGET_CHANGED: '目标数据库已变化，请重新预览',
  ERR_IMPORT_FILE_CHANGED: '文件在预览后发生了变化，请重新预览',
  ERR_IMPORT_STALE_PREVIEW: '数据在预览后发生了变化，导入结果将不同，请重新预览',
  ERR_IMPORT_UNSUPPORTED_BACKEND: '当前存储后端不支持安全导入，需先完成迁移与激活',
  // 文件选择与读取（D4-1）
  ERR_IMPORT_PICK_FAILED: '无法打开文件选择框',
  // Markdown 导出（D4-4）
  ERR_EXPORT_TARGET_EXISTS: '目标文件夹已存在，请换一个位置或名称（不会覆盖已有内容）',
  ERR_EXPORT_TARGET_NOT_DIR: '目标位置已被一个文件占用，请换一个位置',
  ERR_EXPORT_WRITE_FAILED: '写入导出文件失败，未生成任何文件',
  ERR_EXPORT_VERIFY_FAILED: '导出文件校验未通过，未发布',
  ERR_EXPORT_PUBLISH_FAILED: '发布导出目录失败，未生成任何文件',
  ERR_EXPORT_LEGACY_MODE: '当前存储模式不支持 Markdown 导出，请先完成迁移',
  ERR_EXPORT_DURING_ERASURE: '擦除处理进行中，暂时无法导出',
  ERR_EXPORT_FULL_AUDIT_UNSUPPORTED: '当前仅支持便携档 Markdown 导出',
  // Markdown 导入（D4-5）
  ERR_MD_READ_FAILED: '无法读取所选文件夹',
  ERR_MD_NOT_DIRECTORY: '所选项目不是文件夹',
  ERR_MD_PATH_INVALID: '导出文件路径不合法',
  ERR_MD_ENCODING_INVALID: '导出文件不是合法的 UTF-8 文本',
  ERR_MD_STRUCTURE_INVALID: '文件结构不符合导出格式',
  ERR_MD_YAML_INVALID: '文件元数据格式不合法',
  ERR_MD_UNKNOWN_FIELD: '文件包含未登记字段，无法安全导入',
  ERR_MD_ID_INVALID: '文件中的对象标识不合法',
  ERR_MD_ID_MISMATCH: '文件名与对象标识不一致，文件可能被改动',
  ERR_MD_TYPE_INVALID: '文件缺少对象类型',
  ERR_MD_BODY_STATE_INVALID: '正文状态声明不合法',
  ERR_MD_BODY_INCONSISTENT: '正文状态与内容不一致',
  ERR_MD_DUPLICATE_AUTHORITY: '同一字段出现两处来源，无法确定以哪份为准',
  ERR_MD_MANIFEST_INVALID: '导出清单不合法或已损坏',
  ERR_MD_GOVERNANCE_INVALID: '治理文件不合法或已损坏',
  ERR_MD_FORMAT_UNSUPPORTED: '导出格式版本不受当前应用支持',
  ERR_MD_MODE_UNSUPPORTED: '当前只支持便携档导出文件',
  ERR_MD_INTEGRITY_FAILED: '导出文件与清单不符，可能已损坏或被改动',
  ERR_MD_PARTITION_UNAVAILABLE: '无法确定对象归属，暂不支持导入',
  ERR_IMPORT_PREVIEW_KIND_MISMATCH: '预览类型不匹配，请重新选择',
  ERR_IMPORT_NOT_REGULAR_FILE: '所选项目不是普通文件',
  ERR_IMPORT_FILE_TOO_LARGE: '文件超过导入大小上限',
  ERR_IMPORT_READ_FAILED: '无法读取所选文件',
  ERR_IMPORT_ENCODING_INVALID: '文件不是合法的 UTF-8 文本',
  ERR_IMPORT_JSON_INVALID: '文件不是合法的 JSON',
  // 通用
  ERR_UNTRUSTED_SENDER: '请求来源不可信，已拒绝',
  ERR_PAYLOAD: '请求内容不合法',
});

/** 未登记错误码的统一兜底文案（同样不含动态内容） */
const IMPORT_ERROR_FALLBACK_MESSAGE = '导入未完成，请重试；若持续失败请联系支持';

/** 未登记错误码的统一兜底码 */
const IMPORT_ERROR_FALLBACK_CODE = 'ERR_IMPORT_FAILED';

/**
 * 把任意错误转换为**可安全下发 renderer** 的 {ok:false, code, message}。
 *
 * @param {unknown} err 任意错误（其 message 可能含 ID/路径/正文）
 * @param {string} [fallbackCode] 无稳定码时使用的兜底码
 * @returns {{ok:false, code:string, message:string}}
 */
function toImportErrorEnvelope(err, fallbackCode) {
  const rawCode = err && typeof err.code === 'string' && err.code.startsWith('ERR_')
    ? err.code
    : null;

  // ① 已登记的稳定码 ⇒ 固定文案
  if (rawCode && Object.prototype.hasOwnProperty.call(IMPORT_ERROR_MESSAGES, rawCode)) {
    return { ok: false, code: rawCode, message: IMPORT_ERROR_MESSAGES[rawCode] };
  }

  // ② 未登记但形状像稳定码 ⇒ 保留码（便于用户报障时定位），但用兜底文案
  if (rawCode) {
    return { ok: false, code: rawCode, message: IMPORT_ERROR_FALLBACK_MESSAGE };
  }

  // ③ 完全没有稳定码 ⇒ 兜底码 + 兜底文案
  return {
    ok: false,
    code: typeof fallbackCode === 'string' && fallbackCode ? fallbackCode : IMPORT_ERROR_FALLBACK_CODE,
    message: IMPORT_ERROR_FALLBACK_MESSAGE,
  };
}

module.exports = {
  IMPORT_ERROR_MESSAGES,
  IMPORT_ERROR_FALLBACK_MESSAGE,
  IMPORT_ERROR_FALLBACK_CODE,
  toImportErrorEnvelope,
};
