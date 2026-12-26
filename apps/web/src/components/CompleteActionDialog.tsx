/**
 * CompleteActionDialog — M2B·B3 三级完成路径。
 * L0 直接完成（一键，不要证据/解释/复盘）；L1 留一句；L2 完整复盘（六问全可空 + 差距十分类 + 六出口含"不处理/关闭"）。
 * 不预选任何出口、不标注哪个"更成长"；修正认识只产候选，经成长页确认才进内核。
 * 只有点最终"完成"才落库，Esc / 再想想 / 点遮罩 = 中途退出，无任何脏写入。
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Kernel, AnyObject } from '@growth-partner/kernel';
import { GAP_REASONS, NEXT_RESOLUTIONS, getGapResponse } from '@growth-partner/kernel';
import { IconCheck } from './icons';
import { objectTitle } from '../lib/format';
import { matchKey, KEYS } from '../lib/keyboard';
import { useKernel } from '../lib/kernel-context';
import {
  finishAction, finishActionFile, CompletionPartNotMigratedError,
  REVIEW_QUESTIONS, RESOLUTION_CLOSE, buildReflectionContent, type CompletionLevel,
} from '../services/completion-flow';
import {
  completeAction as completeActionCmd,
  completeActionWithReflection as completeWithReflectionCmd,
  DataCommandError, type NextResolution,
} from '../lib/data-command';
import { suggestGapCandidates, type GapEnvelope } from '../services/gap-assist';
import { isHypothetical, toHypothetical } from '../services/candidate-envelope';
import { formatContextReceipt } from '../services/context-budget';

interface Props {
  kernel: Kernel;
  action: AnyObject | null;
  onClose: () => void;
  /** 落库成功后刷新视图（外部 commit） */
  onCommitted?: (level: CompletionLevel, madeCandidate: boolean) => void;
}

const inputBase: React.CSSProperties = {
  width: '100%', border: 'var(--stroke-main) solid var(--color-ink)',
  borderRadius: 'var(--radius-input)', padding: 'var(--spacing-sm)',
  fontSize: 'var(--font-size-body)', fontFamily: 'var(--font-family-body)',
  backgroundColor: 'var(--color-paper)', color: 'var(--color-ink)', boxSizing: 'border-box',
};

const LEVELS: { id: CompletionLevel; label: string }[] = [
  { id: 0, label: '直接完成' },
  { id: 1, label: '留一句' },
  { id: 2, label: '完整复盘' },
];

export function CompleteActionDialog({ kernel, action, onClose, onCommitted }: Props) {
  const { gateway, modelLevel, experimentalFileStorage, applyRemoteCommit } = useKernel();
  const [saving, setSaving] = useState(false);
  const [commitError, setCommitError] = useState('');
  const [level, setLevel] = useState<CompletionLevel>(0);
  const [happened, setHappened] = useState('');
  const [feeling, setFeeling] = useState('');
  const [review, setReview] = useState<Record<string, string>>({});
  const [showQuestions, setShowQuestions] = useState(false);
  const [gapReason, setGapReason] = useState('');
  const [resolution, setResolution] = useState('');
  const [newUnderstanding, setNewUnderstanding] = useState('');
  // C3：差距 AI 后补充（用户不主动点就不出现、不预选）
  const [aiGaps, setAiGaps] = useState<GapEnvelope[]>([]);
  const [gapLoading, setGapLoading] = useState(false);
  const [gapNote, setGapNote] = useState(''); // 降级/提示信息
  const [showGapReceipt, setShowGapReceipt] = useState(false);
  const [customGap, setCustomGap] = useState(''); // "自己填写"出口
  const [showCustomGap, setShowCustomGap] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const aiAvailable = modelLevel >= 1;

  // 每次打开（换行动）重置为 L0 干净态
  useEffect(() => {
    if (action) {
      setLevel(0); setHappened(''); setFeeling(''); setReview({}); setShowQuestions(false);
      setGapReason(''); setResolution(''); setNewUnderstanding('');
      setAiGaps([]); setGapLoading(false); setGapNote(''); setShowGapReceipt(false);
      setCustomGap(''); setShowCustomGap(false);
    }
  }, [action?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!action) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => panelRef.current?.querySelector<HTMLElement>('button, textarea, input')?.focus());
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !panelRef.current) return;
      const focusable = Array.from(panelRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), textarea, input, select, [tabindex="0"]'));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKeyDown);
      previousFocus?.focus();
    };
  }, [action?.id]);

  if (!action) return null;

  async function askAiGaps() {
    if (!action || gapLoading) return;
    setGapLoading(true);
    setGapNote('');
    // 最小包：只把"实际发生 + 本次六问"作为本次复盘文本
    const reviewText = [happened.trim(), buildReflectionContent(review)].filter(Boolean).join('\n');
    const r = await suggestGapCandidates({
      gateway,
      action: action!,
      reviewText,
      route: modelLevel === 1 ? 'local' : 'cloud',
    });
    setAiGaps(r.envelopes);
    setGapNote(r.degraded ? (r.degradedReason ?? '这次没有可用候选，可直接自己选') : '');
    setGapLoading(false);
  }

  async function confirm() {
    if (!action || saving) return;
    const req = {
      actionId: action!.id,
      level,
      happened: level === 0 ? undefined : happened,
      feeling: level === 1 ? feeling : undefined,
      review: level === 2 ? review : undefined,
      gapReason: level === 2 ? gapReason : undefined,
      gapCustom: level === 2 && showCustomGap ? customGap : undefined,
      resolution: level === 2 ? resolution : undefined,
      newUnderstanding: level === 2 ? newUnderstanding : undefined,
    };
    setCommitError('');
    // 文件实验空间：行动 done 走 CompleteAction 领域命令（回执后才合并读模型）；
    // L2 复盘正文/认识候选尚未迁移，若夹带则整体不写并提示，避免半提交。
    if (experimentalFileStorage) {
      setSaving(true);
      try {
        const idem = `complete-${action!.id}-${crypto.randomUUID()}`;
        const out = await finishActionFile(
          {
            async completeAction(cmd) {
              // 先剥离 next_resolution，避免 ...cmd 带入 string 宽类型；direct 严格模式也不认识该键
              const { next_resolution: nr, ...rest } = cmd;
              const r = await completeActionCmd(
                {
                  ...rest,
                  ...(nr !== undefined ? { next_resolution: nr as NextResolution | null } : {}),
                },
                { idempotencyKey: idem },
              );
              // 回执驱动：主进程落盘成功后才把对象/事件并入只读读模型。
              // brief 一次命令回带**两个**对象（行动 updated + completion-note Reflection）与两条事件，
              // 只并入第一个会丢掉完成说明，使同会话回看退化成「直接完成，没有单独写下完成说明」。
              applyRemoteCommit({ receipt: r.receipt, objects: r.objects, events: r.events });
              return r;
            },
            async completeActionWithReflection(cmd) {
              const r = await completeWithReflectionCmd(
                {
                  action_id: cmd.action_id,
                  content: cmd.content,
                  reflection_source: cmd.reflection_source,
                  review_answers: cmd.review_answers ?? null,
                  gap_reason: (cmd.gap_reason as NextResolution | null) ?? null,
                  next_resolution: (cmd.next_resolution as NextResolution | null) ?? null,
                },
                { idempotencyKey: idem + ':reflection' },
              );
              // 一事务回带 Action + Reflection，全部并入读模型
              applyRemoteCommit({ receipt: r.receipt, objects: r.objects, events: r.events });
              return r;
            },
          },
          req,
        );
        onCommitted?.(level, out.insightCandidateId !== null);
        onClose();
      } catch (e) {
        if (e instanceof CompletionPartNotMigratedError) {
          setCommitError('文件实验空间暂不支持"修正认识"AI 候选（8B 后续迁移）；可先完成复盘正文，或切回默认存储。');
        } else if (e instanceof DataCommandError) {
          setCommitError(e.code === 'ERR_INVALID_STATE' ? '这条行动当前状态不能完成（可能已完成）。' : `保存失败：${e.message}`);
        } else {
          setCommitError('保存失败，请重试。');
        }
        setSaving(false);
      }
      return;
    }
    // legacy 默认权威路径：同步内核（行为与历史一致）
    const out = finishAction(kernel, req);
    onCommitted?.(level, out.insightCandidateId !== null);
    onClose();
  }

  const primaryLabel = level === 0 ? '直接完成' : level === 1 ? '完成' : '完成复盘';

  return createPortal(
    <div
      className="gp-scrim"
      style={{
        position: 'fixed', inset: 0, zIndex: 'var(--z-gate)',
        backgroundColor: 'color-mix(in srgb, var(--color-ink) 25%, transparent)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 'var(--spacing-lg)',
      }}
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="完成行动"
        onClick={(e) => e.stopPropagation()}
        className="gp-panel-frosted gp-panel-enter"
        style={{ width: 'min(480px, 100%)', maxHeight: 'calc(100vh - 2 * var(--spacing-lg))', overflowY: 'auto', overscrollBehavior: 'contain', padding: 'var(--spacing-lg)' }}
        onKeyDown={(e) => { if (matchKey(e, KEYS.now.completeAction)) { e.preventDefault(); confirm(); } }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', marginBottom: 'var(--spacing-md)' }}>
          <span style={{
            width: '32px', height: '32px', borderRadius: '50%', backgroundColor: 'var(--color-ink)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--color-paper)',
          }}>
            <IconCheck size={16} />
          </span>
          <h3 style={{ margin: 0, fontSize: 'var(--font-size-card-title)', fontFamily: 'var(--font-family-display)' }}>
            完成行动
          </h3>
        </div>

        <p style={{
          margin: '0 0 var(--spacing-md)', fontSize: 'var(--font-size-body)', color: 'var(--color-ink)',
          padding: 'var(--spacing-sm) var(--spacing-md)',
          backgroundColor: 'color-mix(in srgb, var(--color-kraft) 30%, transparent)',
          borderRadius: 'var(--radius-input)', borderLeft: '3px solid var(--color-accent)',
        }}>
          {objectTitle(action as Record<string, unknown>)}
        </p>

        {/* 三级切换：随时可升可降 */}
        <div role="tablist" aria-label="完成方式" style={{ display: 'flex', gap: '4px', marginBottom: 'var(--spacing-md)' }}>
          {LEVELS.map((lv) => {
            const active = level === lv.id;
            return (
              <button
                key={lv.id} role="tab" aria-selected={active}
                onClick={() => setLevel(lv.id)}
                className={active ? 'gp-btn-primary' : 'gp-btn-secondary'}
                style={{ flex: 1, minHeight: '34px', fontSize: 'var(--font-size-aux)', padding: '0 8px' }}
              >
                {lv.label}
              </button>
            );
          })}
        </div>

        {/* ── L0 直接完成 ── */}
        {level === 0 && (
          <p style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', lineHeight: 1.6 }}>
            不需要证据、解释或复盘——做完了就直接标记完成。想补一句或复盘，随时切到上面两档。
          </p>
        )}

        {/* ── L1 留一句 ── */}
        {level === 1 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
            <label style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
              实际发生了什么？（一句就好）
            </label>
            <textarea rows={2} autoFocus value={happened} onChange={(e) => setHappened(e.target.value)} placeholder="比如：今天把选择题部分刷完了" style={inputBase} />
            <label style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
              一句感受 / 变化（可选）
            </label>
            <input value={feeling} onChange={(e) => setFeeling(e.target.value)} placeholder="可选" style={{ ...inputBase, fontSize: 'var(--font-size-aux)' }} />
          </div>
        )}

        {/* ── L2 完整复盘 ── */}
        {level === 2 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
            <label style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
              实际发生了什么？（可空）
            </label>
            <textarea rows={2} value={happened} onChange={(e) => setHappened(e.target.value)} style={inputBase} />

            {/* 六问：按需展开、全部可空 */}
            {!showQuestions ? (
              <button onClick={() => setShowQuestions(true)} className="gp-btn-secondary"
                style={{ minHeight: '30px', fontSize: 'var(--font-size-caption)', alignSelf: 'flex-start', padding: '0 12px' }}>
                展开复盘六问（都可不填）
              </button>
            ) : (
              <div style={{ border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-input)', padding: 'var(--spacing-sm)', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {REVIEW_QUESTIONS.map((q) => (
                  <div key={q.id}>
                    <label style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', display: 'block' }}>
                      {q.label}
                    </label>
                    {q.hint && (
                      <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-disabled)' }}>{q.hint}</span>
                    )}
                    <input
                      value={review[q.id] ?? ''}
                      onChange={(e) => setReview((r) => ({ ...r, [q.id]: e.target.value }))}
                      style={{ ...inputBase, fontSize: 'var(--font-size-aux)', marginTop: '2px' }}
                    />
                  </div>
                ))}
              </div>
            )}

            {/* 差距十分类（C3：用户先判断，AI 只在主动请求后补、不预选） */}
            <label style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
              和原来想的不一样，差距发生在哪？（先由你判断，可跳过）
            </label>
            <select value={gapReason} onChange={(e) => setGapReason(e.target.value)} style={{ ...inputBase, fontSize: 'var(--font-size-aux)' }}>
              <option value="">这次不解释</option>
              {GAP_REASONS.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
            </select>
            {gapReason && getGapResponse(gapReason) && (
              <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.5 }}>
                {getGapResponse(gapReason)}
              </span>
            )}

            {/* AI 后补充：默认不出现，用户点了才请求 */}
            {aiAvailable && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <button
                  type="button" onClick={askAiGaps} disabled={gapLoading}
                  className="gp-btn-ghost"
                  style={{ minHeight: '28px', fontSize: 'var(--font-size-caption)', padding: '0 10px' }}
                >
                  {gapLoading ? '正在想…' : aiGaps.length ? '重新让 AI 帮我看看' : '不确定？让 AI 帮我看看（最多 3 个）'}
                </button>
                {aiGaps.length > 0 && (
                  <button
                    type="button" onClick={() => setShowGapReceipt((v) => !v)}
                    className="gp-btn-ghost"
                    style={{ minHeight: '28px', fontSize: 'var(--font-size-caption)', padding: '0 10px' }}
                  >
                    本次使用了哪些信息
                  </button>
                )}
              </div>
            )}

            {showGapReceipt && aiGaps[0] && (
              <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-input)', padding: '6px 8px', lineHeight: 1.6, whiteSpace: 'pre-line' }}>
                {formatContextReceipt(aiGaps[0].context_used).join('\n')}
              </div>
            )}

            {/* AI 候选：不预选，点击只是替你选中，仍可改/弃 */}
            {aiGaps.map((env) => {
              const active = gapReason === env.payload.gapId;
              const hypo = isHypothetical(env.payload.hypothesis) ? env.payload.hypothesis : toHypothetical(env.payload.hypothesis);
              return (
                <button
                  key={env.id} type="button"
                  onClick={() => { setGapReason(env.payload.gapId); setShowCustomGap(false); }}
                  aria-pressed={active}
                  style={{
                    textAlign: 'left', width: '100%', cursor: 'pointer',
                    border: active ? 'var(--stroke-main) solid var(--color-accent)' : '1px dashed var(--color-divider)',
                    borderRadius: 'var(--radius-input)', padding: '6px 10px',
                    background: active ? 'var(--color-accent-soft)' : 'transparent',
                    display: 'flex', flexDirection: 'column', gap: '2px',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 'var(--font-size-aux)', color: 'var(--color-ink)' }}>
                    <span style={{
                      fontSize: 'var(--font-size-micro)', border: '1px solid var(--color-divider)',
                      borderRadius: 'var(--radius-tag)', padding: '0 5px', color: 'var(--color-text-muted)',
                    }}>{env.ai_label /* AI 联想 */}</span>
                    {env.payload.label}
                  </span>
                  <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.5 }}>{hypo}</span>
                </button>
              );
            })}
            {gapNote && (
              <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>{gapNote}</span>
            )}

            {/* 差距兜底三项（不叫"出口"，避免与探索三出口混名）：以上都不是 / 自己填写 / 这次不解释 */}
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              <button type="button" className="gp-btn-ghost"
                onClick={() => { setAiGaps([]); setGapReason(''); setShowCustomGap(false); setGapNote(''); }}
                style={{ minHeight: '26px', fontSize: 'var(--font-size-caption)', padding: '0 10px' }}>
                以上都不是
              </button>
              <button type="button" aria-pressed={showCustomGap}
                onClick={() => { setShowCustomGap((v) => !v); setGapReason(''); }}
                className={showCustomGap ? 'gp-btn-secondary' : 'gp-btn-ghost'}
                style={{ minHeight: '26px', fontSize: 'var(--font-size-caption)', padding: '0 10px' }}>
                自己填写
              </button>
              <button type="button"
                onClick={() => { setGapReason(''); setShowCustomGap(false); setAiGaps([]); }}
                className="gp-btn-ghost"
                style={{ minHeight: '26px', fontSize: 'var(--font-size-caption)', padding: '0 10px' }}>
                这次不解释
              </button>
            </div>
            {showCustomGap && (
              <input
                value={customGap} onChange={(e) => setCustomGap(e.target.value)}
                placeholder="用你自己的话说差距在哪（会原样保留到本次复盘）"
                style={{ ...inputBase, fontSize: 'var(--font-size-aux)' }}
              />
            )}

            {/* 六出口 + 不处理/关闭：无默认预选、不标"更成长" */}
            <label style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', marginTop: '2px' }}>
              接下来想怎样？（都可以不选；暂缓和放下同样正当）
            </label>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
              {NEXT_RESOLUTIONS.map((r) => {
                const active = resolution === r.id;
                return (
                  <button
                    key={r.id} aria-pressed={active}
                    onClick={() => setResolution(active ? '' : r.id)}
                    className={active ? 'gp-btn-primary' : 'gp-btn-secondary'}
                    style={{ minHeight: '30px', fontSize: 'var(--font-size-caption)', padding: '0 10px' }}
                  >
                    {r.label}
                  </button>
                );
              })}
              <button
                aria-pressed={resolution === RESOLUTION_CLOSE}
                onClick={() => setResolution(RESOLUTION_CLOSE)}
                className={resolution === RESOLUTION_CLOSE ? 'gp-btn-primary' : 'gp-btn-secondary'}
                style={{ minHeight: '30px', fontSize: 'var(--font-size-caption)', padding: '0 10px' }}
              >
                不处理 / 关闭
              </button>
            </div>

            {/* 修正认识：只产候选 */}
            {resolution === 'revise-understanding' && (
              <div style={{ border: '1px dashed var(--color-accent)', borderRadius: 'var(--radius-input)', padding: 'var(--spacing-sm)', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-accent-strong, var(--color-text-muted))' }}>
                  新的认识（作为候选，需你之后在「成长」页确认才会生效，不会自动改写你）
                </label>
                <textarea rows={2} value={newUnderstanding} onChange={(e) => setNewUnderstanding(e.target.value)}
                  placeholder="比如：我不是做不到，而是需要更小的一步" style={inputBase} />
              </div>
            )}
          </div>
        )}

        <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-disabled)', marginTop: 'var(--spacing-sm)' }}>
          不需要用证据或截图证明你做过。{KEYS.now.completeAction.label} {primaryLabel} · Esc 取消
        </div>

        {commitError && (
          <div role="alert" style={{ marginTop: 'var(--spacing-sm)', fontSize: 'var(--font-size-caption)', color: 'var(--color-accent-strong, #b4452f)' }}>
            {commitError}
          </div>
        )}

        <div style={{ display: 'flex', gap: 'var(--spacing-sm)', justifyContent: 'space-between', alignItems: 'center', marginTop: 'var(--spacing-md)' }}>
          {level === 2 ? (
            <button onClick={() => setLevel(0)} className="gp-btn-ghost" style={{ minHeight: '32px', fontSize: 'var(--font-size-caption)', padding: '0 8px' }}>
              这次先不复盘，直接完成
            </button>
          ) : <span />}
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
            <button onClick={onClose} className="gp-btn-secondary" style={{ minHeight: '36px', padding: '0 var(--spacing-lg)', fontSize: 'var(--font-size-aux)' }} disabled={saving}>
              再想想
            </button>
            <button onClick={confirm} className="gp-btn-primary" style={{ minHeight: '36px', padding: '0 var(--spacing-lg)', fontSize: 'var(--font-size-aux)' }} disabled={saving}>
              <IconCheck size={14} /> {saving ? '保存中…' : primaryLabel}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
