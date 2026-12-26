/**
 * QuickRecord — 快速记录弹窗（双循环 v2）。
 *
 * 类型：正在做 / 笔记 / 行动 / 问题 / 反思（数字键 1-5）。
 * v2 变化：目标不再从快捕创建——目标/方向假设经由探索与阶段承诺产生
 * （见 docs/HUMAN-KERNEL-SPEC.md）；新增"正在做"+来源标记（外循环入口）。
 * 探索三出口承诺：只记录也可以——保存后不强制任何后续动作。
 */
import { useState, useEffect, useRef } from 'react';
import { useKernel } from '../lib/kernel-context';
import { runCreateActionFlow } from '../lib/action-save-flow';
import { KEYS, matchKey, isTypingTarget } from '../lib/keyboard';
import { ORIGIN_LABELS } from '../services/development';
import { looksVague, buildIfThenSkeleton, completeIfThen, IFTHEN_PLACEHOLDER } from '../services/ifthen';
import { ExecutionModeSelect } from './ExecutionMode';
import type { ExecutionMode } from '@growth-partner/kernel';

type RecordType = 'doing' | 'note' | 'action' | 'question' | 'reflection';

/** 稳定意图指纹（同输入同输出；不含 generation/时间戳）——renderer 内部一致性比对用 */
function stableFp(input: { title: string; due_date?: string | null }): string {
  return JSON.stringify([input.title, input.due_date ?? null]);
}
type Origin = 'necessary' | 'external-expectation' | 'self-chosen' | 'exploratory' | 'unknown';

const TYPE_OPTIONS: { value: RecordType; label: string; key: string }[] = [
  { value: 'doing', label: '正在做', key: '1' },
  { value: 'note', label: '笔记', key: '2' },
  { value: 'action', label: '行动', key: '3' },
  { value: 'question', label: '问题', key: '4' },
  { value: 'reflection', label: '反思', key: '5' },
];

const ORIGIN_OPTIONS: Origin[] = ['necessary', 'external-expectation', 'self-chosen', 'exploratory', 'unknown'];

const PLACEHOLDERS: Record<RecordType, string> = {
  doing: '正在做什么事？（只记录也可以，不需要想清楚）',
  note: '记点什么…',
  action: '下一步做什么？',
  question: '你在想什么问题？',
  reflection: '发生了什么？你学到了什么？',
};

// 输入框下方的克制备注：解释这一类记录"存进去之后有什么用"，没有的类型不显示
const TYPE_HINTS: Partial<Record<RecordType, string>> = {
  question: '先把疑问存下来，AI 不会立刻分析；想聊时在「此刻」点它进入思辨，也可以一直只存着。',
};

export function QuickRecord({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { kernel, commit, gateway, modelLevel, desktop, experimentalFileStorage, rehydrateSession, applyRemoteCommit } = useKernel();
  const [type, setType] = useState<RecordType>('doing');
  const [origin, setOrigin] = useState<Origin>('unknown');
  const [content, setContent] = useState('');
  const [extra, setExtra] = useState('');
  // M3·D1 实验文件空间：行动创建三态（保存中 → 已保存 / 保存失败·重试），由主进程回执驱动
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const [failureMsg, setFailureMsg] = useState('');
  const currentDraftRef = useRef<{ draftId?: string; submissionIdempotencyKey?: string | null; submissionFingerprint?: string | null } | null>(null);
  const saveStateRef = useRef<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  // C3·B if-then 脚手架（行动太模糊时；AI 只补草稿，不形成承诺/目标）
  const [ifthenOpen, setIfthenOpen] = useState(false);
  const [ifWhen, setIfWhen] = useState('');
  const [ifThen, setIfThen] = useState('');
  const [ifDrafting, setIfDrafting] = useState(false);
  const [ifNote, setIfNote] = useState('');
  const [execMode, setExecMode] = useState<ExecutionMode>('self');

  // 弹窗内数字键切换类型
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      // 焦点在任何可输入元素（input/textarea/contenteditable，含 if-then 文本框与日期框）时，
      // 数字 1-5 只用于输入文字/时间，绝不切换记录类型；带 Ctrl/Meta/Alt 组合也不切换。
      if (isTypingTarget(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      const opt = TYPE_OPTIONS.find((o) => o.key === e.key);
      if (opt) {
        e.preventDefault();
        setType(opt.value);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  if (!open) return null;

  /** 实验文件空间：行动经 CreateAction 领域命令创建（错误码分流；重试沿用原幂等键） */
  async function saveActionViaCommand(text: string) {
    if (saveStateRef.current === 'saving' || saveStateRef.current === 'saved') {
      return; // saving=进行中；saved=已提交（700ms 关窗期内）——两种都拒绝再次入队
    }
    // 'failed' 允许重试：沿用 draft_id 与 submission key（不换键）
    saveStateRef.current = 'saving';
    const api = (window as unknown as {
      electronAPI?: { gpData?: { command(c: unknown): Promise<{ ok: boolean; code?: string; message?: string; receipt?: unknown; object?: unknown; event?: unknown }> } };
    }).electronAPI;
    const res = await runCreateActionFlow(
      {
        command: (c) => api!.gpData!.command(c),
        fingerprintOf: (inp) => JSON.stringify([inp.title, inp.due_date ?? null]), // 稳定意图指纹（不含 generation/时间戳）
        saveDraft: (d) => (window as unknown as { electronAPI: { gpData: { saveDraft(x: unknown): Promise<{ draft: { draft_id: string; submission_idempotency_key?: string | null; submission_fingerprint?: string | null } } | null> } } }).electronAPI.gpData.saveDraft(d),
        deleteDraft: (k) => (window as unknown as { electronAPI: { gpData: { deleteDraft(x: string): Promise<unknown> } } }).electronAPI.gpData.deleteDraft(k),
        applyRemoteCommit,
        rehydrateSession,
        onState: (s, info) => {
          if (s === 'saving') setSaveState('saving');
          else if (s === 'saved') setSaveState('saved');
          else {
            setSaveState('failed');
            setFailureMsg(info?.userMessage ?? '保存失败');
          }
        },
      },
      { title: text, due_date: extra.trim() || null },
      currentDraftRef.current, // 同草稿同语义重试沿用 submission key；内容已变则流内换键 + supersedes
    );
    // 两种终态都更新当前草稿引用（failed 保留 submission key 供重试/对账）
    currentDraftRef.current = {
      draftId: res.draftId,
      submissionIdempotencyKey: res.idempotencyKey,
      submissionFingerprint: stableFp({ title: text, due_date: extra.trim() || null }),
    };
    if (res.kind === 'saved') {
      saveStateRef.current = 'saved';
      setSaveState('saved');
      commit(); // 读模型已更新：此刻页列表出现且只出现一次
      onClose(); // 立即关窗：消除"已保存但按钮仍可点"的竞态窗口
    } else {
      saveStateRef.current = 'failed';
      commit(); // 让草稿横幅出现在此刻页（重试/放弃）
    }
  }

  function save() {
    const text = content.trim();
    if (!text) return;

    // M3·D1：实验文件空间下，行动创建走主进程领域命令（回执驱动三态）
    if (type === 'action' && experimentalFileStorage && desktop) {
      if (saveStateRef.current !== 'idle') {
        return;
      }
      void saveActionViaCommand(text);
      return;
    }

    switch (type) {
      case 'doing':
        // 正在做的事：进行中状态 + 来源标记（外循环入口；只记录即可）
        kernel.recordObject({
          type: 'action',
          title: text,
          action_status: 'in-progress',
          action_kind: 'task',
          origin,
          source: 'user',
          execution_mode: execMode,
        } as never);
        break;
      case 'note':
        kernel.recordObject({ type: 'note', content: text, source: 'user' } as never);
        break;
      case 'action':
        {
          const input: Record<string, unknown> = {
            type: 'action', title: text, action_status: 'pending', source: 'user', execution_mode: execMode,
          };
          if (extra.trim()) input.due_date = extra.trim();
          kernel.recordObject(input as never);
        }
        break;
      case 'question':
        kernel.recordObject({ type: 'question', content: text, question_status: 'open', source: 'user' } as never);
        break;
      case 'reflection':
        kernel.recordObject({ type: 'reflection', content: text, source: 'user' } as never);
        break;
    }

    commit();
    setContent('');
    setExtra('');
    setOrigin('unknown');
    setIfthenOpen(false); setIfWhen(''); setIfThen(''); setIfNote(''); setIfDrafting(false);
    setExecMode('self');
    onClose();
  }

  return (
    <div
      className="gp-scrim"
      style={{
        position: 'fixed', inset: 0, zIndex: 'var(--z-modal)',
        backgroundColor: 'color-mix(in srgb, var(--color-ink) 25%, transparent)',
        backdropFilter: 'blur(6px)',
        WebkitBackdropFilter: 'blur(6px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 'var(--spacing-lg)',
      }}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="gp-panel-frosted gp-panel-enter"
        style={{
          padding: 'var(--spacing-lg)',
          maxWidth: '480px', width: '100%',
          maxHeight: 'calc(100vh - 2 * var(--spacing-lg))',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
        }}
      >
        <h2 style={{ margin: '0 0 var(--spacing-md)', fontSize: 'var(--font-size-section-title)' }}>
          记录
        </h2>

        {/* Type selector — 数字键 1-5 */}
        <div style={{ display: 'flex', gap: 'var(--spacing-xs)', marginBottom: 'var(--spacing-md)', flexWrap: 'wrap' }}>
          {TYPE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              onClick={() => setType(opt.value)}
              title={`按 ${opt.key} 切换`}
              aria-pressed={type === opt.value}
              style={{
                padding: '4px var(--spacing-md)',
                border: type === opt.value ? 'var(--stroke-main) solid var(--color-ink)' : '1px dashed var(--color-divider)',
                borderRadius: 'var(--radius-tag)',
                background: type === opt.value ? 'var(--color-kraft)' : 'transparent',
                fontSize: 'var(--font-size-aux)',
                fontFamily: 'var(--font-family-body)',
                color: 'var(--color-ink)',
                cursor: 'pointer',
                minHeight: '32px',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
              }}
            >
              <span style={{
                fontSize: 'var(--font-size-micro)',
                color: type === opt.value ? 'var(--color-text-muted)' : 'var(--color-text-disabled)',
                fontFamily: 'var(--font-family-mono)',
              }}>{opt.key}</span>
              {opt.label}
            </button>
          ))}
        </div>

        {/* 来源标记（仅"正在做"）——记录动机质量，不作评价 */}
        {type === 'doing' && (
          <div style={{ marginBottom: 'var(--spacing-sm)' }}>
            <p style={{ margin: '0 0 4px', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
              这件事从哪来？（只是标记，不影响任何待遇）
            </p>
            <div style={{ display: 'flex', gap: 'var(--spacing-xs)', flexWrap: 'wrap' }}>
              {ORIGIN_OPTIONS.map((o) => (
                <button
                  key={o}
                  onClick={() => setOrigin(o)}
                  aria-pressed={origin === o}
                  style={{
                    padding: '2px 10px',
                    border: origin === o ? 'var(--stroke-main) solid var(--color-accent)' : '1px dashed var(--color-divider)',
                    borderRadius: 'var(--radius-tag)',
                    background: origin === o ? 'var(--color-accent-soft)' : 'transparent',
                    color: origin === o ? 'var(--color-accent-strong)' : 'var(--color-text-muted)',
                    fontSize: 'var(--font-size-caption)',
                    cursor: 'pointer',
                    minHeight: '26px',
                  }}
                >
                  {ORIGIN_LABELS[o]}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Main content */}
        <textarea
          autoFocus
          value={content}
          onChange={(e) => setContent(e.target.value)}
          onKeyDown={(e) => {
            if (matchKey(e, KEYS.form.submit)) {
              e.preventDefault();
              save();
            }
          }}
          placeholder={PLACEHOLDERS[type]}
          rows={4}
          style={{
            width: '100%', border: 'var(--stroke-main) solid var(--color-ink)',
            borderRadius: 'var(--radius-input)',
            padding: 'var(--spacing-sm)', fontSize: 'var(--font-size-body)',
            fontFamily: 'var(--font-family-body)', resize: 'vertical',
            backgroundColor: 'var(--color-paper)', color: 'var(--color-ink)',
            marginBottom: 'var(--spacing-sm)',
            boxSizing: 'border-box',
          }}
        />

        {TYPE_HINTS[type] && (
          <p style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.5 }}>
            {TYPE_HINTS[type]}
          </p>
        )}

        {/* Extra field for actions (due date) */}
        {type === 'action' && (
          <>
          <input
            type="date"
            value={extra}
            onChange={(e) => setExtra(e.target.value)}
            style={{
              width: '100%', border: '1px solid var(--color-divider)',
              borderRadius: 'var(--radius-input)',
              padding: 'var(--spacing-sm)', fontSize: 'var(--font-size-aux)',
              fontFamily: 'var(--font-family-body)',
              backgroundColor: 'var(--color-paper)', color: 'var(--color-ink)',
              marginBottom: 'var(--spacing-xs)',
              boxSizing: 'border-box',
            }}
          />
          {/* C3·B if-then 脚手架：模糊时提示，可纯手动，也可让 AI 补草稿 */}
          {looksVague(content) && (
            <div style={{ marginBottom: 'var(--spacing-sm)' }}>
              <button type="button" onClick={() => setIfthenOpen((v) => !v)}
                style={{
                  border: 'none', background: 'transparent', cursor: 'pointer',
                  color: 'var(--color-text-muted)', fontSize: 'var(--font-size-caption)',
                  textDecoration: 'underline', textUnderlineOffset: '3px', padding: 0, minHeight: '24px',
                }}>
                {ifthenOpen ? '收起「如果…那么我就…」' : '写得更具体一点：如果…那么我就…'}
              </button>
              {ifthenOpen && (
                <div style={{
                  border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-input)',
                  padding: 'var(--spacing-sm)', marginTop: '6px', display: 'flex', flexDirection: 'column', gap: '6px',
                }}>
                  <input value={ifWhen} onChange={(e) => setIfWhen(e.target.value)}
                    placeholder="什么时候 / 什么情境？"
                    style={{ width: '100%', boxSizing: 'border-box', border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-input)', padding: '6px 8px', fontSize: 'var(--font-size-aux)', backgroundColor: 'var(--color-paper)', color: 'var(--color-ink)' }} />
                  <input value={ifThen} onChange={(e) => setIfThen(e.target.value)}
                    placeholder="那么我就做哪个具体、能看见的动作？"
                    style={{ width: '100%', boxSizing: 'border-box', border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-input)', padding: '6px 8px', fontSize: 'var(--font-size-aux)', backgroundColor: 'var(--color-paper)', color: 'var(--color-ink)' }} />
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <button type="button"
                      onClick={() => { const d = buildIfThenSkeleton(ifWhen, ifThen); if (d) setContent(d); }}
                      style={{ minHeight: '26px', fontSize: 'var(--font-size-caption)', padding: '0 10px', border: 'var(--stroke-main) solid var(--color-ink)', borderRadius: 'var(--radius-tag)', background: 'var(--color-kraft)', color: 'var(--color-ink)', cursor: 'pointer' }}>
                      拼成一句填入
                    </button>
                    {modelLevel >= 1 && (
                      <button type="button" disabled={ifDrafting}
                        onClick={async () => {
                          setIfDrafting(true); setIfNote('');
                          const r = await completeIfThen({ gateway, rawIdea: content, route: modelLevel === 1 ? 'local' : 'cloud' });
                          if (r.envelope) { setContent(r.envelope.payload.draft); setIfNote('已填为草稿，可随意改；它不会自动变成承诺或目标。'); }
                          else setIfNote(r.degradedReason ?? '没生成草稿，可直接用上面空结构自己填');
                          setIfDrafting(false);
                        }}
                        style={{ minHeight: '26px', fontSize: 'var(--font-size-caption)', padding: '0 10px', border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-tag)', background: 'transparent', color: 'var(--color-text-muted)', cursor: 'pointer' }}>
                        {ifDrafting ? '正在补…' : 'AI 帮我补成一步（草稿）'}
                      </button>
                    )}
                  </div>
                  {ifNote && <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>{ifNote}</span>}
                  <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-text-disabled)' }}>{IFTHEN_PLACEHOLDER}</span>
                </div>
              )}
            </div>
          )}
          <div style={{ margin: '0 0 var(--spacing-sm)' }}>
            <ExecutionModeSelect value={execMode} onChange={setExecMode} />
          </div>
          </>
        )}

        <div style={{ display: 'flex', gap: 'var(--spacing-sm)', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
            <span className="gp-kbd">{KEYS.form.submit.label}</span> 保存 · <span className="gp-kbd">Esc</span> 取消
          </span>
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
            <button
              onClick={onClose}
              className="gp-btn-secondary"
              style={{
                minHeight: '40px', padding: '0 var(--spacing-lg)',
                fontSize: 'var(--font-size-body)',
              }}
            >
              取消
            </button>
            <button
              onClick={save}
              disabled={!content.trim() || saveState === 'saving'}
              className="gp-btn-primary"
              style={{ minHeight: '40px', padding: '0 var(--spacing-lg)' }}
            >
              {saveState === 'saving' ? '保存中…' : saveState === 'saved' ? '已保存' : saveState === 'failed' ? '保存失败 · 重试' : '保存'}
            </button>
          </div>
          {saveState === 'failed' && failureMsg && (
            <p style={{ margin: '4px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
              {failureMsg}——输入已保留，可重试（不会重复创建）。
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
