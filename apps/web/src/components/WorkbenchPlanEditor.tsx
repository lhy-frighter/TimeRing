import { useState } from 'react';
import { buildSeedDraft } from '../services/workbench-seed';

export interface ChatWorkbenchSeed {
  title: string;
  requestText: string;
  threadId: string;
  messageId: string;
}

/**
 * 工作台计划编辑器。
 *
 * 两个真实问题在这里收口：
 *  ① 模型反问时不能把问句当步骤（判据见 services/workbench-seed.ts）；
 *  ② 档案还没存到本机时，创建注定失败——不要再让人聊完一轮才看到
 *    「（当前存储模式尚未迁移到文件后端（no-file-param） · ERR_NOT_MIGRATED）」。
 *     `blocked` 一旦为真，这一个面板直接变成「先把档案存到本机」，不给假按钮。
 */
export function WorkbenchPlanEditor({ content, userText, threadId, messageId, busy, error, existing = false, blocked = false, onOpenArchive, onCancel, onCreate }: {
  content: string;
  userText: string;
  threadId: string;
  messageId: string;
  busy: boolean;
  error: string;
  existing?: boolean;
  blocked?: boolean;
  onOpenArchive?: (() => void) | null;
  onCancel: () => void;
  onCreate: (seed: ChatWorkbenchSeed) => Promise<void>;
}) {
  const draft = useState(() => buildSeedDraft(content, userText))[0];
  const [title, setTitle] = useState(draft.title);
  const [steps, setSteps] = useState(() => draft.steps.map((step, index) => ({ id: index, text: step.text, checked: true })));
  const [note, setNote] = useState('');
  const selected = steps.filter((step) => step.checked && step.text.trim());
  const canSubmit = existing ? !busy : !!title.trim() && (selected.length > 0 || !!note.trim()) && !busy;

  async function submit() {
    if (!canSubmit || blocked) return;
    const requestText = [
      ...selected.map((step) => step.text.trim()),
      note.trim() ? `补充说明：${note.trim()}` : '',
    ].filter(Boolean).join('\n');
    await onCreate({ title: title.trim(), requestText, threadId, messageId });
  }

  if (blocked) {
    return (
      <section className="gp-workbench-proposal" data-testid={`gp-chat-workbench-${messageId}`} data-blocked="1" aria-label="工作台需要本机档案">
        <header className="gp-workbench-proposal__header">
          <div>
            <span className="gp-eyebrow">还差一步</span>
            <h3>工作台要存在本机档案里</h3>
          </div>
          <button type="button" className="gp-icon-btn" aria-label="关闭计划编辑" onClick={onCancel} disabled={busy}>×</button>
        </header>
        <p data-testid="gp-chat-workbench-blocked-note" style={{ margin: 0, color: 'var(--color-text-muted)', fontSize: 'var(--font-size-body)', lineHeight: 1.7 }}>
          你现在的记录还放在浏览器里。把档案存到本机之后，这里就能建工作台，内容也不会再丢。刚才这段对话不会消失。
        </p>
        <details className="gp-source-disclosure">
          <summary>这条回复的完整内容</summary>
          <p>{content}</p>
        </details>
        <footer className="gp-workbench-proposal__footer">
          <p>档案存好之后回到这里，还能接着建。</p>
          <div>
            <button type="button" className="gp-btn-ghost" onClick={onCancel} disabled={busy}>继续讨论</button>
            {onOpenArchive && (
              <button type="button" className="gp-btn-primary" data-testid="gp-chat-workbench-open-archive" onClick={onOpenArchive}>
                去把档案存到本机
              </button>
            )}
          </div>
        </footer>
      </section>
    );
  }

  return (
    <section className="gp-workbench-proposal" data-testid={`gp-chat-workbench-${messageId}`} aria-label="编辑工作台计划">
      <header className="gp-workbench-proposal__header">
        <div>
          <span className="gp-eyebrow">{existing ? '这条回复已有工作台' : '从这条回复继续'}</span>
          <h3>{existing ? '回到原来的进度' : draft.askedBack ? '先按你的说法建，细节进去再补' : '先把计划改成你想做的样子'}</h3>
        </div>
        <button type="button" className="gp-icon-btn" aria-label="关闭计划编辑" onClick={onCancel} disabled={busy}>×</button>
      </header>
      {draft.askedBack && (
        <p data-testid="gp-chat-workbench-asked-back" style={{ margin: 0, color: 'var(--color-text-muted)', fontSize: 'var(--font-size-aux)', lineHeight: 1.7 }}>
          这条回复在问你几个问题，还不是计划。下面先用你自己的那句话当第一步，问题可以进去再答。
        </p>
      )}
      <label className="gp-field-label" htmlFor={`workbench-title-${messageId}`}>工作台名称</label>
      <input
        id={`workbench-title-${messageId}`}
        data-testid="gp-chat-workbench-title"
        className="gp-input"
        value={title}
        maxLength={60}
        disabled={busy || existing}
        onChange={(event) => setTitle(event.target.value)}
      />
      <details className="gp-workbench-proposal__advanced" data-testid="gp-chat-workbench-advanced">
      <summary>要做的这几步（可改）</summary>
      <fieldset className="gp-workbench-proposal__steps" disabled={busy || existing}>
        <legend>{draft.askedBack ? '这个工作台先做的一件事' : '这次要推进的步骤'}</legend>
        {steps.map((step, index) => (
          <div className="gp-plan-step" key={step.id}>
            <input
              type="checkbox"
              aria-label={`选择第 ${index + 1} 步`}
              checked={step.checked}
              onChange={() => setSteps((current) => current.map((item) => item.id === step.id ? { ...item, checked: !item.checked } : item))}
            />
            <span className="gp-plan-step__number">{String(index + 1).padStart(2, '0')}</span>
            <input
              className="gp-plan-step__input"
              aria-label={`第 ${index + 1} 步内容`}
              value={step.text}
              onChange={(event) => setSteps((current) => current.map((item) => item.id === step.id ? { ...item, text: event.target.value } : item))}
            />
          </div>
        ))}
        <button
          type="button"
          className="gp-text-btn"
          onClick={() => setSteps((current) => [...current, { id: Math.max(-1, ...current.map((step) => step.id)) + 1, text: '', checked: true }])}
        >＋ 添加一步</button>
      </fieldset>
      </details>
      <label className="gp-field-label" htmlFor={`workbench-note-${messageId}`}>补充说明（可选）</label>
      <textarea
        id={`workbench-note-${messageId}`}
        className="gp-textarea"
        rows={2}
        value={note}
        disabled={busy || existing}
        placeholder="例如：只有周末上午有空，第一次先练基础题。"
        onChange={(event) => setNote(event.target.value)}
      />
      <details className="gp-source-disclosure">
        <summary>查看原来的完整回复</summary>
        <p>{content}</p>
      </details>
      {error && <div className="gp-inline-error" role="alert" data-testid="gp-chat-workbench-error">{error}</div>}
      <footer className="gp-workbench-proposal__footer">
        <p>{existing ? '继续打开会回到同一个工作台；这里不会创建第二份，也不会覆盖原进度。' : '只在本机创建工作台；不会自动发送资料，也不会自动创建行动。'}</p>
        <div>
          <button type="button" className="gp-btn-ghost" onClick={onCancel} disabled={busy}>继续讨论</button>
          <button type="button" className="gp-btn-primary" data-testid="gp-chat-workbench-submit" onClick={() => void submit()} disabled={!canSubmit}>
            {busy ? (existing ? '正在打开…' : '正在创建…') : existing ? '继续这个工作台' : error ? '重试创建工作台' : '创建工作台'}
          </button>
        </div>
      </footer>
    </section>
  );
}
