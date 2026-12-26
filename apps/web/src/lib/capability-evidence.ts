/**
 * capability-evidence — P5 能力证据集的客户端读模型与命令封装。
 *
 * 契约 docs/CAPABILITY-EVIDENCE-CONTRACT.md v1。
 *
 * 三条边界（写在这里，供复核对照）：
 *  1. 证据集是**用户自己的判断**，不是内核事实：它存在 growth-data/capability-evidence.json，
 *     不进 kernel 十二类对象、不进 portable 导出、不进事件账本。
 *  2. 活体链在**读取时**由主进程重算（practice → unit / action / reflection）。
 *     界面只渲染解析结果，不自己判断「这条还有效吗」——否则两处各写一遍必然漂移。
 *  3. 失效条目留在原位、只显示原因、不进导出与召回；能力缺口是用户写的判断，
 *     即使链失效也保留（它不是被擦除的事实）。
 */

export type EvidenceInvalidReason =
  | 'ERR_PRACTICE_UNAVAILABLE'
  | 'ERR_PRACTICE_UNIT_UNAVAILABLE'
  | 'ERR_PRACTICE_ACTION_UNAVAILABLE'
  | 'ERR_PRACTICE_REFLECTION_UNAVAILABLE';

export const EVIDENCE_INVALID_LABEL: Record<EvidenceInvalidReason, string> = {
  ERR_PRACTICE_UNAVAILABLE: '这条实践记录已不存在',
  ERR_PRACTICE_UNIT_UNAVAILABLE: '它对应的知识已不可用',
  ERR_PRACTICE_ACTION_UNAVAILABLE: '它对应的行动已不可用或未完成',
  ERR_PRACTICE_REFLECTION_UNAVAILABLE: '它对应的复盘已不可用',
};

export interface EvidenceItemRecord {
  item_id: string;
  practice_id: string;
  capability_gap: string;
  applicable_context: string;
  selected: boolean;
  added_at: string;
  edited_at: string | null;
  order: number;
}

export interface EvidenceSetRecord {
  set_id: string;
  goal_id: string;
  title: string;
  summary: string;
  items: EvidenceItemRecord[];
  created_at: string;
  updated_at: string;
  revision: number;
  change_log: { seq: number; at: string; actor: string; intent: string; fields: string[]; detail: string }[];
}

export interface EvidenceResolution {
  item_id: string;
  practice_id: string;
  state: 'live' | 'invalid';
  invalid_reason: EvidenceInvalidReason | null;
  unit_title: string;
  capability_gap: string;
  practice_result: string;
  practice_status: string | null;
  applicable_context: string;
  action_title: string;
  action_completed_at: string | null;
  reflection_excerpt: string;
  confirmed_at: string | null;
}

interface CommandResult {
  ok?: boolean;
  code?: string;
  message?: string;
  [key: string]: unknown;
}

function gpCommand(): (cmd: {
  command: string;
  scope: string;
  input: unknown;
  idempotencyKey?: string;
}) => Promise<CommandResult> {
  const api = (globalThis as unknown as { electronAPI?: { gpData?: { command?: unknown } } }).electronAPI;
  const fn = api?.gpData?.command;
  if (typeof fn !== 'function') {
    throw new Error('gp:data:command 通道不可用（preload 未就绪）');
  }
  return fn as (cmd: { command: string; scope: string; input: unknown; idempotencyKey?: string }) => Promise<
    CommandResult
  >;
}

/** 统一命令封装：scope 固定 local；失败抛出带稳定码的错误，由调用方分流文案。 */
async function evidenceCommand(command: string, input: unknown): Promise<CommandResult> {
  const resp = await gpCommand()({ command, scope: 'local', input });
  if (!resp || typeof resp !== 'object' || resp.ok !== true) {
    const err = new Error((resp && resp.message) || '证据集命令失败') as Error & { code?: string };
    err.code = (resp && resp.code) || 'ERR_EVIDENCE_INTERNAL';
    throw err;
  }
  return resp as CommandResult;
}

export async function listEvidenceSets(): Promise<
  { set: EvidenceSetRecord; items: EvidenceResolution[] }[]
> {
  const resp = await evidenceCommand('CapabilityEvidenceList', {});
  return (resp.sets ?? []) as { set: EvidenceSetRecord; items: EvidenceResolution[] }[];
}

export async function getEvidenceSet(setId: string): Promise<{
  set: EvidenceSetRecord;
  items: EvidenceResolution[];
  goal: { id: string; title: string; status: string } | null;
}> {
  const resp = await evidenceCommand('CapabilityEvidenceGet', { set_id: setId });
  return resp as unknown as {
    set: EvidenceSetRecord;
    items: EvidenceResolution[];
    goal: { id: string; title: string; status: string } | null;
  };
}

export async function createEvidenceSet(input: {
  goal_id: string;
  title?: string;
  summary?: string;
}): Promise<{ set: EvidenceSetRecord; items: EvidenceResolution[]; existing: boolean }> {
  const resp = await evidenceCommand('CapabilityEvidenceCreate', input);
  return resp as unknown as {
    set: EvidenceSetRecord;
    items: EvidenceResolution[];
    existing: boolean;
  };
}

export async function saveEvidenceSet(input: {
  set_id: string;
  base_revision: number;
  title?: string;
  summary?: string;
}): Promise<{ set: EvidenceSetRecord; items: EvidenceResolution[] }> {
  const resp = await evidenceCommand('CapabilityEvidenceSave', input);
  return resp as unknown as { set: EvidenceSetRecord; items: EvidenceResolution[] };
}

export async function addEvidenceItem(input: {
  set_id: string;
  practice_id: string;
  capability_gap?: string;
  applicable_context?: string;
}): Promise<{ set: EvidenceSetRecord; items: EvidenceResolution[] }> {
  const resp = await evidenceCommand('CapabilityEvidenceAddItem', input);
  return resp as unknown as { set: EvidenceSetRecord; items: EvidenceResolution[] };
}

export async function editEvidenceItem(input: {
  set_id: string;
  item_id: string;
  capability_gap?: string;
  applicable_context?: string;
}): Promise<{ set: EvidenceSetRecord; items: EvidenceResolution[] }> {
  const resp = await evidenceCommand('CapabilityEvidenceEditItem', input);
  return resp as unknown as { set: EvidenceSetRecord; items: EvidenceResolution[] };
}

export async function removeEvidenceItem(input: {
  set_id: string;
  item_id: string;
}): Promise<{ set: EvidenceSetRecord; items: EvidenceResolution[] }> {
  const resp = await evidenceCommand('CapabilityEvidenceRemoveItem', input);
  return resp as unknown as { set: EvidenceSetRecord; items: EvidenceResolution[] };
}

export async function setEvidenceSelection(input: {
  set_id: string;
  selected_item_ids: string[];
}): Promise<{ set: EvidenceSetRecord; items: EvidenceResolution[] }> {
  const resp = await evidenceCommand('CapabilityEvidenceSetSelection', input);
  return resp as unknown as { set: EvidenceSetRecord; items: EvidenceResolution[] };
}

export async function deleteEvidenceSet(setId: string): Promise<{ deleted: boolean }> {
  const resp = await evidenceCommand('CapabilityEvidenceDelete', { set_id: setId });
  return resp as unknown as { deleted: boolean };
}

/**
 * 导出预览：不弹保存框、不写文件，只把「将要写入的内容」与跳过原因拿回来给用户看。
 *
 * 主进程在签发预览时把**这次渲染好的整段文本（含生成时间）**存进一张一次性凭据，
 * `preview_receipt_id` 就是那张凭据的 id。确认写入时回传它，主进程写的就是预览里那段字节——
 * 所以文件与预览逐字一致，包括生成时间那一行。
 */
export async function previewEvidenceMarkdown(setId: string): Promise<{
  text: string;
  generated_at: string;
  exported_item_ids: string[];
  skipped_item_ids: string[];
  skipped_reasons: { item_id: string; reason: string }[];
  preview_digest: string;
  preview_receipt_id: string;
  preview_expires_at: string;
}> {
  const resp = await evidenceCommand('PreviewCapabilityEvidenceMarkdown', { set_id: setId });
  return resp as unknown as {
    text: string;
    generated_at: string;
    exported_item_ids: string[];
    skipped_item_ids: string[];
    skipped_reasons: { item_id: string; reason: string }[];
    preview_digest: string;
    preview_receipt_id: string;
    preview_expires_at: string;
  };
}

/**
 * 导出：主进程弹保存对话框，只写选中且有效的条目。
 *
 * `previewReceiptId` 必填——没有凭据主进程直接拒（`ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED`），
 * 连保存框都不弹。写入前主进程会重读集合与来源状态，与凭据里的内容身份不符就拒写。
 */
export async function exportEvidenceMarkdown(
  setId: string,
  previewReceiptId: string,
): Promise<{
  canceled: boolean;
  file_path?: string;
  generated_at?: string;
  exported_item_ids?: string[];
  skipped_item_ids?: string[];
  skipped_reasons?: { item_id: string; reason: string }[];
  preview_digest?: string;
  preview_receipt_id?: string;
}> {
  const resp = await evidenceCommand('ExportCapabilityEvidenceMarkdown', {
    set_id: setId,
    preview_receipt_id: previewReceiptId,
  });
  return resp as unknown as {
    canceled: boolean;
    file_path?: string;
    generated_at?: string;
    exported_item_ids?: string[];
    skipped_item_ids?: string[];
    skipped_reasons?: { item_id: string; reason: string }[];
    preview_digest?: string;
    preview_receipt_id?: string;
  };
}

const PRACTICE_STATUS_LABEL: Record<string, string> = {
  tried: '试过',
  contextually_effective: '在这个情境里有效',
  revised_by_evidence: '被新证据修正',
};

export function practiceStatusLabel(status: string | null): string {
  if (!status) return '（未标注）';
  return PRACTICE_STATUS_LABEL[status] ?? status;
}

/** 失效原因文案：只说原因，不回显任何已失效正文。 */
export function invalidReasonLabel(reason: EvidenceInvalidReason | null): string {
  if (!reason) return '';
  return EVIDENCE_INVALID_LABEL[reason] ?? '这条证据当前不可用';
}

/** 跳过原因文案（导出回执用）。 */
export function skipReasonLabel(reason: string): string {
  if (reason === 'not_selected') return '没有选中';
  return EVIDENCE_INVALID_LABEL[reason as EvidenceInvalidReason] ?? '当前不可用';
}
