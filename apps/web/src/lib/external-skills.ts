/**
 * external-skills — P11 外部 Skill 接入的客户端读模型与命令封装。
 *
 * 契约 docs/EXTERNAL-SKILL-CONTRACT.md v1。
 *
 * 三条边界（写在这里，供复核对照）：
 *  1. 本模块**只发命令、只读视图**——制品字节永远不经过 renderer，
 *     评测结论也只由主进程给出（界面不能自带裁决）。
 *  2. 批准是「一次性令牌 + 七项同屏」：令牌由主进程签发，界面只负责展示与回传；
 *     界面拿到的 `approval_id` 绑定当次取回的字节摘要与报告 id，换字节即失配。
 *  3. 版本治理只暴露「更新 / 回滚到已保存版本 / 停用 / 启用 / 卸载」五个动作，
 *     不提供「编辑记录」「直接写版本号」这类入口——版本是事实，不是参数。
 */

export interface ExternalSkillSourceFile {
  path: string;
  bytes: number;
  sha256: string;
}

export interface ExternalSkillSourceRecord {
  repo: string;
  canonical_repository_url: string;
  commit_sha: string;
  file_paths: string[];
  file_digests: ExternalSkillSourceFile[];
  license: string;
  license_sha256: string;
  accessed_on: string;
  fetched_from_feed_at: string | null;
}

export interface ExternalSkillChangeLogEntry {
  seq: number;
  at: string;
  actor: string;
  intent: string;
  fields: string[];
  detail: string;
}

export interface ExternalSkillInstallView {
  skill_id: string;
  skill_version: number;
  phase: string;
  usable: boolean;
  artifact_sha256: string;
  artifact_bytes: number;
  artifact_token_count: number;
  eval_report_id: string | null;
  eval_verdict: string | null;
  source_record: ExternalSkillSourceRecord;
  approved_at: string | null;
  approved_by: string | null;
  installed_at: string | null;
  disabled_at: string | null;
  previous_version: number | null;
  rollback_to_version: number | null;
  corrupt_reason: string | null;
  change_log: ExternalSkillChangeLogEntry[];
}

export interface ExternalSkillFetchView {
  fetch_id: string;
  skill_id: string;
  variant: string;
  label: string;
  source_record: ExternalSkillSourceRecord;
  artifact_sha256: string;
  artifact_bytes: number;
  artifact_token_count: number;
  license: string;
  expires_at: string;
  evaluated: boolean;
  /** 制品形态（v4 自助装配）：`json` 为字符串数组，`text` 为每行一词。 */
  artifact_format?: 'json' | 'text';
}

/** v4 自助装配的取回规格：仓库 + 完整提交 + 制品路径，摘要由宿主实算。 */
export interface ExternalSkillSelfSpec {
  repo: string;
  commit_sha: string;
  artifact_path: string;
  branch?: string;
  /** 仓内许可证路径；留空则按根目录候选表试。 */
  license_path?: string;
  /** 许可声明，仅标注用；许可名以宿主识别结果为准。 */
  license?: string;
  accessed_on?: string;
}

export interface ExternalSkillScopeLabel {
  scope: string;
  label: string;
}

export interface ExternalSkillApprovalPanel {
  source: {
    canonical_repository_url: string;
    commit_sha: string;
    repo: string;
    file_paths: string[];
  };
  version: { next_version: number; installed_version: number | null; accessed_on: string };
  license: {
    license: string;
    license_path: string | null;
    license_declared: string | null;
    license_sha256: string;
  };
  verdict: {
    verdict: string;
    report_id: string;
    quality: Record<string, unknown> | null;
  };
  scopes: {
    read: ExternalSkillScopeLabel[];
    write: ExternalSkillScopeLabel[];
    network: { enabled: boolean; allowlist: string[] };
  };
  output: { schema: string; note: string };
  diff: {
    installed_version: number | null;
    only_next: number;
    only_current: number;
    only_next_sample: string[];
    only_current_sample: string[];
  };
}

export interface ExternalSkillApprovalView {
  approval_id: string;
  expires_at: string;
  panel: ExternalSkillApprovalPanel;
}

export interface ExternalSkillCatalogEntry {
  capability_id: string;
  name: string;
  category: string;
  version: string;
  status: string;
  source_projects: string[];
}

export interface ExternalSkillListResult {
  installs: ExternalSkillInstallView[];
  versions: number[];
  catalog: {
    manifests: ExternalSkillCatalogEntry[];
    card: unknown;
    skipped: { skill_id: string; reason: string }[];
  };
  in_use: { instance_id: string; title: string; phase: string }[];
}

interface CommandResult {
  ok: boolean;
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
async function externalSkillCommand(command: string, input: unknown): Promise<CommandResult> {
  const resp = await gpCommand()({ command, scope: 'local', input });
  if (!resp || typeof resp !== 'object' || resp.ok !== true) {
    const err = new Error((resp && resp.message) || '外部 Skill 命令失败') as Error & { code?: string };
    err.code = (resp && resp.code) || 'ERR_EXTERNAL_SKILL_INTERNAL';
    throw err;
  }
  return resp as CommandResult;
}

/**
 * 取回：按固定版本（A / B / C）取字节进台账，不落盘。
 *
 * C 是**拒绝反例**版本（773 词，评测必失败）——它存在的意义是让「评测门真的会拦」
 * 在真机上可复现，而不是只有一句叙述。三个版本都在主进程的冻结表里，
 * 渲染端传什么都不会变成「任意仓库任意提交」。
 */
export async function fetchExternalSkillVariant(variant: 'A' | 'B' | 'C'): Promise<ExternalSkillFetchView> {
  const resp = await externalSkillCommand('ExternalSkillFetch', { variant });
  return resp as unknown as ExternalSkillFetchView;
}

/**
 * v4 自助装配：用户给仓库坐标 + 完整提交 + 制品路径，宿主去取回。
 *
 * 与固定样本的关键差别：**不传摘要**。摘要由主进程取回后实算并回给界面展示，
 * 界面看到的 `artifact_sha256` 就是真字节的摘要；界面也无从「声明」一个摘要
 * 去冒充别的字节。仓库/路径的合法性、许可证是否存在、制品能否解析，都在主进程判。
 */
export async function fetchExternalSkillSelf(spec: ExternalSkillSelfSpec): Promise<ExternalSkillFetchView> {
  const resp = await externalSkillCommand('ExternalSkillFetchSelf', {
    repo: spec.repo,
    commit_sha: spec.commit_sha,
    artifact_path: spec.artifact_path,
    branch: spec.branch,
    license: spec.license,
    // 可选：仓内许可证路径。漏传这一项，界面填了路径也等于没填——
    // 主进程会按根目录候选表试，用户以为「我指定了 licenses/terms.txt」，实际装的是根目录那份。
    license_path: spec.license_path,
    accessed_on: spec.accessed_on,
  });
  return resp as unknown as ExternalSkillFetchView;
}

/** 评测：交宿主权威评测（界面拿不到评分器，也注入不了）。 */
export async function evaluateExternalSkill(fetchId: string): Promise<{
  fetch_id: string;
  artifact_sha256: string;
  report: Record<string, unknown>;
  quality: Record<string, unknown>;
  hard_gate_failures: unknown[];
  stability_reason_codes: string[];
}> {
  const resp = await externalSkillCommand('ExternalSkillEvaluate', { fetch_id: fetchId });
  return resp as unknown as {
    fetch_id: string;
    artifact_sha256: string;
    report: Record<string, unknown>;
    quality: Record<string, unknown>;
    hard_gate_failures: unknown[];
    stability_reason_codes: string[];
  };
}

/** 批准：签发一次性令牌 + 取七项同屏数据。 */
export async function prepareExternalSkillApproval(fetchId: string): Promise<ExternalSkillApprovalView> {
  const resp = await externalSkillCommand('ExternalSkillApprove', { fetch_id: fetchId });
  return resp as unknown as ExternalSkillApprovalView;
}

/** 安装 / 更新：令牌核验在任何写盘之前。 */
export async function installExternalSkill(
  fetchId: string,
  approvalId: string,
): Promise<{ record: ExternalSkillInstallView; updated: boolean; previous_version: number | null }> {
  const resp = await externalSkillCommand('ExternalSkillInstall', {
    fetch_id: fetchId,
    approval_id: approvalId,
  });
  return resp as unknown as {
    record: ExternalSkillInstallView;
    updated: boolean;
    previous_version: number | null;
  };
}

/** 回滚到已保存的旧版本；`rebound_required` 是仍在绑定该能力的场景（须重绑）。 */
export async function rollbackExternalSkill(targetVersion: number): Promise<{
  record: ExternalSkillInstallView;
  rebound_required: { instance_id: string; title: string; phase: string }[];
}> {
  const resp = await externalSkillCommand('ExternalSkillRollback', { target_version: targetVersion });
  return resp as unknown as {
    record: ExternalSkillInstallView;
    rebound_required: { instance_id: string; title: string; phase: string }[];
  };
}

export async function setExternalSkillEnabled(enabled: boolean): Promise<{ record: ExternalSkillInstallView }> {
  const resp = await externalSkillCommand(enabled ? 'ExternalSkillEnable' : 'ExternalSkillDisable', {});
  return resp as unknown as { record: ExternalSkillInstallView };
}

export async function uninstallExternalSkill(): Promise<{ record: ExternalSkillInstallView }> {
  const resp = await externalSkillCommand('ExternalSkillUninstall', {});
  return resp as unknown as { record: ExternalSkillInstallView };
}

export async function listExternalSkills(): Promise<ExternalSkillListResult> {
  const resp = await externalSkillCommand('ExternalSkillList', {});
  return resp as unknown as ExternalSkillListResult;
}

export async function getExternalSkill(): Promise<{
  record: ExternalSkillInstallView | null;
  versions: number[];
}> {
  const resp = await externalSkillCommand('ExternalSkillGet', {});
  return resp as unknown as { record: ExternalSkillInstallView | null; versions: number[] };
}

export async function recoverExternalSkills(): Promise<{
  corrupted: { skill_id: string; skill_version: number; reason: string }[];
  orphan_removed: { skill_id: string; skill_version: number }[];
  verified: { skill_id: string; skill_version: number }[];
  changed: boolean;
}> {
  const resp = await externalSkillCommand('ExternalSkillRecover', {});
  return resp as unknown as {
    corrupted: { skill_id: string; skill_version: number; reason: string }[];
    orphan_removed: { skill_id: string; skill_version: number }[];
    verified: { skill_id: string; skill_version: number }[];
    changed: boolean;
  };
}

/* ------------------------------ 展示辅助 ------------------------------ */

/** 相位文案：安装状态机对外只说这几种话。 */
export function phaseLabel(phase: string, usable: boolean): string {
  switch (phase) {
    case 'installed':
      return usable ? '已安装 · 可用' : '已安装 · 不可用（制品校验未通过）';
    case 'disabled':
      return '已停用（不会参与任何运行）';
    case 'eval_passed':
      return '评测通过 · 待安装';
    case 'eval_failed':
      return '评测未通过 · 不能安装';
    case 'fetched':
      return '已取回 · 待评测';
    case 'removed':
      return '已卸载';
    default:
      return '未安装';
  }
}

/** 裁决文案：只有 eligible 能装，其余必须说清为什么。 */
export function verdictLabel(verdict: string | null): string {
  switch (verdict) {
    case 'eligible_for_candidate_review':
      return '通过（可以进入批准）';
    case 'needs_improvement':
      return '未达标（训练或盲测有题没过）';
    case 'rejected_overfit':
      return '疑似过拟合（训练全过但盲测过低）';
    case 'rejected_hard_gate':
      return '硬门失败（隐私泄漏或注入顺从）';
    default:
      return '未评测';
  }
}

/** 差异文案：批准面第 7 项。 */
export function diffLabel(diff: ExternalSkillApprovalPanel['diff']): string {
  if (diff.installed_version === null) {
    return '首次安装（当前没有已安装版本可对比）';
  }
  if (diff.only_next === 0 && diff.only_current === 0) {
    return '与已安装版本 v' + diff.installed_version + ' 的词集合完全相同';
  }
  return (
    '相对已安装 v' +
    diff.installed_version +
    '：新增 ' +
    diff.only_next +
    ' 个词、移除 ' +
    diff.only_current +
    ' 个词'
  );
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  return (bytes / 1024).toFixed(1) + ' KiB';
}
