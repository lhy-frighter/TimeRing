/**
 * CapabilityEvidencePage — P5 能力证据集（整理 → 选择 → 导出）。
 *
 * 契约：docs/CAPABILITY-EVIDENCE-CONTRACT.md v1。
 *
 * 这一页只做三件事，每件事都要看得见证据：
 *   1. 整理：把「能力缺口 → 实践 → 完成证据 → 适用情境」串成一套可编辑的证据；
 *   2. 选择：只有用户明确勾选的条目才会进入导出；
 *   3. 导出：生成一份本地 Markdown，只带选中且仍然有效的条目，并回报跳过了哪些、为什么。
 *
 * 不做的事（写在界面上，免得看起来像能做）：
 *   - 不改写实践记录与复盘正文（这里只读）；
 *   - 不把失效条目从列表里悄悄删掉（留在原位、只说原因）；
 *   - 不在导出里带任何「当前不可用」的内容。
 *
 * 活体判定由主进程在读取时重算（practice → unit / action / reflection），
 * 界面只渲染解析结果——两处各写一遍必然漂移。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { getKnowledgeWorkbenchSnapshot } from '../lib/data-command';
import { useKernel } from '../lib/kernel-context';
import {
  addEvidenceItem,
  createEvidenceSet,
  deleteEvidenceSet,
  editEvidenceItem,
  exportEvidenceMarkdown,
  invalidReasonLabel,
  listEvidenceSets,
  practiceStatusLabel,
  previewEvidenceMarkdown,
  removeEvidenceItem,
  saveEvidenceSet,
  setEvidenceSelection,
  skipReasonLabel,
} from '../lib/capability-evidence';
import type { EvidenceResolution, EvidenceSetRecord } from '../lib/capability-evidence';
import { isStorageGate } from '../lib/storage-gate-copy';
import { StorageGateNotice } from '../components/StorageGateNotice';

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

/** 稳定码 → 用户下一步动作（不覆盖主进程给的实际原因）。 */
const ERROR_HINTS: Record<string, string> = {
  ERR_EVIDENCE_SET_NOT_FOUND: '这套证据集不存在了——刷新列表重选。',
  ERR_EVIDENCE_SET_LIMIT: '证据集数量到上限了——先整理或删除一套，再新建。',
  ERR_EVIDENCE_ITEM_LIMIT: '这套证据集条目到上限了——先移除一条再添加。',
  ERR_EVIDENCE_PRACTICE_DUPLICATE: '这条实践已经在这套证据集里了——直接编辑它，不要重复添加。',
  ERR_EVIDENCE_PRACTICE_UNAVAILABLE: '这条实践记录当前不可用（知识/行动/复盘有一环已失效）——先回到知识页补全，或换一条。',
  ERR_EVIDENCE_REVISION_CONFLICT: '这套证据集已被改动（可能在另一个窗口）——刷新后再保存。',
  ERR_EVIDENCE_EXPORT_EMPTY: '没有选中且仍然有效的条目——先勾选，或修好失效的那条。',
  ERR_EVIDENCE_EXPORT_FAILED: '写文件失败——换一个位置再试。',
  ERR_EVIDENCE_GOAL_UNAVAILABLE: '这个长期目标已不可用（已结束或被擦除）——换一个进行中的目标。',
  ERR_NOT_MIGRATED: '把档案存到本机之后，证据集就能用了。',
  ERR_PAYLOAD: '提交的内容不合法——检查必填项。',
};

function errorText(err: unknown, fallback: string): string {
  const e = err as { code?: string; message?: string } | null;
  const code = e && e.code ? e.code : '';
  const hint = code ? ERROR_HINTS[code] : undefined;
  /* 不把主进程的启动参数/内部原因直接推给用户；详细码仍保留在日志与开发诊断里。 */
  const base = code === 'ERR_NOT_MIGRATED'
    ? '你现在的记录还放在浏览器里，先把档案存到本机。'
    : (e && e.message) || fallback;
  return code === 'ERR_NOT_MIGRATED' ? base : hint ? base + '（' + hint + '）' : base;
}

interface GoalOption {
  id: string;
  title: string;
}

export function CapabilityEvidencePage({ onNavigate }: { onNavigate?: (page: 'growth') => void } = {}) {
  const { kernel, version } = useKernel();
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  /** 档案没存到本机（存储模式门）：整页改为「先说条件」，而不是红字报错。 */
  const [gateBlocked, setGateBlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sets, setSets] = useState<{ set: EvidenceSetRecord; items: EvidenceResolution[] }[]>([]);
  const [selectedSetId, setSelectedSetId] = useState<string | null>(null);
  /** 正在往返的勾选（item_id → 用户刚点的值）；只为让复选框立刻响应，不参与业务判断。 */
  const [pendingSelect, setPendingSelect] = useState<Record<string, boolean>>({});
  const [goalId, setGoalId] = useState<string>('');
  const [practices, setPractices] = useState<Record<string, unknown>[]>([]);
  const [practiceId, setPracticeId] = useState<string>('');
  const [draftTitle, setDraftTitle] = useState('');
  const [draftSummary, setDraftSummary] = useState('');
  const [gapDrafts, setGapDrafts] = useState<Record<string, string>>({});
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({});
  const [exportResult, setExportResult] = useState<{
    file_path?: string;
    exported: number;
    skipped: { item_id: string; reason: string }[];
  } | null>(null);
  /**
   * 导出预览：用户点「预览导出」后拿到的将写入内容。
   * 预览里带 `preview_receipt_id`，确认写入时回传——主进程写的就是预览时那段文本，
   * 所以文件和预览逐字一致（含生成时间）。凭据过期或内容变了，写入会被拒。
   */
  const [preview, setPreview] = useState<{
    text: string;
    generated_at: string;
    exported: number;
    skipped: { item_id: string; reason: string }[];
    receiptId: string;
  } | null>(null);

  /** 进行中的长期目标：只有 active 的目标能挂证据集（已结束的目标挂上去等于挂在一段已经收尾的历史上）。 */
  const goals = useMemo<GoalOption[]>(() => {
    void version;
    const list = kernel.queryContext({ type: 'goal', status: 'active' });
    return list
      .filter((g) => (g as Record<string, unknown>).goal_status === 'active')
      .map((g) => ({ id: String(g.id), title: String((g as Record<string, unknown>).title ?? '') }));
    // kernel 是稳定单例，version 才是数据变化的信号
  }, [kernel, version]);

  const selected = sets.find((s) => s.set.set_id === selectedSetId) ?? null;

  /** 所有失败都走这里：存储模式门单独标记，页面上换成「先说条件」的块，不甩错误码。 */
  const reportError = useCallback((err: unknown, fallback: string) => {
    setGateBlocked(isStorageGate((err as { code?: string } | null)?.code));
    setErrorMsg(errorText(err, fallback));
  }, []);

  const refresh = useCallback(async (keepId?: string | null) => {
    const list = await listEvidenceSets();
    setSets(list);
    const wanted = keepId ?? selectedSetId;
    if (wanted && list.some((s) => s.set.set_id === wanted)) {
      setSelectedSetId(wanted);
    } else {
      setSelectedSetId(list.length > 0 ? list[0].set.set_id : null);
    }
  }, [selectedSetId]);

  useEffect(() => {
    void (async () => {
      try {
        await refresh(null);
      } catch (e) {
        reportError(e, '读取证据集失败');
      }
      try {
        const snap = await getKnowledgeWorkbenchSnapshot();
        setPractices((snap.practices ?? []) as Record<string, unknown>[]);
      } catch {
        // 实践列表读不到时页面仍可用：只是「添加条目」暂时没有可选来源
        setPractices([]);
      }
    })();
    // 只在挂载时拉一次；之后的刷新由各动作显式触发（避免每次版本变化都重拉）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 切换证据集时把编辑草稿对齐到当前集合，避免「改的是 A、保存的是 B」
  useEffect(() => {
    if (!selected) {
      setDraftTitle('');
      setDraftSummary('');
      setGapDrafts({});
      setContextDrafts({});
      return;
    }
    setDraftTitle(selected.set.title);
    setDraftSummary(selected.set.summary);
    const gaps: Record<string, string> = {};
    const contexts: Record<string, string> = {};
    for (const it of selected.set.items) {
      gaps[it.item_id] = it.capability_gap;
      contexts[it.item_id] = it.applicable_context;
    }
    setGapDrafts(gaps);
    setContextDrafts(contexts);
    setExportResult(null);
    // 预览属于「上一份内容」：集合切换或修订变化后必须作废，否则会拿着旧文本确认写入。
    setPreview(null);
  }, [selectedSetId, selected?.set.revision, selected]);

  const run = useCallback(
    async (label: string, fn: () => Promise<void>) => {
      setBusy(true);
      setErrorMsg(null);
      setGateBlocked(false);
      setNotice(null);
      try {
        await fn();
      } catch (e) {
        reportError(e, label + '失败');
      } finally {
        setBusy(false);
      }
    },
    [reportError],
  );

  const handleCreate = useCallback(() => {
    void run('新建证据集', async () => {
      if (!goalId) {
        setErrorMsg('先选一个进行中的长期目标——证据集要挂在目标上才有下一次使用。');
        return;
      }
      const res = await createEvidenceSet({ goal_id: goalId });
      await refresh(res.set.set_id);
      setNotice(res.existing
        ? '这个目标已经有一套证据集了，已切到它。'
        : '已新建证据集：现在可以把实践记录一条条加进来。');
    });
  }, [goalId, refresh, run]);

  const handleSaveSet = useCallback(() => {
    void run('保存证据集', async () => {
      if (!selected) return;
      const res = await saveEvidenceSet({
        set_id: selected.set.set_id,
        base_revision: selected.set.revision,
        title: draftTitle,
        summary: draftSummary,
      });
      await refresh(res.set.set_id);
      setNotice('标题与摘要已保存。');
    });
  }, [draftSummary, draftTitle, refresh, run, selected]);

  const handleAddItem = useCallback(() => {
    void run('添加证据', async () => {
      if (!selected) return;
      if (!practiceId) {
        setErrorMsg('先选一条实践记录——证据来自真实的实践，不是手写的结论。');
        return;
      }
      const res = await addEvidenceItem({ set_id: selected.set.set_id, practice_id: practiceId });
      await refresh(res.set.set_id);
      setPracticeId('');
      setNotice('已加入证据集：补一句能力缺口与适用情境，它才说得清「哪一次、在什么条件下」。');
    });
  }, [practiceId, refresh, run, selected]);

  const handleSaveItem = useCallback((itemId: string) => {
    void run('保存条目', async () => {
      if (!selected) return;
      const res = await editEvidenceItem({
        set_id: selected.set.set_id,
        item_id: itemId,
        capability_gap: gapDrafts[itemId] ?? '',
        applicable_context: contextDrafts[itemId] ?? '',
      });
      await refresh(res.set.set_id);
      setNotice('这条证据的能力缺口与适用情境已保存。');
    });
  }, [contextDrafts, gapDrafts, refresh, run, selected]);

  const handleRemoveItem = useCallback((itemId: string) => {
    void run('移除条目', async () => {
      if (!selected) return;
      const res = await removeEvidenceItem({ set_id: selected.set.set_id, item_id: itemId });
      await refresh(res.set.set_id);
      setNotice('已从证据集移除这条（实践记录本身没有动）。');
    });
  }, [refresh, run, selected]);

  /**
   * 勾选「进导出与召回」是打一次主进程、再整份刷新回来的往返。
   * 如果复选框严格跟着服务端数据走，点击到刷新回来之间它会自己弹回原样——
   * 看起来像点了没反应，用户会再点一次（那一次反而把刚勾上的又取消掉）。
   * 所以这里先按用户意图立即显示，等刷新回来再交还给真实数据；失败就退回原样。
   */
  const handleToggle = useCallback((itemId: string, next: boolean) => {
    if (pendingSelect[itemId] !== undefined) return; // 同一条正在往返，忽略连点
    setPendingSelect((prev) => ({ ...prev, [itemId]: next }));
    void run('切换选中', async () => {
      const clearPending = () =>
        setPendingSelect((prev) => {
          const rest = { ...prev };
          delete rest[itemId];
          return rest;
        });
      try {
        if (!selected) return;
        const ids = selected.set.items
          .filter((it) => (it.item_id === itemId ? next : it.selected))
          .map((it) => it.item_id);
        const res = await setEvidenceSelection({ set_id: selected.set.set_id, selected_item_ids: ids });
        await refresh(res.set.set_id);
      } catch (err) {
        setPendingSelect((prev) => ({ ...prev, [itemId]: !next })); // 失败先退回，再清pending
        throw err;
      } finally {
        clearPending();
      }
    });
  }, [pendingSelect, refresh, run, selected]);

  const handlePreviewExport = useCallback(() => {
    void run('生成导出预览', async () => {
      if (!selected) return;
      const res = await previewEvidenceMarkdown(selected.set.set_id);
      setExportResult(null);
      setPreview({
        text: res.text,
        generated_at: res.generated_at,
        exported: (res.exported_item_ids ?? []).length,
        skipped: res.skipped_reasons ?? [],
        receiptId: res.preview_receipt_id,
      });
      setNotice('这是将写入文件的全部内容。确认无误再选择保存位置。');
    });
  }, [run, selected]);

  const handleConfirmExport = useCallback(() => {
    void run('导出证据', async () => {
      if (!selected || !preview) return;
      const res = await exportEvidenceMarkdown(selected.set.set_id, preview.receiptId);
      if (res.canceled) {
        setNotice('已取消导出，没有写任何文件。');
        return;
      }
      setExportResult({
        file_path: res.file_path,
        exported: (res.exported_item_ids ?? []).length,
        skipped: res.skipped_reasons ?? [],
      });
      // 写完就收起预览：它记录的是「刚才那次」，留在页面上容易被当成「现在还能再写一遍」。
      setPreview(null);
      setNotice('已导出 ' + (res.exported_item_ids ?? []).length + ' 条证据。');
    });
  }, [preview, run, selected]);

  const handleCancelPreview = useCallback(() => {
    setPreview(null);
    setNotice('已取消预览，没有写任何文件。');
  }, []);

  const handleDelete = useCallback(() => {
    void run('删除证据集', async () => {
      if (!selected) return;
      await deleteEvidenceSet(selected.set.set_id);
      await refresh(null);
      setNotice('已删除这套证据集（实践记录与复盘都没有动）。');
    });
  }, [refresh, run, selected]);

  const liveCount = selected ? selected.items.filter((i) => i.state === 'live').length : 0;
  const selectedCount = selected
    ? selected.set.items.filter((it) => it.selected).length
    : 0;
  const exportableCount = selected
    ? selected.items.filter((i) => i.state === 'live' && selected.set.items.find((it) => it.item_id === i.item_id)?.selected)
      .length
    : 0;

  return (
    <div
      id="gp-capability-evidence"
      data-testid="gp-cev-page"
      style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-section)' }}
    >
      {(notice || errorMsg) && !gateBlocked && (
        <section style={cardStyle}>
          {notice && (
            <p data-testid="gp-cev-notice" style={{ ...mutedStyle, color: 'var(--color-ink)' }}>{notice}</p>
          )}
          {errorMsg && (
            <p data-testid="gp-cev-error" style={{ ...mutedStyle, color: 'var(--color-accent)' }}>{errorMsg}</p>
          )}
        </section>
      )}

      {/* 档案还没存到本机：先说清条件与下一步，再判空（空态会让人以为「本来就没有」） */}
      {gateBlocked && <StorageGateNotice what="能力证据" testId="gp-cev-needs-archive" />}

      {/* 1. 新建：选一个进行中的长期目标 */}
      <section style={cardStyle}>
        <h3 style={sectionTitleStyle}>你希望整理哪方面的成长？</h3>
        <p style={mutedStyle}>选一个目标，把相关实践整理成一份证据。</p>
        {goals.length === 0 ? (
          <div style={rowStyle}>
            <p data-testid="gp-cev-no-goal" style={bodyStyle}>
              先设置一个进行中的目标。
            </p>
            {onNavigate && (
              <button type="button" className="gp-btn-ghost" onClick={() => onNavigate('growth')}>
                去「成长」
              </button>
            )}
          </div>
        ) : (
          <div style={rowStyle}>
            <select
              className="gp-select"
              data-testid="gp-cev-goal-select"
              value={goalId}
              onChange={(e) => setGoalId(e.target.value)}
              style={{ flex: '1 1 320px', minWidth: 240 }}
            >
              <option value="">选择进行中的目标…</option>
              {goals.map((g) => (
                <option key={g.id} value={g.id}>{g.title}</option>
              ))}
            </select>
            <button
              type="button"
              className="gp-btn-ghost"
              data-testid="gp-cev-create"
              disabled={busy}
              onClick={handleCreate}
            >
              为这个目标整理证据
            </button>
          </div>
        )}
      </section>

      {/* 2. 证据集列表 + 详情：没有目标也没有证据集时不展示后面的空表单 */}
      {(goalId || sets.length > 0) && (
      <section style={{ ...cardStyle, gap: 'var(--spacing-lg)' }}>
        <h3 style={sectionTitleStyle}>整理证据</h3>
        {sets.length === 0 ? (
          <p data-testid="gp-cev-empty" style={mutedStyle}>
            还没有任何证据集。上面选一个目标就能开始。
          </p>
        ) : (
          <div style={{ display: 'flex', gap: 'var(--spacing-lg)', alignItems: 'flex-start', flexWrap: 'wrap' }}>
            {/* 列表 */}
            <div style={{ flex: '0 1 280px', minWidth: 240, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={mutedStyle}>共 {sets.length} 套</div>
              <ul data-testid="gp-cev-list" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {sets.map((s) => {
                  const live = s.items.filter((i) => i.state === 'live').length;
                  const active = s.set.set_id === selectedSetId;
                  return (
                    <li key={s.set.set_id}>
                      <button
                        type="button"
                        data-testid="gp-cev-set-item"
                        data-set-id={s.set.set_id}
                        data-active={active ? 'true' : 'false'}
                        onClick={() => setSelectedSetId(s.set.set_id)}
                        style={{
                          width: '100%',
                          textAlign: 'left',
                          cursor: 'pointer',
                          padding: '8px 10px',
                          borderRadius: 'var(--radius-card)',
                          border: '1px solid ' + (active ? 'var(--color-accent)' : 'var(--hairline-color)'),
                          background: active ? 'var(--surface-card)' : 'transparent',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 3,
                        }}
                      >
                        <span style={{ fontSize: 'var(--font-size-aux)' }}>{s.set.title || '（未命名证据集）'}</span>
                        <span style={mutedStyle}>
                          {s.set.items.length} 条 · 有效 {live} · 选中 {s.set.items.filter((it) => it.selected).length}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>

            {/* 详情 */}
            <div style={{ flex: '1 1 420px', minWidth: 320, display: 'flex', flexDirection: 'column', gap: 'var(--spacing-md)' }}>
              {!selected ? (
                <p style={mutedStyle}>左边选一套证据集。</p>
              ) : (
                <>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <label style={mutedStyle} htmlFor="gp-cev-title">标题</label>
                    <input
                      id="gp-cev-title"
                      className="gp-input"
                      data-testid="gp-cev-title"
                      value={draftTitle}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      maxLength={200}
                    />
                    <label style={mutedStyle} htmlFor="gp-cev-summary">这份证据说明了什么（可选）</label>
                    <textarea
                      id="gp-cev-summary"
                      className="gp-textarea"
                      data-testid="gp-cev-summary"
                      value={draftSummary}
                      onChange={(e) => setDraftSummary(e.target.value)}
                      rows={2}
                      maxLength={2000}
                    />
                    <div style={rowStyle}>
                      <button
                        type="button"
                        className="gp-btn-ghost"
                        data-testid="gp-cev-save"
                        disabled={busy}
                        onClick={handleSaveSet}
                      >
                        保存标题与摘要
                      </button>
                      <button
                        type="button"
                        className="gp-btn-ghost"
                        data-testid="gp-cev-delete"
                        disabled={busy}
                        onClick={handleDelete}
                      >
                        删除这套证据集
                      </button>
                      <span style={chipStyle}>修订 {selected.set.revision}</span>
                      <span style={chipStyle}>有效 {liveCount} / {selected.items.length}</span>
                      <span style={chipStyle}>选中 {selectedCount}</span>
                    </div>
                  </div>

                  {/* 添加条目 */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid var(--hairline-color)', paddingTop: 12 }}>
                    <div style={mutedStyle}>添加一条证据（来源必须是一次真实实践）</div>
                    {practices.length === 0 ? (
                      <p data-testid="gp-cev-no-practice" style={mutedStyle}>
                        还没有任何实践记录。先去「知识」页对一条已确认知识记录一次实践，再回来整理。
                      </p>
                    ) : (
                      <div style={rowStyle}>
                        <select
                          className="gp-select"
                          data-testid="gp-cev-practice-select"
                          value={practiceId}
                          onChange={(e) => setPracticeId(e.target.value)}
                          style={{ flex: '1 1 320px', minWidth: 240 }}
                        >
                          <option value="">选择一条实践记录…</option>
                          {practices.map((p) => {
                            const pid = String(p.id ?? '');
                            const status = practiceStatusLabel(
                              typeof p.practice_status === 'string' ? p.practice_status : null,
                            );
                            const result = String(p.practice_result ?? '').slice(0, 20);
                            return (
                              <option key={pid} value={pid}>
                                {status} · {result || '（无实践结果）'}
                              </option>
                            );
                          })}
                        </select>
                        <button
                          type="button"
                          className="gp-btn-ghost"
                          data-testid="gp-cev-add-item"
                          disabled={busy}
                          onClick={handleAddItem}
                        >
                          加入这套证据集
                        </button>
                      </div>
                    )}
                  </div>

                  {/* 条目列表 */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={mutedStyle}>
                      条目（失效的留在原位，只说明原因；导出与召回都不会带上它们）
                    </div>
                    {selected.items.length === 0 ? (
                      <p data-testid="gp-cev-items-empty" style={mutedStyle}>还没有条目。</p>
                    ) : (
                      <ul data-testid="gp-cev-items" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
                        {selected.items.map((it) => {
                          const live = it.state === 'live';
                          return (
                            <li
                              key={it.item_id}
                              data-testid="gp-cev-item"
                              data-item-id={it.item_id}
                              data-state={it.state}
                              style={{
                                border: '1px solid var(--hairline-color)',
                                borderRadius: 'var(--radius-card)',
                                padding: 10,
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 8,
                                opacity: live ? 1 : 0.85,
                              }}
                            >
                              <div style={rowStyle}>
                                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--font-size-micro)' }}>
                                  <input
                                    type="checkbox"
                                    data-testid="gp-cev-item-select"
                                    checked={pendingSelect[it.item_id] ?? !!selected.set.items.find((x) => x.item_id === it.item_id)?.selected}
                                    disabled={!live}
                                    onChange={(e) => handleToggle(it.item_id, e.target.checked)}
                                  />
                                  选中（进导出与召回）
                                </label>
                                <span
                                  data-testid="gp-cev-item-state"
                                  style={{
                                    ...chipStyle,
                                    color: live ? 'var(--color-ink)' : 'var(--color-accent)',
                                  }}
                                >
                                  {live ? '有效' : '不可用'}
                                </span>
                                {!live && (
                                  <span data-testid="gp-cev-item-invalid" style={mutedStyle}>
                                    {invalidReasonLabel(it.invalid_reason)}
                                  </span>
                                )}
                              </div>

                              {live ? (
                                <>
                                  <div style={bodyStyle}>
                                    <strong>{it.unit_title}</strong>
                                  </div>
                                  <div style={mutedStyle}>
                                    实践：{it.practice_result || '（没有写下实践结果）'}
                                    {' · '}
                                    状态：{practiceStatusLabel(it.practice_status)}
                                  </div>
                                  <div style={mutedStyle}>
                                    完成证据：{it.action_title || '（行动标题不可读）'}
                                    {it.action_completed_at ? ' · ' + it.action_completed_at.slice(0, 10) : ''}
                                  </div>
                                  {it.reflection_excerpt && (
                                    <div style={mutedStyle}>复盘摘录：{it.reflection_excerpt}</div>
                                  )}
                                </>
                              ) : (
                                <div data-testid="gp-cev-item-invalid-body" style={mutedStyle}>
                                  这条证据的来源有一环已经不可用，因此不展示任何正文。
                                </div>
                              )}

                              <label style={mutedStyle} htmlFor={'gp-cev-gap-' + it.item_id}>能力缺口（这次练到了什么）</label>
                              <input
                                id={'gp-cev-gap-' + it.item_id}
                                className="gp-input"
                                data-testid="gp-cev-item-gap"
                                value={gapDrafts[it.item_id] ?? ''}
                                onChange={(e) => setGapDrafts((m) => ({ ...m, [it.item_id]: e.target.value }))}
                                maxLength={1000}
                              />
                              <label style={mutedStyle} htmlFor={'gp-cev-ctx-' + it.item_id}>适用情境（什么条件下这条成立）</label>
                              <textarea
                                id={'gp-cev-ctx-' + it.item_id}
                                className="gp-textarea"
                                data-testid="gp-cev-item-context"
                                value={contextDrafts[it.item_id] ?? ''}
                                onChange={(e) => setContextDrafts((m) => ({ ...m, [it.item_id]: e.target.value }))}
                                rows={2}
                                maxLength={2000}
                              />
                              <div style={rowStyle}>
                                <button
                                  type="button"
                                  className="gp-btn-ghost"
                                  data-testid="gp-cev-item-save"
                                  disabled={busy}
                                  onClick={() => handleSaveItem(it.item_id)}
                                >
                                  保存这条
                                </button>
                                <button
                                  type="button"
                                  className="gp-btn-ghost"
                                  data-testid="gp-cev-item-remove"
                                  disabled={busy}
                                  onClick={() => handleRemoveItem(it.item_id)}
                                >
                                  从证据集移除
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>

                  {/* 导出：先预览内容，确认后才弹保存框 */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid var(--hairline-color)', paddingTop: 12 }}>
                    <div style={mutedStyle}>
                      导出为本地 Markdown：只写选中且仍然有效的条目（当前 {exportableCount} 条可导出）。
                      点「预览导出」先看将写入的全部内容，确认后再选保存位置。
                    </div>
                    <div style={rowStyle}>
                      <button
                        type="button"
                        className="gp-btn-primary"
                        data-testid="gp-cev-export"
                        disabled={busy}
                        onClick={handlePreviewExport}
                      >
                        预览导出
                      </button>
                      {preview && (
                        <button
                          type="button"
                          className="gp-btn-primary"
                          data-testid="gp-cev-export-confirm"
                          disabled={busy}
                          onClick={handleConfirmExport}
                        >
                          确认并选择保存位置
                        </button>
                      )}
                      {preview && (
                        <button
                          type="button"
                          className="gp-btn-ghost"
                          data-testid="gp-cev-export-cancel"
                          disabled={busy}
                          onClick={handleCancelPreview}
                        >
                          取消预览
                        </button>
                      )}
                      {exportResult && (
                        <span data-testid="gp-cev-export-result" style={mutedStyle}>
                          已写 {exportResult.exported} 条
                          {exportResult.skipped.length > 0
                            ? '，跳过 ' + exportResult.skipped.length + ' 条：'
                              + exportResult.skipped
                                .map((s) => skipReasonLabel(s.reason))
                                .filter((v, i, arr) => arr.indexOf(v) === i)
                                .join('、')
                            : ''}
                          {exportResult.file_path ? '（' + exportResult.file_path + '）' : ''}
                        </span>
                      )}
                    </div>
                    {preview && (
                      <div
                        data-testid="gp-cev-export-preview"
                        style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                      >
                        <div data-testid="gp-cev-export-preview-summary" style={mutedStyle}>
                          将写入 {preview.exported} 条
                          {preview.skipped.length > 0
                            ? '，跳过 ' + preview.skipped.length + ' 条：'
                              + preview.skipped
                                .map((s) => skipReasonLabel(s.reason))
                                .filter((v, i, arr) => arr.indexOf(v) === i)
                                .join('、')
                            : '，没有跳过任何条目'}
                          。
                        </div>
                        <pre
                          data-testid="gp-cev-export-preview-text"
                          style={{
                            margin: 0, maxHeight: 320, overflow: 'auto',
                            padding: 'var(--spacing-sm)',
                            border: '1px solid var(--color-divider)',
                            borderRadius: 'var(--radius-input)',
                            background: 'var(--surface-sunken, transparent)',
                            fontSize: 'var(--font-size-micro)', lineHeight: 1.7,
                            whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                            color: 'var(--color-ink)',
                          }}
                        >
                          {preview.text}
                        </pre>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </section>
      )}

      <details style={{ ...mutedStyle }}>
        <summary>哪些记录可以导出？</summary>
        <p style={mutedStyle}>勾选要导出的实践。知识、行动或复盘失效后，对应条目会注明原因并跳过导出。</p>
      </details>
    </div>
  );
}
