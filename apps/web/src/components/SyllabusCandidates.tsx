/**
 * 安排表：文件预览、逐条确认，按行动身份衔接时间规划。
 *
 * 三阶段纪律：
 * - 选择预览（零写入）：主进程只读文件、算候选摘要，不落盘。
 * - 明确保存来源并生成候选：用户确认后才 commitDomain 落盘文档+候选+事件。
 * - 确认行动：逐条确认后才生成正式 Action，来源失效/版本变更一律拒绝。
 * - 渲染进程只经 4 个受限 IPC 拿摘要投影 / 下发不透明 candidateId；不接触路径、原文全文。
 * - 确认成功后重水合主进程投影，让 active action 进入既有行动列表。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { intakeFile, toSyllabusFormat, INTAKE_ACCEPT_ATTR, FILE_INPUT_STYLE } from '../lib/document-intake';

import { IconCalendar, IconDoc, IconUpload } from './icons';
import { formatMinutes, loadActionPlans, type ActionPlan } from '../lib/action-schedule';
import { objectTitle } from '../lib/format';
import { openArchiveSettings } from '../lib/open-archive';
import '../styles/agenda.css';

interface SyllabusCandidateView {
  candidateId: string;
  title: string;
  dateStatus: 'explicit' | 'ambiguous' | 'missing' | 'invalid' | 'not_due' | 'unspecified';
  dueDate: string | null;
  dateNote: string;
  lineNumber: number;
  charPosition: number;
  excerpt: string;
  reason: string;
  kind: string;
  status: string;
  confirmed: boolean;
  sourceActive: boolean;
  sourceDocumentId: string;
  sourceFileName: string;
  sourceDigest: string;
}

interface PreviewResult {
  ok: boolean;
  canceled?: boolean;
  /** 一次性预览凭据：persist 必须原样带回，绑定本次预览的窗口/目标库/库版本。 */
  previewId?: string;
  sourceDigest?: string;
  candidateCount?: number;
  fileName?: string;
  candidates?: SyllabusCandidateView[];
  code?: string;
  message?: string;
}

interface PersistResult {
  ok: boolean;
  sourceDigest?: string;
  candidateCount?: number;
  appliedObjects?: number;
  appliedEvents?: number;
  code?: string;
  message?: string;
}

interface CandidatesResult {
  ok: boolean;
  candidates: SyllabusCandidateView[];
  code?: string;
  message?: string;
}

interface ConfirmResult {
  ok: boolean;
  alreadyConfirmed?: boolean;
  actionId?: string | null;
  appliedObjects?: number;
  code?: string;
  message?: string;
}

/** 步 1.2：带出处的原子知识点（只读投影，读取时从来源正文派生，不落盘）。 */
interface KnowledgePointView {
  knowledgeId: string;
  content: string;
  lineNumber: number;
  charPosition: number;
  paragraphIndex: number;
  excerpt: string;
  reason: string;
  sourceDocumentId: string;
  sourceFileName: string;
  sourceDigest: string;
  sourceActive: boolean;
}

/** 同源任务候选的回指引用（同一份来源材料里的行动候选）。 */
interface SameSourceCandidateRef {
  candidateId: string;
  title: string;
  lineNumber: number;
}

/** 显式同源关系：依据是同一份来源材料，不是行号邻近。 */
interface KnowledgeTaskRelation {
  knowledgeId: string;
  candidateId: string;
  basis: 'same_source';
}

interface KnowledgeChainView {
  sourceDocumentId: string;
  sourceFileName: string;
  sourceDigest: string;
  sourceActive: boolean;
  points: KnowledgePointView[];
  candidates: SameSourceCandidateRef[];
  relations: KnowledgeTaskRelation[];
}

interface KnowledgeResult {
  ok: boolean;
  chains: KnowledgeChainView[];
  code?: string;
  message?: string;
}

interface SyllabusBridge {
  syllabusPreview: () => Promise<PreviewResult>;
  /** S3：renderer 已解析版。传 {fileName, format, text}，主进程不接触路径。 */
  syllabusPreviewFromText?: (arg: { fileName: string; format: string; text: string }) => Promise<PreviewResult>;
  syllabusPersist: (arg: { sourceDigest: string; previewId: string | null }) => Promise<PersistResult>;
  syllabusCandidates: () => Promise<CandidatesResult>;
  syllabusConfirm: (candidateId: string) => Promise<ConfirmResult>;
  sourceKnowledge: () => Promise<KnowledgeResult>;
}

function syllabusBridge(): SyllabusBridge | null {
  const w = window as unknown as { electronAPI?: { gpData?: SyllabusBridge } };
  return w.electronAPI?.gpData ?? null;
}

interface Props {
  onClose: () => void;
  onPlan: (actionId?: string) => void;
  seed?: { fileName: string; format: string; text: string; note?: string } | null;
}

interface Preview {
  digest: string;
  id: string;
  fileName: string;
  rows: SyllabusCandidateView[];
  note?: string;
}

function canAdd(row: SyllabusCandidateView) {
  return row.status === 'pending' && row.sourceActive && !row.confirmed;
}

function dueLabel(row: SyllabusCandidateView) {
  if (row.dueDate) return row.title.includes(row.dueDate) ? '' : `截止 ${row.dueDate}`;
  if (row.dateStatus === 'missing') return '未写截止日';
  if (row.dateStatus === 'not_due') return '未指定截止日';
  return '日期待核对';
}

function scheduleTime(plan: ActionPlan | undefined) {
  if (!plan) return '未排期';
  const start = new Date(plan.planned_start);
  return start.toLocaleString('zh-CN', {
    month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
    ...(start.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
  }) + ' · ' + formatMinutes(plan.estimated_minutes);
}

export function SyllabusCandidates({ onClose, onPlan, seed }: Props) {
  const { kernel, version, storageMode, rehydrateSession } = useKernel();
  const [candidates, setCandidates] = useState<SyllabusCandidateView[]>([]);
  const [chains, setChains] = useState<KnowledgeChainView[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [view, setView] = useState<'files' | 'actions' | null>(null);
  const [plans, setPlans] = useState(loadActionPlans);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const bridge = syllabusBridge();
  const writable = storageMode === 'file' && !!bridge;
  const actions = useMemo(() => kernel.queryContext({ type: 'action', status: 'active' })
    .filter((a) => a.type === 'action' && a.action_status !== 'done' && a.action_status !== 'cancelled')
    .sort((a, b) => {
      const left = plans[a.id]?.planned_start;
      const right = plans[b.id]?.planned_start;
      return left && right ? Date.parse(left) - Date.parse(right) : Number(!!right) - Number(!!left);
    }),
    [kernel, version, plans]);
  const activeIds = new Set(actions.map((a) => a.id));
  const pending = candidates.filter(canAdd).length;
  const persisted = preview === null;
  const rows = preview?.rows ?? candidates;
  const showFiles = !!preview || (view ? view === 'files' : !!pending || !actions.length);
  const byId = new Map(candidates.map((row) => [row.candidateId, row]));
  const scheduleCount = actions.filter((a) => !plans[a.id]).length;

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    const sync = () => setPlans(loadActionPlans());
    window.addEventListener('gp:action-schedule-changed', sync);
    return () => {
      node.close();
      window.removeEventListener('gp:action-schedule-changed', sync);
    };
  }, []);

  // 已保存列表和未保存预览分开存放。只读刷新不改变预览，也不恢复旧文件的确认按钮。
  const readSequence = useRef(0);
  const refresh = useCallback(async () => {
    const api = syllabusBridge();
    if (!api || storageMode !== 'file') return;
    const seq = ++readSequence.current;
    try {
      const res = await api.syllabusCandidates();
      if (seq !== readSequence.current) return;
      if (!res.ok) throw new Error();
      setCandidates(res.candidates);
      setChains([]);
      const source = await api.sourceKnowledge?.().catch(() => null);
      if (seq === readSequence.current && source?.ok) setChains(source.chains);
    } catch {
      if (seq === readSequence.current) {
        setCandidates([]);
        setChains([]);
        setError('暂时读不到已保存的安排，请重新打开安排表。');
      }
    }
  }, [storageMode]);

  useEffect(() => {
    void refresh();
    return () => { readSequence.current++; };
  }, [refresh, version]);

  const previewSource = useCallback(async (input?: File | NonNullable<Props['seed']>) => {
    const api = syllabusBridge();
    if (!api || storageMode !== 'file') return;
    setBusy(true);
    setError('');
    setStatus('');
    setView('files');
    setPreview(null);
    try {
      let payload;
      if (input instanceof File) {
        const intake = await intakeFile(input, { checkCapacity: false });
        if (!intake.ok) { setError(intake.message); return; }
        payload = { ...intake, format: toSyllabusFormat(intake.format) };
      } else {
        payload = input;
      }
      if (payload && !api.syllabusPreviewFromText) {
        setError('当前版本仅支持选择纯文本文件。');
        return;
      }
      const res = payload
        ? await api.syllabusPreviewFromText!({ fileName: payload.fileName, format: payload.format, text: payload.text })
        : await api.syllabusPreview();
      if (res.canceled) return;
      if (!res.ok || !res.previewId || !res.sourceDigest) {
        setError(res.message || '文件未能读取，请换一份文件再试。');
        return;
      }
      const fileName = res.fileName || '安排表';
      const nextRows = (res.candidates ?? []).map((row) => ({
        ...row, sourceFileName: fileName, sourceDigest: res.sourceDigest!, status: 'preview',
        confirmed: false, sourceActive: true, sourceDocumentId: '',
      }));
      setPreview({ digest: res.sourceDigest, id: res.previewId, fileName, rows: nextRows, note: payload?.note });
      setStatus(`已预览《${fileName}》，尚未保存。`);
      scroller.current?.scrollTo(0, 0);
    } catch {
      setError('无法预览，请检查文件内容后重试。');
    } finally { setBusy(false); }
  }, [storageMode]);

  const seeded = useRef(false);
  useEffect(() => {
    if (!seed || !writable || seeded.current) return;
    seeded.current = true;
    void previewSource(seed);
  }, [seed, writable, previewSource]);

  async function handlePersist() {
    if (!bridge || busy || !preview || !preview.rows.length) return;
    setBusy(true);
    setError('');
    try {
      const res = await bridge.syllabusPersist({ sourceDigest: preview.digest, previewId: preview.id });
      if (!res.ok) {
        setError(res.message || '未能保存来源，请重试。');
        return;
      }
      setView('files');
      setPreview(null);
      setStatus('已保存来源。逐条确认后加入行动列表。');
      await rehydrateSession();
      await refresh();
      scroller.current?.scrollTo(0, 0);
    } catch {
      setError('请重新打开安排表，核对来源是否已保存。');
    } finally { setBusy(false); }
  }

  async function handleConfirm(row: SyllabusCandidateView) {
    if (!bridge || busy || !persisted || !canAdd(row)) return;
    setBusy(true);
    setView('files');
    setStatus('');
    setError('');
    try {
      const res = await bridge.syllabusConfirm(row.candidateId);
      if (!res.ok) {
        setError(res.message || '暂时无法加入行动，请重试。');
        await refresh();
        return;
      }
      setStatus(res.alreadyConfirmed ? '已确认，行动列表没有重复添加。' : '已确认，已加入行动列表。');
      await rehydrateSession();
      await refresh();
    } catch {
      setError('请重新打开安排表，核对行动是否已添加。');
    } finally { setBusy(false); }
  }

  function changeView(target: 'actions' | 'files') {
    setView(target);
    setError('');
    setStatus('');
    setPreview(null);
    scroller.current?.scrollTo(0, 0);
  }

  const choose = () => {
    if (!writable || busy) return;
    if (bridge?.syllabusPreviewFromText) fileInputRef.current?.click();
    else void previewSource();
  };
  const formatHint = bridge?.syllabusPreviewFromText ? 'Word、PDF、Excel、Markdown、TXT 等' : 'Markdown、TXT';
  const chooseButton = (label: string) => (
    <button id="gp-syllabus-select" type="button" className="gp-btn-secondary" onClick={choose} disabled={busy}>
      <IconUpload size={16} />{busy ? '处理中…' : label}
    </button>
  );
  const hasFileRows = rows.length > 0 || !!preview;
  return (
    <dialog ref={dialog} id="gp-syllabus-panel" aria-labelledby="gp-arrangements-heading"
      onCancel={(e) => { e.preventDefault(); if (!busy) onClose(); }}
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="gp-agenda">
        <header className="gp-agenda-head">
          <h2 id="gp-arrangements-heading">安排表</h2>
          {!preview && <button type="button" className="gp-text-link" onClick={() => onPlan()} disabled={busy}>
            <IconCalendar size={16} />查看日历
          </button>}
          <button type="button" aria-label="关闭安排表" className="gp-btn-ghost gp-agenda-close" onClick={onClose} disabled={busy}>×</button>
        </header>
        {writable && bridge?.syllabusPreviewFromText && (
          <input id="gp-syllabus-file" ref={fileInputRef} type="file" accept={INTAKE_ACCEPT_ATTR}
            style={FILE_INPUT_STYLE} aria-label="选择安排文件" tabIndex={-1} disabled={busy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void previewSource(file);
            }} />
        )}
        <div className="gp-agenda-bar">
          {preview ? <>
            <strong id="gp-syllabus-count">预览 · {rows.length} 条安排</strong>
            <button type="button" className="gp-btn-ghost" disabled={busy} onClick={() => changeView('files')}>取消预览</button>
            <button id="gp-syllabus-persist" type="button" className="gp-btn-primary"
              onClick={() => void handlePersist()} disabled={busy || !rows.length}>保存来源</button>
          </> : <>
            <div className="gp-agenda-switch" role="group" aria-label="查看安排">
              <button type="button" aria-pressed={!showFiles} onClick={() => changeView('actions')} disabled={busy}>待办行动 <span>{actions.length}</span></button>
              <button type="button" aria-pressed={showFiles} onClick={() => changeView('files')} disabled={busy}>文件安排{pending > 0 && <span>{pending}</span>}</button>
            </div>
            {writable && (hasFileRows || !showFiles) && chooseButton('导入文件')}
          </>}
        </div>
        <div id="gp-syllabus-status" role="status" className="gp-agenda-note">{status}{preview?.note && <p>{preview.note}</p>}</div>
        {error && <p role="alert" className="gp-agenda-note is-error">{error}</p>}
        <div className="gp-agenda-body" ref={scroller}>
          {!showFiles ? <>
            {actions.length === 0 ? <div className="gp-agenda-intro">
              <IconCalendar size={28} /><h3>暂无待办行动</h3>
              <p>在「此刻」新建行动，或从文件中提取安排。</p>
              <button type="button" className="gp-btn-secondary" onClick={() => changeView('files')}>查看文件安排</button>
            </div> : <>
              <p id="gp-syllabus-count" className="gp-agenda-muted">已排期 {actions.length - scheduleCount} · 未排期 {scheduleCount}</p>
              {actions.map((action) => {
                const row = byId.get(action.id);
                return <article key={action.id} className="gp-agenda-row" data-agenda-action={action.id}>
                  <div className="gp-agenda-summary">
                    <strong>{objectTitle(action as Record<string, unknown>)}</strong>
                    <span>{scheduleTime(plans[action.id])}{row?.sourceActive && ` · 来自 ${row.sourceFileName}`}</span>
                  </div>
                  <button type="button" className="gp-btn-secondary" onClick={() => onPlan(action.id)}>{plans[action.id] ? '查看排期' : '安排时间'}</button>
                </article>;
              })}
            </>}
          </> : !writable ? (
            <div className="gp-agenda-intro">
              <IconDoc size={28} />
              {bridge ? <>
                <h3>先把档案存到本机</h3>
                <p>文件和提取的安排会一起保存在本机档案里。</p>
                <button type="button" className="gp-btn-primary" onClick={() => { onClose(); openArchiveSettings(); }}>把档案存到本机</button>
              </> : <p>请在桌面应用中导入安排。</p>}
            </div>
          ) : <>
            {!hasFileRows ? (
              <div className={`gp-agenda-intro gp-agenda-drop${dragOver ? ' is-over' : ''}`}
                onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  if (!busy && e.dataTransfer.files[0]) void previewSource(e.dataTransfer.files[0]);
                }}>
                <IconUpload size={28} />
                <h3>从文件提取安排</h3>
                <p>拖入项目计划、待办清单或课表。预览后，逐条确认。</p>
                {chooseButton('选择文件')}
                <small>{formatHint}</small>
              </div>
            ) : rows.length === 0 ? <p>未找到可确认的安排。可以按下面的示例调整文件，再试一次。</p> : <>
              {!preview && <p className="gp-agenda-muted" id="gp-syllabus-count">共 {rows.length} 条 · {pending} 条待确认</p>}
              {preview && <p className="gp-agenda-muted">保存后可逐条确认。截止日不会自动占用日历。{rows.length >= 40 && '一次最多提取 40 条，请核对是否需要拆分文件。'}</p>}
              {rows.map((c) => {
                const canConfirm = !busy && c.sourceActive && (canAdd(c) || !persisted);
                const available = c.confirmed && activeIds.has(c.candidateId);
                return <article key={c.candidateId} className="gp-syllabus-candidate gp-agenda-row"
                  id={`gp-syllabus-candidate-${c.candidateId}`} data-candidate-id={c.candidateId}>
                  <div className="gp-agenda-summary">
                    <strong>{c.title}</strong>
                    <span>{[c.confirmed ? (available ? scheduleTime(plans[c.candidateId]) : '') : dueLabel(c),
                      c.sourceFileName, `第 ${c.lineNumber} 行`, !c.sourceActive && '来源已失效'].filter(Boolean).join(' · ')}</span>
                    <details><summary>查看出处</summary>
                      <blockquote>{c.excerpt}</blockquote>
                      <p>{c.dateNote}</p>
                      <p>提取理由 · {c.reason}</p>
                      <p>第 {c.lineNumber} 行 · 字符偏移 {c.charPosition}</p>
                    </details>
                  </div>
                  {available
                    ? <button type="button" className="gp-btn-secondary" onClick={() => onPlan(c.candidateId)} disabled={busy}>
                        {plans[c.candidateId] ? '查看排期' : '安排时间'}
                      </button>
                    : persisted && !canAdd(c)
                      ? <span className="gp-agenda-muted">{c.confirmed ? '已确认' : '不可确认'}</span>
                      : <button id={`gp-syllabus-confirm-${c.candidateId}`} data-confirm-id={c.candidateId}
                          type="button" className="gp-btn-secondary" disabled={!canConfirm || !persisted}
                          onClick={() => void handleConfirm(c)}>{persisted ? '加入行动' : '预览中'}</button>}
                </article>;
              })}
            </>}
            {rows.length === 0 && <div className="gp-agenda-example">
              <strong>每行写一件事</strong>
              <p>待办：核对本月预算</p><p>交付项目初稿，截止 2027-03-15</p>
            </div>}
            {persisted && chains.length > 0 && <details id="gp-source-knowledge" className="gp-agenda-sources">
              <summary>查看来源中的知识点</summary>
              {chains.map((chain) => (
                <section key={chain.sourceDocumentId} id={`gp-knowledge-chain-${chain.sourceDocumentId}`} data-source-document-id={chain.sourceDocumentId}>
                  <strong>{chain.sourceFileName} · {chain.points.length} 个知识点{!chain.sourceActive && ' · 来源已失效'}</strong>
                  {chain.points.map((point) => {
                    const related = chain.relations.filter((r) => r.knowledgeId === point.knowledgeId);
                    const titles = related.map((r) => chain.candidates.find((c) => c.candidateId === r.candidateId)?.title).filter(Boolean);
                    return <div key={point.knowledgeId} data-knowledge-id={point.knowledgeId}
                      data-knowledge-line={point.lineNumber} className="gp-knowledge-point">
                      <p>{point.content}</p>
                      <small>第 {point.lineNumber} 行 · 字符偏移 {point.charPosition} · 段落 {point.paragraphIndex}</small>
                      {!!titles.length && <p className="gp-knowledge-relation" data-relation-count={related.length}>
                        同一份资料中的安排 · {titles.join('、')}
                      </p>}
                    </div>;
                  })}
                </section>
              ))}
            </details>}
          </>}
        </div>
      </div>
    </dialog>
  );
}
