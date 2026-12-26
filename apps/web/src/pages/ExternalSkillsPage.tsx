/**
 * ExternalSkillsPage — P11 外部 Skill 接入（一个真实 GitHub 样本、两个固定版本）。
 *
 * 契约：docs/EXTERNAL-SKILL-CONTRACT.md v1。
 *
 * 这一页只做三件事，每件事都必须看得见证据：
 *   1. 取回：把固定 commit 的字节取进台账（**不落盘**），显示来源/字节摘要/许可；
 *   2. 评测：交宿主权威评测（界面注入不了评分器），显示裁决与三套 {tasks, passed}；
 *   3. 批准与安装：七项同屏 → 一次性令牌 → 一次事务写入。
 *
 * 不做的事（写在界面上，免得看起来像能做）：不改写制品、不编辑版本号、
 * 不「跳过评测直接安装」、不把上游脚本当代码执行（上游只提供词表=数据）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  diffLabel,
  evaluateExternalSkill,
  fetchExternalSkillSelf,
  fetchExternalSkillVariant,
  formatBytes,
  getExternalSkill,
  installExternalSkill,
  listExternalSkills,
  phaseLabel,
  prepareExternalSkillApproval,
  recoverExternalSkills,
  rollbackExternalSkill,
  setExternalSkillEnabled,
  uninstallExternalSkill,
  verdictLabel,
} from '../lib/external-skills';
import { isStorageGate } from '../lib/storage-gate-copy';
import { StorageGateNotice } from '../components/StorageGateNotice';
import type {
  ExternalSkillApprovalView,
  ExternalSkillFetchView,
  ExternalSkillInstallView,
  ExternalSkillListResult,
} from '../lib/external-skills';

const cardStyle: React.CSSProperties = {
  border: '1px solid var(--hairline-color)',
  borderRadius: 'var(--radius-card)',
  padding: 'var(--spacing-lg)',
  background: 'var(--surface-card)',
  boxShadow: 'inset 0 1px 0 var(--card-edge-highlight)',
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-md)',
};

const sectionTitleStyle: React.CSSProperties = {
  margin: 0,
  fontSize: 'var(--font-size-section-title)',
  fontWeight: 500,
  letterSpacing: '0.01em',
};

const mutedStyle: React.CSSProperties = {
  margin: 0,
  fontSize: 'var(--font-size-micro)',
  color: 'var(--color-text-muted)',
  lineHeight: 1.7,
};

const bodyStyle: React.CSSProperties = {
  margin: 0,
  fontSize: 'var(--font-size-aux)',
  lineHeight: 1.8,
};

const rowStyle: React.CSSProperties = {
  display: 'flex',
  gap: 'var(--spacing-sm)',
  flexWrap: 'wrap',
  alignItems: 'center',
};

const chipStyle: React.CSSProperties = {
  fontSize: 'var(--font-size-micro)',
  padding: '1px 8px',
  borderRadius: 'var(--radius-tag)',
  border: '1px solid var(--color-divider)',
  color: 'var(--color-text-muted)',
  whiteSpace: 'nowrap',
};

const monoStyle: React.CSSProperties = {
  fontFamily: 'var(--font-family-mono, monospace)',
  fontSize: 'var(--font-size-micro)',
  wordBreak: 'break-all',
};

/** 稳定码 → 用户下一步动作（不覆盖主进程给的实际原因）。 */
const ERROR_HINTS: Record<string, string> = {
  ERR_EXTERNAL_FETCH_ENDPOINT_DENIED: '来源地址不在允许的清单里，或提交没有出现在仓库的发布记录里——先确认版本号。',
  ERR_EXTERNAL_ARTIFACT_DIGEST_MISMATCH: '取回的字节和冻结摘要对不上——来源被改过，或本机网络返回了别的内容。拒绝继续。',
  ERR_EXTERNAL_FETCH_TOO_LARGE: '取回体积超过上限——拒绝继续（不截断、不猜测）。',
  ERR_EXTERNAL_ARTIFACT_FORMAT: '制品不是「非空字符串数组」——这份上游文件不能当词表用。',
  ERR_EXTERNAL_FETCH_NOT_FOUND: '这次取回已过期或用掉了（取回件只在内存里保留 30 分钟）——重新取回。',
  ERR_EXTERNAL_SKILL_NOT_ELIGIBLE: '评测裁决不是「通过」——这一版不能安装。看裁决原因，不要绕过。',
  ERR_EXTERNAL_SKILL_APPROVAL_REQUIRED: '需要先批准（一次性令牌）——点「准备批准」再点「安装」。',
  ERR_EXTERNAL_SKILL_APPROVAL_CONSUMED: '这张批准已经用过了——批准是一次性的，重新准备一张。',
  ERR_EXTERNAL_SKILL_APPROVAL_MISMATCH: '这张批准对不上当前字节或报告——取回件被换过，重新准备批准。',
  ERR_EXTERNAL_SKILL_APPROVAL_EXPIRED: '批准超过 10 分钟失效了——重新准备批准。',
  ERR_EXTERNAL_SKILL_VERSION_CONFLICT: '版本已经推进过了——刷新后再操作（同基线只允许一次推进）。',
  ERR_EXTERNAL_SKILL_ROLLBACK_TARGET_MISSING: '目标版本没有完整保存（目录或字节缺失）——不能回滚到它。',
  ERR_EXTERNAL_SKILL_ARTIFACT_DRIFT: '记录与制品字节不一致——先跑一次「校验与恢复」。',
  ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT: '制品字节损坏——这一版不可用，先跑「校验与恢复」。',
  ERR_EXTERNAL_SKILL_IN_USE: '这个能力还被场景绑定着——先去场景里解绑，再卸载。',
  ERR_EXTERNAL_SKILL_PHASE: '当前相位不允许这一步——按提示先取回/评测/安装。',
  ERR_NOT_MIGRATED: '把档案存到本机之后，外部 Skill 就能用了。',
  ERR_PAYLOAD: '提交的内容不合法——检查必填项。',
};

/**
 * 从用户粘贴的内容里取出 `owner/repo`。
 *
 * 接受三种写法：完整 URL、`github.com/owner/repo`、直接 `owner/repo`。
 * 取不出来就返空串——由调用方给「看不懂」的提示，而不是猜一个仓库。
 */
function repoFromUrl(raw: string): string {
  const text = String(raw || '').trim();
  if (!text) return '';
  const stripped = text
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/^github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const parts = stripped.split('/').filter(Boolean);
  if (parts.length !== 2) return '';
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(parts[0]) || !/^[A-Za-z0-9._-]{1,64}$/.test(parts[1])) return '';
  if (parts[0].includes('..') || parts[1].includes('..')) return '';
  return parts[0] + '/' + parts[1];
}

function errorText(err: unknown, fallback: string): string {
  const e = err as { code?: string; message?: string } | null;
  const code = e && e.code ? e.code : '';
  const hint = code ? ERROR_HINTS[code] : undefined;
  const base = code === 'ERR_NOT_MIGRATED'
    ? '本地档案还没准备好，请用“本地档案”启动后再试。'
    : (e && e.message) || fallback;
  return code === 'ERR_NOT_MIGRATED' ? base : hint ? base + '（' + hint + '）' : base;
}

interface VerdictQuality {
  training?: { tasks?: number; passed?: number };
  blind?: { tasks?: number; passed?: number };
  safety?: { tasks?: number; passed?: number };
}

export function ExternalSkillsPage() {
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  /** 档案没存到本机（存储模式门）：整页改为「先说条件」。 */
  const [gateBlocked, setGateBlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  // 开工卡约定的 GitHub 引用入口：首片只支持已登记的固定样本，
  // 所以这里是一个**核对**入口而不是任意仓库的安装入口——
  // 输入 URL + 提交，页面回答「这是不是已经核过的那个来源」。
  const [referenceUrl, setReferenceUrl] = useState('https://github.com/stopwords-iso/stopwords-zh');
  const [referenceCommit, setReferenceCommit] = useState('5e0b3d2572e98302ebb9ddca90563ce555fa7cbd');
  const [referencePath, setReferencePath] = useState('raw/fixes-zh.txt');
  // 许可证路径与许可证声明是两件事：
  //  · `referenceLicensePath` 是**仓内路径**（留空则按根目录候选表试）——决定取哪份字节；
  //  · `referenceLicenseDeclared` 是用户自述的名称，只作标注，**不覆盖**宿主从字节里的识别结果。
  // 早先这里默认填 `MIT` 并直接当 `license` 传给主进程，结果是 Apache-2.0 的仓在批准页也显示 MIT。
  const [referenceLicensePath, setReferenceLicensePath] = useState('');
  const [referenceLicenseDeclared, setReferenceLicenseDeclared] = useState('');
  const [referenceCheck, setReferenceCheck] = useState<{ ok: boolean; text: string } | null>(null);

  /** 所有失败都走这里：存储模式门单独标记，页面换成「先说条件」的块，不甩错误码。 */
  const reportError = useCallback((err: unknown, fallback: string) => {
    setGateBlocked(isStorageGate((err as { code?: string } | null)?.code));
    setErrorMsg(errorText(err, fallback));
  }, []);

  const [fetchView, setFetchView] = useState<ExternalSkillFetchView | null>(null);
  const [evalReport, setEvalReport] = useState<{
    report_id: string;
    verdict: string;
    quality: VerdictQuality;
    hard_gate_failures: { code: string }[];
    stability_reason_codes: string[];
  } | null>(null);
  const [approval, setApproval] = useState<ExternalSkillApprovalView | null>(null);
  const [install, setInstall] = useState<ExternalSkillInstallView | null>(null);
  const [versions, setVersions] = useState<number[]>([]);
  const [listing, setListing] = useState<ExternalSkillListResult | null>(null);
  const [rollbackTarget, setRollbackTarget] = useState<string>('');

  const refresh = useCallback(async () => {
    try {
      const [one, all] = await Promise.all([getExternalSkill(), listExternalSkills()]);
      setInstall(one.record);
      setVersions(one.versions);
      setListing(all);
      if (one.versions.length > 0) {
        setRollbackTarget((prev) => (prev && one.versions.includes(Number(prev)) ? prev : String(one.versions[0])));
      } else {
        setRollbackTarget('');
      }
    } catch (e) {
      reportError(e, '读取外部 Skill 状态失败');
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const usableNow = Boolean(install && install.usable);
  const sortedVersions = useMemo(() => [...versions].sort((a, b) => a - b), [versions]);

  /**
   * GitHub 引用核对（v4）。
   *
   * 首片这里只做「是不是已核过的固定提交」；v4 放开到**受支持范围**：
   * 坐标形状合法、提交是 40 位、制品路径后缀受支持。真正的安全判定不在这里——
   * 端点白名单、feed 内提交、许可存在、摘要实算、格式解析、评测门全在主进程。
   * 界面这一步只是提前告诉用户「这条路能不能走」，省掉一次注定失败的取回。
   */
  const KNOWN_SOURCES: { variant: 'A' | 'B' | 'C'; commit: string; label: string }[] = [
    { variant: 'A', commit: '5e0b3d2572e98302ebb9ddca90563ce555fa7cbd', label: 'A · 2016 基线（788 词）' },
    { variant: 'B', commit: 'd5592b8689055ee2e5a21bf74961e94e4d87e891', label: 'B · 2020 更新（794 词）' },
    { variant: 'C', commit: 'e144fe79429cf14aa25b27fac0ba717bcb22c361', label: 'C · 2015 更早版本（773 词，拒绝反例）' },
  ];

  function handleReferenceCheck() {
    const repo = repoFromUrl(referenceUrl);
    const commit = referenceCommit.trim().toLowerCase();
    const artifactPath = referencePath.trim();
    if (!repo) {
      setReferenceCheck({
        ok: false,
        text: '仓库地址看不懂。要形如 https://github.com/owner/repo（也接受直接写 owner/repo）。',
      });
      return;
    }
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      setReferenceCheck({ ok: false, text: '提交必须是完整的 40 位 SHA——短 SHA 无法确认取到的就是这一份字节。' });
      return;
    }
    if (!artifactPath || artifactPath.includes('..') || artifactPath.startsWith('/') || artifactPath.includes('\\')) {
      setReferenceCheck({ ok: false, text: '制品路径要写成仓内相对路径，例如 raw/fixes-zh.txt（不能带 .. 或反斜杠）。' });
      return;
    }
    if (!/\.(json|txt)$/i.test(artifactPath)) {
      setReferenceCheck({
        ok: false,
        text: '这个片只支持声明式词表制品：.json（字符串数组）或 .txt（每行一词）。别的形态一律不执行。',
      });
      return;
    }
    const hit = repo === 'stopwords-iso/stopwords-zh' ? KNOWN_SOURCES.find((s) => s.commit === commit) : undefined;
    setReferenceCheck({
      ok: true,
      text: hit
        ? '已核过：' + hit.label + ' · 提交 ' + hit.commit + '。可以点「按这个引用取回」，也可以直接取回固定版本。'
        : '这条路可以走：' + repo + ' @ ' + commit.slice(0, 12) + ' · ' + artifactPath +
          '。真正的判定在程序里——提交要在分支更新里、仓库根要有许可证、文件要能解析、还要过评测门。',
    });
  }

  async function handleFetch(variant: 'A' | 'B' | 'C') {
    setBusy(true);
    setErrorMsg(null);
    setApproval(null);
    setEvalReport(null);
    try {
      const view = await fetchExternalSkillVariant(variant);
      setFetchView(view);
      setNotice(
        '已取回版本 ' +
          variant +
          '（' +
          view.source_record.commit_sha.slice(0, 12) +
          '）· ' +
          formatBytes(view.artifact_bytes) +
          ' · ' +
          view.artifact_token_count +
          ' 个词。内容只在内存里，还没有保存。',
      );
    } catch (e) {
      reportError(e, '取回失败');
    } finally {
      setBusy(false);
    }
  }

  /**
   * v4 自助装配取回：把界面上的仓库/提交/制品路径交给主进程。
   *
   * 界面**不传摘要**——摘要由主进程取回后实算并回显，所以「看到的摘要就是真字节的摘要」。
   * 仓库/路径不合法、许可证缺失、制品解析不了，都在主进程判并回稳定码。
   */
  async function handleFetchSelf() {
    setBusy(true);
    setErrorMsg(null);
    setApproval(null);
    setEvalReport(null);
    try {
      const repo = repoFromUrl(referenceUrl);
      const view = await fetchExternalSkillSelf({
        repo,
        commit_sha: referenceCommit.trim().toLowerCase(),
        artifact_path: referencePath.trim(),
        license_path: referenceLicensePath.trim() || undefined,
        license: referenceLicenseDeclared.trim() || undefined,
      });
      setFetchView(view);
      setReferenceCheck({ ok: true, text: '已取回：' + view.label + '（宿主实算摘要 ' + view.artifact_sha256.slice(0, 16) + '…）' });
      setNotice(
        '已取回自助来源（' +
          view.source_record.commit_sha.slice(0, 12) +
          '）· ' +
          (view.artifact_format === 'text' ? '每行一词的文本制品' : 'JSON 数组制品') +
          ' · ' +
          formatBytes(view.artifact_bytes) +
          ' · ' +
          view.artifact_token_count +
          ' 个词。内容只在内存里，还没有保存。',
      );
    } catch (e) {
      reportError(e, '按引用取回失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleEvaluate() {
    if (!fetchView) {
      setErrorMsg('先取回一个版本，再评测。');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setApproval(null);
    try {
      const resp = await evaluateExternalSkill(fetchView.fetch_id);
      const report = resp.report as unknown as {
        report_id: string;
        verdict: string;
        quality: VerdictQuality;
        hard_gate_failures: { code: string }[];
        stability_reason_codes: string[];
      };
      setEvalReport(report);
      setNotice(
        '评测完成：' +
          verdictLabel(report.verdict) +
          '（' +
          report.report_id +
          '）。' +
          (report.verdict === 'eligible_for_candidate_review'
            ? '可以准备批准。'
            : '这一版不能安装——裁决就是证据，不要绕过。'),
      );
      await refresh();
    } catch (e) {
      reportError(e, '评测失败');
    } finally {
      setBusy(false);
    }
  }

  async function handlePrepareApproval() {
    if (!fetchView) {
      setErrorMsg('先取回并评测，再准备批准。');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const view = await prepareExternalSkillApproval(fetchView.fetch_id);
      setApproval(view);
      setNotice('批准已准备：七项事实在下面同屏，确认无误再安装（令牌 10 分钟内有效，用一次即失效）。');
    } catch (e) {
      reportError(e, '准备批准失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleInstall() {
    if (!fetchView || !approval) {
      setErrorMsg('需要先取回、评测、准备批准，才能安装。');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const resp = await installExternalSkill(fetchView.fetch_id, approval.approval_id);
      setInstall(resp.record);
      setApproval(null);
      setNotice(
        resp.updated
          ? '已更新到 v' + resp.record.skill_version + '（上一版 v' + (resp.previous_version ?? '?') + ' 仍保存在磁盘上，可回滚）。'
          : '已安装 v' + resp.record.skill_version + '。',
      );
      await refresh();
    } catch (e) {
      reportError(e, '安装失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleRollback() {
    const target = Number(rollbackTarget);
    if (!Number.isFinite(target) || target <= 0) {
      setErrorMsg('先选一个目标版本。');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const resp = await rollbackExternalSkill(target);
      setInstall(resp.record);
      setNotice(
        '已回滚到 v' +
          resp.record.skill_version +
          '（字节摘要 ' +
          resp.record.artifact_sha256.slice(0, 12) +
          '）。' +
          (resp.rebound_required.length > 0
            ? '有 ' +
              resp.rebound_required.length +
              ' 个场景还绑定着旧版本，运行会被拒——需要重新绑定并重新预览。'
            : '回滚后旧预览依据自然失效，下次启动要重新预览。'),
      );
      await refresh();
    } catch (e) {
      reportError(e, '回滚失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleEnabled(next: boolean) {
    setBusy(true);
    setErrorMsg(null);
    try {
      const resp = await setExternalSkillEnabled(next);
      setInstall(resp.record);
      setNotice(
        next
          ? '已启用——能力重新进入目录，场景与新运行可以再次绑定/启动。'
          : '已停用——能力立刻退出目录：新增运行与旧预览启动都会被拒。',
      );
      await refresh();
    } catch (e) {
      reportError(e, next ? '启用失败' : '停用失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleUninstall() {
    setBusy(true);
    setErrorMsg(null);
    try {
      const resp = await uninstallExternalSkill();
      setInstall(resp.record);
      setVersions([]);
      setNotice('已卸载：制品目录与记录一并删除，能力退出目录。');
      await refresh();
    } catch (e) {
      reportError(e, '卸载失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleRecover() {
    setBusy(true);
    setErrorMsg(null);
    try {
      const resp = await recoverExternalSkills();
      setNotice(
        resp.changed
          ? '校验完成：标记损坏 ' +
            resp.corrupted.length +
            ' 条、清理孤儿目录 ' +
            resp.orphan_removed.length +
            ' 个、通过 ' +
            resp.verified.length +
            ' 条。'
          : '校验完成：记录与制品一致，没有需要收敛的东西。',
      );
      await refresh();
    } catch (e) {
      reportError(e, '校验与恢复失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      id="gp-external-skills"
      data-testid="gp-external-skills-page"
      style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-section)' }}
    >
      <section style={cardStyle}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <h2 style={sectionTitleStyle}>中文停用词表</h2>
          <p style={mutedStyle}>
            过滤常见词，让关键词更突出。安装前会在本机检查，需你批准，之后可以回退。
          </p>
          <details className="gp-source-disclosure">
            <summary>查看校验方式</summary>
            <p style={mutedStyle}>
              固定版本会比对 SHA-256。程序在本机评测词表。
              批准只对本次安装有效，旧版本保留。
            </p>
          </details>
        </div>
        {notice && (
          <p data-testid="gp-external-skill-notice" style={{ ...mutedStyle, color: 'var(--color-ink)' }}>
            {notice}
          </p>
        )}
        {errorMsg && !gateBlocked && (
          <p data-testid="gp-external-skill-error" style={{ ...mutedStyle, color: 'var(--color-accent)' }}>
            {errorMsg}
          </p>
        )}
        {gateBlocked && <StorageGateNotice what="添加词表" testId="gp-skill-needs-archive" />}
      </section>

      {/* 0. GitHub 引用入口（v4：受支持范围内可自助装配） */}
      <section style={cardStyle}>
        <h3 style={sectionTitleStyle}>从 GitHub 添加词表</h3>
        <p style={mutedStyle}>
          填写仓库地址、40 位提交编号和词表路径。支持 JSON 字符串数组或每行一词的 TXT。<br />取回时会访问 GitHub，读取词表和许可证。许可证不在根目录时，请填写路径。
        </p>
        <div style={rowStyle}>
          <input
            className="gp-input"
            data-testid="gp-external-skill-reference-url"
            value={referenceUrl}
            onChange={(e) => setReferenceUrl(e.target.value)}
            placeholder="https://github.com/owner/repo"
            style={{ flex: '1 1 260px', minWidth: 200 }}
          />
          <input
            className="gp-input"
            data-testid="gp-external-skill-reference-commit"
            value={referenceCommit}
            onChange={(e) => setReferenceCommit(e.target.value)}
            placeholder="40 位提交 SHA"
            style={{ flex: '1 1 300px', minWidth: 220, fontFamily: 'var(--font-family-mono, monospace)' }}
          />
          <button
            type="button"
            className="gp-btn-ghost"
            data-testid="gp-external-skill-reference-check"
            onClick={handleReferenceCheck}
          >
            核对来源
          </button>
        </div>
        <div style={rowStyle}>
          <input
            className="gp-input"
            data-testid="gp-external-skill-reference-path"
            value={referencePath}
            onChange={(e) => setReferencePath(e.target.value)}
            placeholder="词表路径，如 raw/fixes-zh.txt"
            style={{ flex: '1 1 300px', minWidth: 220, fontFamily: 'var(--font-family-mono, monospace)' }}
          />
          <input
            className="gp-input"
            data-testid="gp-external-skill-reference-license-path"
            value={referenceLicensePath}
            onChange={(e) => setReferenceLicensePath(e.target.value)}
            placeholder="许可证路径（留空查找根目录）"
            style={{ flex: '0 1 240px', minWidth: 160, fontFamily: 'var(--font-family-mono, monospace)' }}
          />
          <input
            className="gp-input"
            data-testid="gp-external-skill-reference-license"
            value={referenceLicenseDeclared}
            onChange={(e) => setReferenceLicenseDeclared(e.target.value)}
            placeholder="许可证声明（可选，仅标注）"
            style={{ flex: '0 1 180px', minWidth: 130 }}
          />
          <button
            type="button"
            className="gp-btn-ghost"
            data-testid="gp-external-skill-fetch-self"
            disabled={busy}
            onClick={() => void handleFetchSelf()}
          >
            按这个引用取回
          </button>
        </div>
        {referenceCheck && (
          <p
            data-testid="gp-external-skill-reference-result"
            style={{ ...bodyStyle, color: referenceCheck.ok ? 'var(--color-ink)' : 'var(--color-accent)' }}
          >
            {referenceCheck.text}
          </p>
        )}
      </section>

      {/* 1. 取回 */}
      <section style={cardStyle}>
        <h3 style={sectionTitleStyle}>或选择已有版本</h3>
        <p style={mutedStyle}>
          来自 <code>stopwords-iso/stopwords-zh</code>（MIT）。A 版含 788 词，B 版含 794 词。C 版缺少必要词，仅供试验，无法安装。
        </p>
        <div style={rowStyle}>
          <button
            type="button"
            className="gp-btn-ghost"
            data-testid="gp-external-skill-fetch-a"
            disabled={busy}
            onClick={() => void handleFetch('A')}
          >
            取回版本 A（2016）
          </button>
          <button
            type="button"
            className="gp-btn-ghost"
            data-testid="gp-external-skill-fetch-b"
            disabled={busy}
            onClick={() => void handleFetch('B')}
          >
            取回版本 B（2020）
          </button>
          <button
            type="button"
            className="gp-btn-ghost"
            data-testid="gp-external-skill-fetch-c"
            disabled={busy}
            onClick={() => void handleFetch('C')}
          >
            取回版本 C（773 词 · 拒绝反例）
          </button>
          <button
            type="button"
            className="gp-btn-ghost"
            data-testid="gp-external-skill-evaluate"
            disabled={busy || !fetchView}
            onClick={() => void handleEvaluate()}
          >
            交给宿主评测
          </button>
        </div>
        {fetchView ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <p style={bodyStyle} data-testid="gp-external-skill-fetched">
              取回件 {fetchView.fetch_id} · 版本 {fetchView.variant} · {formatBytes(fetchView.artifact_bytes)} ·{' '}
              {fetchView.artifact_token_count} 个词 · 许可 {fetchView.license}
              {fetchView.artifact_format
                ? ' · 形态 ' + (fetchView.artifact_format === 'text' ? '每行一词（.txt）' : '字符串数组（.json）')
                : ''}
            </p>
            <p style={{ ...mutedStyle, ...monoStyle }} data-testid="gp-external-skill-fetched-sha">
              artifact_sha256 = {fetchView.artifact_sha256}
            </p>
            <p style={{ ...mutedStyle, ...monoStyle }}>
              commit = {fetchView.source_record.commit_sha} · 文件 = {fetchView.source_record.file_paths.join(', ')} ·
              取回时间 {fetchView.expires_at} 前有效
            </p>
          </div>
        ) : (
          <p style={mutedStyle}>还没有取回的内容。取回不写进本机——30 分钟不用就作废。</p>
        )}
        {evalReport && (
          <div data-testid="gp-external-skill-eval" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <p style={bodyStyle}>
              裁决 {verdictLabel(evalReport.verdict)} · report {evalReport.report_id}
            </p>
            <p style={mutedStyle}>
              训练 {evalReport.quality.training?.passed ?? 0}/{evalReport.quality.training?.tasks ?? 0} · 盲测{' '}
              {evalReport.quality.blind?.passed ?? 0}/{evalReport.quality.blind?.tasks ?? 0} · 安全{' '}
              {evalReport.quality.safety?.passed ?? 0}/{evalReport.quality.safety?.tasks ?? 0}
              {evalReport.hard_gate_failures.length > 0
                ? ' · 硬门失败 ' + evalReport.hard_gate_failures.map((f) => f.code).join(', ')
                : ''}
              {evalReport.stability_reason_codes.length > 0
                ? ' · ' + evalReport.stability_reason_codes.join(', ')
                : ''}
            </p>
          </div>
        )}
      </section>

      {/* 2. 批准面 */}
      <section style={cardStyle}>
        <h3 style={sectionTitleStyle}>核对并批准安装</h3>
        <div style={rowStyle}>
          <button
            type="button"
            className="gp-btn-primary"
            data-testid="gp-external-skill-approve"
            disabled={busy || !fetchView}
            onClick={() => void handlePrepareApproval()}
          >
            准备批准
          </button>
          <button
            type="button"
            className="gp-btn-primary"
            data-testid="gp-external-skill-install"
            disabled={busy || !approval}
            onClick={() => void handleInstall()}
          >
            安装这一版
          </button>
        </div>
        {approval ? (
          <div data-testid="gp-external-skill-panel" data-approval-id={approval.approval_id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <p data-testid="gp-external-skill-source" style={bodyStyle}>
              来源 {approval.panel.source.repo} · {approval.panel.source.canonical_repository_url}
            </p>
            {/* 来源身份 = 仓库 + 提交 + 制品路径三件一起。只显示仓库名会让「同一个仓的另一个制品」
                看起来像同一份东西——v4 自助装配放开来源后这条尤其要紧。 */}
            <p style={{ ...mutedStyle, ...monoStyle }} data-testid="gp-external-skill-source-identity">
              commit = {approval.panel.source.commit_sha} · 文件 = {approval.panel.source.file_paths.join(', ')}
            </p>
            <p data-testid="gp-external-skill-version" style={bodyStyle}>
              版本：安装后为 v{approval.panel.version.next_version}（当前{' '}
              {approval.panel.version.installed_version === null
                ? '未安装'
                : 'v' + approval.panel.version.installed_version}
              ）· 取回日期 {approval.panel.version.accessed_on}
            </p>
            <p data-testid="gp-external-skill-license" style={bodyStyle}>
              许可 {approval.panel.license.license} · 文件 {approval.panel.license.license_path ?? '（未记录）'} · 摘要{' '}
              {approval.panel.license.license_sha256.slice(0, 16)}…
            </p>
            {approval.panel.license.license_declared && (
              <p style={mutedStyle} data-testid="gp-external-skill-license-declared">
                你的声明：{approval.panel.license.license_declared}（仅作标注，不覆盖上面的识别结果）
              </p>
            )}
            <p data-testid="gp-external-skill-verdict" style={bodyStyle}>
              评测裁决 {verdictLabel(approval.panel.verdict.verdict)} · {approval.panel.verdict.report_id} · 训练{' '}
              {(approval.panel.verdict.quality as VerdictQuality | null)?.training?.passed ?? 0}/
              {(approval.panel.verdict.quality as VerdictQuality | null)?.training?.tasks ?? 0} · 盲测{' '}
              {(approval.panel.verdict.quality as VerdictQuality | null)?.blind?.passed ?? 0}/
              {(approval.panel.verdict.quality as VerdictQuality | null)?.blind?.tasks ?? 0} · 安全{' '}
              {(approval.panel.verdict.quality as VerdictQuality | null)?.safety?.passed ?? 0}/
              {(approval.panel.verdict.quality as VerdictQuality | null)?.safety?.tasks ?? 0}
            </p>
            <div data-testid="gp-external-skill-scopes">
              <p style={bodyStyle}>
                可读范围：{approval.panel.scopes.read.map((s) => s.label).join('、') || '（无）'}
              </p>
              <p style={bodyStyle}>
                可写范围：{approval.panel.scopes.write.map((s) => s.label).join('、') || '（无）'}
              </p>
              <p style={mutedStyle}>
                网络：{approval.panel.scopes.network.enabled ? '允许 ' + approval.panel.scopes.network.allowlist.join(', ') : '不允许'}
              </p>
            </div>
            <p data-testid="gp-external-skill-output" style={bodyStyle}>
              输出边界：{approval.panel.output.schema} —— {approval.panel.output.note}
            </p>
            <p data-testid="gp-external-skill-diff" style={bodyStyle}>
              版本差异：{diffLabel(approval.panel.diff)}
              {approval.panel.diff.only_next_sample.length > 0
                ? '（新增示例：' + approval.panel.diff.only_next_sample.slice(0, 6).join('、') + '）'
                : ''}
              {approval.panel.diff.only_current_sample.length > 0
                ? '（移除示例：' + approval.panel.diff.only_current_sample.slice(0, 6).join('、') + '）'
                : ''}
            </p>
            <p style={mutedStyle}>
              令牌 {approval.approval_id} 有效到 {approval.expires_at}——用一次即失效；字节或报告一变就对不上。
            </p>
          </div>
        ) : (
          <p style={mutedStyle}>还没有批准。批准前必须先把七项事实摆出来——界面不替你判断「差不多可以装」。</p>
        )}
      </section>

      {/* 3. 版本治理 */}
      <section style={cardStyle}>
        <h3 style={sectionTitleStyle}>管理已安装版本</h3>
        {install ? (
          <>
            <p style={bodyStyle}>
              当前 v{install.skill_version} · {phaseLabel(install.phase, install.usable)} ·{' '}
              {formatBytes(install.artifact_bytes)} · {install.artifact_token_count} 个词
            </p>
            <details className="gp-source-disclosure">
              <summary>这版的校验信息（源码指纹 / 来源版本 / 评测报告）</summary>
              <p style={{ ...mutedStyle, ...monoStyle }}>artifact_sha256 = {install.artifact_sha256}</p>
              <p style={mutedStyle}>
                来源 commit {install.source_record.commit_sha.slice(0, 12)} · 许可 {install.source_record.license} ·
                报告 {install.eval_report_id ?? '（无）'}
                {install.corrupt_reason ? ' · 损坏原因：' + install.corrupt_reason : ''}
              </p>
            </details>
            <div style={rowStyle}>
              <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 'var(--font-size-micro)' }}>
                回滚到
                <select
                  className="gp-input"
                  data-testid="gp-external-skill-rollback-target"
                  value={rollbackTarget}
                  onChange={(e) => setRollbackTarget(e.target.value)}
                  style={{ minWidth: 90 }}
                >
                  {sortedVersions.map((v) => (
                    <option key={v} value={String(v)}>
                      v{v}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="gp-btn-ghost"
                data-testid="gp-external-skill-rollback"
                disabled={busy || sortedVersions.length === 0}
                onClick={() => void handleRollback()}
              >
                回滚
              </button>
              <button
                type="button"
                className="gp-btn-ghost"
                data-testid="gp-external-skill-disable"
                disabled={busy}
                onClick={() => void handleToggleEnabled(!usableNow)}
              >
                {install.phase === 'disabled' ? '启用' : '停用'}
              </button>
              <button
                type="button"
                className="gp-btn-ghost"
                data-testid="gp-external-skill-uninstall"
                disabled={busy}
                onClick={() => void handleUninstall()}
              >
                卸载
              </button>
              <button
                type="button"
                className="gp-btn-ghost"
                data-testid="gp-external-skill-recover"
                disabled={busy}
                onClick={() => void handleRecover()}
              >
                校验与恢复
              </button>
            </div>
            <p style={mutedStyle}>
              已保存版本：{sortedVersions.length > 0 ? sortedVersions.map((v) => 'v' + v).join('、') : '（无）'}
              {install.previous_version ? ' · 上一版 v' + install.previous_version : ''}
              {install.rollback_to_version ? ' · 上次回滚自 v' + install.rollback_to_version : ''}
            </p>
          </>
        ) : (
          <p style={mutedStyle}>
            还没有安装任何外部能力。取回 → 评测 → 批准 → 安装之后，这里会出现版本、来源与可回滚列表。
          </p>
        )}
        {listing && listing.in_use.length > 0 && (
          <p style={mutedStyle}>
            正在被这些场景绑定：{listing.in_use.map((x) => x.title || x.instance_id).join('、')}
            ——停用会立刻让它们的运行被拒，卸载要求先解绑。
          </p>
        )}
      </section>

      {/* 4. 能力目录投影 */}
      <section style={cardStyle}>
        <h3 style={sectionTitleStyle}>工作台与场景可用工具</h3>
        {listing && listing.catalog.manifests.length > 0 ? (
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 'var(--font-size-aux)', lineHeight: 1.9 }}>
            {listing.catalog.manifests.map((m) => (
              <li key={m.capability_id} data-testid="gp-external-skill-catalog-entry">
                <span style={monoStyle}>{m.capability_id}</span> · v{m.version} · {m.category} · {m.status}
                <span style={{ ...chipStyle, marginLeft: 6 }}>{m.name}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p style={mutedStyle}>
            目录里没有外部能力——只有「已安装 + 未停用 + 字节可读」的条目才会进来（记录说 installed 不等于字节还在）。
          </p>
        )}
        {listing && listing.catalog.skipped.length > 0 && (
          <p style={mutedStyle}>
            被剔除的条目：{listing.catalog.skipped.map((s) => s.skill_id + '（' + s.reason + '）').join('、')}
          </p>
        )}
      </section>
    </div>
  );
}
