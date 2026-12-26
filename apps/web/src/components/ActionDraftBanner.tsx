/**
 * ActionDraftBanner — 实验文件空间下"尚未保存的行动草稿"横幅（M3·D1 UI 纵切）。
 *
 * 草稿在主进程草稿区（growth-drafts.json），横幅只渲染 context 状态。
 * 身份模型：draft_id 标识可编辑草稿，submission_idempotency_key 是第一次提交冻结的提交键；
 * 红线：重试沿用同一 draft_id 与 submission key（主进程幂等回第一次回执，绝不重复创建）；
 * 放弃草稿是用户的一等选择、不需要理由；未收到回执前不显示为正式行动。
 *
 * P7 复验收口（R4）：来源依赖随**草稿身份**（source_action_ref）保留——采纳时固化一次，
 * 用户改写标题不会把它弄丢；主进程 CreateAction 在 enqueue 内按幂等键反查该字段复核，
 * 失效即零写入拒绝（不信任 renderer）。只有用户显式「独立保存」才置 null 解除依赖。
 * 失效时阻断提交、保留用户手写标题，并提供「独立保存（去掉失效出处）」入口。
 *
 * P7 复验收口（R1）：草稿标题可直接编辑；编辑后的标题经「重试保存」由保存流
 * 先幂等落草稿再创建行动（确认前行动数不变）。
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useKernel } from '../lib/kernel-context';
import { runCreateActionFlow } from '../lib/action-save-flow';
import { saveActionDraft, type ActionDraft } from '../lib/action-drafts';
import {
  isDraftSourceLive,
  withoutSourceRef,
} from '../lib/draft-source-guard';

/** 稳定意图指纹（同输入同输出；不含 generation/时间戳） */
function stableFp(input: { title: string; due_date?: string | null }): string {
  return JSON.stringify([input.title, input.due_date ?? null]);
}

interface ActionDraftBannerProps {
  open?: boolean;
  onOpen?: () => void;
  onClose?: () => void;
  /** 只编辑指定草稿；用于经验卡原位置的连续编辑，不影响全局草稿抽屉。 */
  draftId?: string;
  variant?: 'drawer' | 'inline';
  onConfirmed?: (actionId: string | null) => void;
  onDiscarded?: () => void;
}

export function ActionDraftBanner({
  open = false,
  onOpen,
  onClose,
  draftId,
  variant = 'drawer',
  onConfirmed,
  onDiscarded,
}: ActionDraftBannerProps = {}) {
  const { kernel, experimentalFileStorage, actionDrafts, rehydrateSession, applyRemoteCommit } = useKernel();
  const [blocked, setBlocked] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const [editTitles, setEditTitles] = useState<Record<string, string>>({});
  const panelRef = useRef<HTMLElement>(null);

  const editing = variant === 'inline' || open;

  useEffect(() => {
    if (!editing) return;
    const frame = requestAnimationFrame(() => {
      panelRef.current?.querySelector<HTMLInputElement>('[data-testid="gp-draft-title-input"]')?.focus();
    });
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose?.();
        return;
      }
      if (event.key !== 'Tab' || !panelRef.current) return;
      const items = Array.from(panelRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]'));
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => { cancelAnimationFrame(frame); window.removeEventListener('keydown', onKeyDown); };
  }, [editing]);

  const visibleDrafts = draftId ? actionDrafts.filter((draft) => draft.draftId === draftId) : actionDrafts;
  if (!experimentalFileStorage || visibleDrafts.length === 0) return null;

  /** 当前编辑态标题（未编辑时用草稿原值）。 */
  const titleOf = (d: ActionDraft) => (typeof editTitles[d.draftId] === 'string' ? editTitles[d.draftId] : d.title);

  /** 来源引用是否失效：来源依赖随**草稿身份**保留（source_action_ref），不受编辑标题影响。
   *  无依赖 = 普通自写草稿或已显式独立保存，永远放行。主进程 CreateAction 会做同样复核。*/
  function sourceFailure(d: ActionDraft): string | null {
    const ref = d.sourceActionRef;
    if (typeof ref !== 'string' || !ref) return null;
    let record: unknown = null;
    try {
      record = kernel.readContext(ref);
    } catch {
      record = null;
    }
    if (!isDraftSourceLive(record)) {
      return '原行动已不可用。你写的内容还在；可去掉出处后保存为独立草稿。';
    }
    return null;
  }

  async function retry(d: ActionDraft) {
    const title = titleOf(d);
    const failure = sourceFailure(d);
    if (failure) {
      setBlocked((prev) => ({ ...prev, [d.draftId]: failure }));
      return;
    }
    setBlocked((prev) => ({ ...prev, [d.draftId]: '' }));
    // runCreateActionFlow 第一步会以编辑后的 title 幂等落草稿，再创建行动；
    // 确认前行动数不变，编辑内容不会丢失。
    const result = await runCreateActionFlow(
      {
        command: (c) => {
          const api = (window as unknown as { electronAPI: { gpData: { command(x: unknown): Promise<{ ok: boolean; code?: string; message?: string; receipt?: unknown; object?: unknown; event?: unknown }> } } }).electronAPI.gpData;
          return api.command(c);
        },
        fingerprintOf: (inp) => stableFp(inp),
        saveDraft: (draft) => {
          const api = (window as unknown as { electronAPI: { gpData: { saveDraft(x: unknown): Promise<{ draft: { draft_id: string; submission_idempotency_key?: string | null; submission_fingerprint?: string | null } } | null> } } }).electronAPI.gpData;
          return api.saveDraft(draft);
        },
        deleteDraft: (k) => {
          const api = (window as unknown as { electronAPI: { gpData: { deleteDraft(x: string): Promise<unknown> } } }).electronAPI.gpData;
          return api.deleteDraft(k);
        },
        applyRemoteCommit,
        rehydrateSession, // 重水合同时刷新 drafts 状态
        onState: () => { /* 状态由重水合后的 drafts 驱动 */ },
      },
      { title, due_date: d.dueDate ?? null },
      // 沿用同一草稿与提交键；内容已变时保存流内部换新键并记 supersedes
      {
        draftId: d.draftId,
        submissionIdempotencyKey: d.submissionIdempotencyKey,
        submissionFingerprint: d.submissionFingerprint,
      },
    );
    if (result.kind === 'saved') onConfirmed?.(result.createdObjectId ?? null);
  }

  /** 用户明确选择：去掉失效引用，保留手写内容，独立保存为草稿（不建行动）。 */
  async function saveIndependently(d: ActionDraft) {
    if (saving[d.draftId]) return;
    setSaving((prev) => ({ ...prev, [d.draftId]: true }));
    try {
      const title = withoutSourceRef(titleOf(d));
      // 换语义：去掉失效出处后是**新意图**，必须换新提交键与新指纹，并记录 supersedes。
      // 不能传 undefined——upsertDraft 用 input.x ?? prev.x 会保留旧（已失效）提交键。
      await saveActionDraft({
        draftId: d.draftId,
        title,
        dueDate: d.dueDate ?? null,
        submissionIdempotencyKey: crypto.randomUUID(),
        submissionFingerprint: stableFp({ title, due_date: d.dueDate ?? null }),
        supersedesSubmissionKey: d.submissionIdempotencyKey ?? undefined,
        // 显式解除来源依赖：null 才会清掉草稿身份上的 source_action_ref（不传会沿用失效引用）
        sourceActionRef: null,
      });
      await rehydrateSession();
      setEditTitles((prev) => ({ ...prev, [d.draftId]: title }));
      setBlocked((prev) => ({ ...prev, [d.draftId]: '' }));
    } finally {
      setSaving((prev) => ({ ...prev, [d.draftId]: false }));
    }
  }

  const draftList = (
    <div className="gp-draft-list" style={{
      padding: 'var(--spacing-sm) var(--spacing-md)',
      border: '1px dashed var(--color-divider)',
      borderRadius: 'var(--radius-tag)',
      fontSize: 'var(--font-size-caption)',
      display: 'flex', flexDirection: 'column', gap: 4,
    }}>
      <span style={{ color: 'var(--color-text-muted)' }}>
        {visibleDrafts.length} 份行动草稿，尚未创建为行动。保存草稿不会自动创建行动。
      </span>
      {visibleDrafts.map((d) => (
        <div key={d.draftId} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input
              data-testid="gp-draft-title-input"
              aria-label="编辑草稿标题"
              value={titleOf(d)}
              onChange={(e) => setEditTitles((prev) => ({ ...prev, [d.draftId]: e.target.value }))}
              style={{ flex: 1, minWidth: 0, fontSize: 'var(--font-size-caption)', padding: '2px 6px' }}
            />
            <button
              className="gp-btn-secondary"
              data-testid="gp-draft-retry"
              onClick={() => retry(d)}
              style={{ minHeight: 24, padding: '0 8px', fontSize: 'var(--font-size-caption)' }}
            >
              创建行动
            </button>
            {blocked[d.draftId] ? (
              <button
                className="gp-btn-secondary"
                data-testid="gp-draft-save-independently"
                disabled={saving[d.draftId]}
                onClick={() => saveIndependently(d)}
                style={{ minHeight: 24, padding: '0 8px', fontSize: 'var(--font-size-caption)' }}
              >
                {saving[d.draftId] ? '保存中…' : '保存为独立草稿（去掉原出处）'}
              </button>
            ) : null}
            <button
              className="gp-btn-secondary"
              data-testid="gp-draft-discard"
              onClick={async () => {
                const api = (window as unknown as { electronAPI: { gpData: { deleteDraft(x: string): Promise<unknown> } } }).electronAPI.gpData;
                await api.deleteDraft(d.draftId);
                await rehydrateSession(); // 放弃：删除主进程草稿并刷新
                onDiscarded?.();
              }}
              style={{ minHeight: 24, padding: '0 8px', fontSize: 'var(--font-size-caption)' }}
            >
              放弃
            </button>
          </div>
          {blocked[d.draftId] ? (
            <div role="alert" data-testid="gp-draft-source-error" style={{ color: 'var(--color-danger, #b42318)', fontSize: 'var(--font-size-caption)' }}>
              {blocked[d.draftId]}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );

  if (!editing) {
    /* 冷重启后，来源已失效的草稿不能只报「N 条草稿」——它已经无法通过主进程的提交复核，
        必须让人当场知道要处理，而不是点进去才发现。这里只提示，不抢焦点、不挡导航。 */
    const deadCount = visibleDrafts.filter((draft) => sourceFailure(draft) !== null).length;
    return (
      <div className="gp-draft-peek" data-stale-source={deadCount > 0 ? 'true' : undefined}>
        <span>
          {deadCount > 0
            ? `${deadCount} 条草稿的出处已失效，需要你决定（保留手写内容独立保存，或放弃）`
            : `${visibleDrafts.length} 条行动草稿 · 确认后才会创建正式行动`}
        </span>
        <button type="button" className="gp-btn-secondary" data-testid="gp-draft-open" onClick={onOpen}>
          {deadCount > 0 ? '去处理' : '继续编辑'}
        </button>
      </div>
    );
  }

  if (variant === 'inline') {
    return (
      <section
        ref={panelRef}
        className="gp-draft-drawer gp-draft-inline"
        role="region"
        aria-labelledby="gp-draft-inline-title"
        data-testid="gp-draft-drawer"
        data-draft-id={draftId ?? ''}
      >
        <header className="gp-draft-drawer-head">
          <div>
            <span className="gp-section-label">已加入草稿 · 尚未成为正式行动</span>
            <h2 id="gp-draft-inline-title">把这条经验改成下一步</h2>
          </div>
          <button type="button" className="gp-btn-ghost" aria-label="收起草稿" data-testid="gp-draft-close" onClick={onClose}>×</button>
        </header>
        <p className="gp-draft-drawer-copy">就在这条经验下编辑。收起不会丢弃草稿，确认后才会创建行动。</p>
        {draftList}
      </section>
    );
  }

  return createPortal(
    <div className="gp-draft-layer">
      <button type="button" className="gp-draft-scrim" aria-label="关闭草稿编辑" onClick={onClose} />
      <section
        ref={panelRef}
        className="gp-draft-drawer gp-drawer-right"
        role="dialog"
        aria-modal="true"
        aria-labelledby="gp-draft-drawer-title"
        data-testid="gp-draft-drawer"
      >
        <header className="gp-draft-drawer-head">
          <div>
            <span className="gp-section-label">草稿 · 尚未成为正式行动</span>
            <h2 id="gp-draft-drawer-title">把这条经验改成下一步</h2>
          </div>
          <button type="button" className="gp-btn-ghost" aria-label="关闭草稿" data-testid="gp-draft-close" onClick={onClose}>×</button>
        </header>
        <p className="gp-draft-drawer-copy">内容保留在本机草稿区。关闭只结束编辑，不会丢弃草稿，也不会替你创建行动。</p>
        {draftList}
      </section>
    </div>,
    document.body,
  );
}
