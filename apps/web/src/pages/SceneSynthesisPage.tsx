/**
 * SceneSynthesisPage — P8 跨场景多视角汇总（选场景 → 并列视角 → 选择性采纳）。
 *
 * 契约：docs/MULTI-SCENE-SYNTHESIS-CONTRACT.md v1。
 *
 * 这一页只做三件事，每件事都要看得见出处：
 *   1. 汇总：围绕一个问题选 2–4 个长期场景，把每个场景**最近一次已完成运行**
 *      整理成一张视角卡（证据 / 判断 / 限制）；
 *   2. 并列：机械可判的三类张力（共享依据 / 状态不一致 / 同依据不同说法）只并列，
 *      不排序、不打分、不说谁更可信；
 *   3. 采纳：用户自己勾选要留下的条目，整批覆盖保存，可撤销。
 *
 * 不做的事（写在界面上，免得看起来像能做）：
 *   - 不自己在汇总页重写一套运行逻辑：逐场景执行走的是与「场景」页完全相同的
 *     预览依据与能力身份核验，只是由运行队列串行推进（见 CrossScenePlanBoard）；
 *   - 不把失效条目从列表里悄悄删掉——留在原位、只说原因、不可勾选；
 *   - 不复制正文。视角卡只存引用与摘要截断，来源失效时摘要随之清空。
 *
 * 活体判定由主进程在读取时重算（证据对象 → 是否还在 / 判断出处 → 是否全失效），
 * 界面只渲染解析结果——两处各写一遍必然漂移。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { CrossScenePlanBoard } from '../components/CrossScenePlanBoard';
import { listSceneInstances, listSceneRunSummaries } from '../lib/scene-instances';
import type { SceneInstance, SceneRunSummary } from '../lib/scene-instances';
import {
  adoptSynthesisRefs,
  adoptedRefLabel,
  bindSynthesisRuns,
  createSynthesis,
  deleteSynthesis,
  formatMoment,
  getSynthesis,
  invalidLabel,
  listSyntheses,
  refreshSynthesis,
  TENSION_HINT,
  TENSION_LABEL,
  UNAVAILABLE_LABEL,
  unavailableLabel,
  viewTitle,
} from '../lib/scene-synthesis';
import { isStorageGate } from '../lib/storage-gate-copy';
import { StorageGateNotice } from '../components/StorageGateNotice';
import type {
  ResolvedAdoptedRef,
  SceneSynthesis,
  SynthesisAdoptedRef,
  SynthesisListItem,
  SynthesisTension,
  SynthesisView,
} from '../lib/scene-synthesis';
import '../styles/workbench-synthesis-v6.css';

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

/** 下拉框样式：与页内其它输入保持一致，不引入新的视觉语言。 */
const inputStyle: React.CSSProperties = {
  fontSize: 'var(--font-size-body)',
  padding: '4px 8px',
  borderRadius: 'var(--radius-tag)',
  border: '1px solid var(--color-divider)',
  background: 'var(--surface-card)',
  color: 'var(--color-ink)',
  maxWidth: 320,
};

const viewCardStyle: React.CSSProperties = {
  border: '1px solid var(--color-divider)',
  borderRadius: 'var(--radius-card)',
  padding: 'var(--spacing-md)',
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-sm)',
  background: 'var(--surface-card)',
};

/** 稳定码 → 用户下一步动作（不覆盖主进程给的实际原因）。 */
const ERROR_HINTS: Record<string, string> = {
  ERR_SYNTHESIS_NOT_FOUND: '这份汇总不存在了——刷新列表重选。',
  ERR_SYNTHESIS_LIMIT: '汇总数量到上限了——先删掉不用的，再新建。',
  ERR_SYNTHESIS_INPUT_INVALID: '填的内容不完整或格式不对——问题要写清楚，场景要真实存在。',
  ERR_SYNTHESIS_VIEW_COUNT: '一次要选 2–4 个场景：一个场景没有可比的第二方，超过四个并列就看不清了。',
  ERR_SYNTHESIS_INSTANCE_DUPLICATE: '同一个场景选了两次——换成不同的场景。',
  ERR_SYNTHESIS_INSTANCE_MISSING: '引用的场景不存在了（可能已被擦除）——重新选场景。',
  ERR_SYNTHESIS_NO_VIEWS: '当前没有任何可用视角——先去「场景」页跑一次，再回来刷新。',
  ERR_SYNTHESIS_REVISION_CONFLICT: '这份汇总已被改动（可能在另一个窗口）——刷新后再保存。',
  ERR_SYNTHESIS_REF_UNAVAILABLE: '勾选的条目里有一条已失效——它不能采纳，请取消勾选后再保存。',
  ERR_SYNTHESIS_REF_NOT_IN_VIEW: '勾选的条目不在对应视角里——刷新后再勾选。',
  ERR_STORAGE_CORRUPT: '汇总文件已损坏（不会被静默重建）——请联系维护或从备份恢复。',
  ERR_NOT_MIGRATED: '把档案存到本机之后，跨场景汇总就能用了。',
  ERR_PAYLOAD: '提交的内容不合法——检查必填项。',
};

function errorText(err: unknown, fallback: string): string {
  const e = err as { code?: string; message?: string } | null;
  const code = e && e.code ? e.code : '';
  const hint = code ? ERROR_HINTS[code] : undefined;
  const base = code === 'ERR_NOT_MIGRATED'
    ? '本地档案还没准备好，请用“本地档案”启动后再试。'
    : (e && e.message) || fallback;
  return code === 'ERR_NOT_MIGRATED' ? base : hint ? base + '（' + hint + '）' : base;
}

/** 采纳勾选的本地键：`view_id|kind|ref_id`。 */
function adoptedKey(ref: { view_id: string; kind: string; ref_id: string }): string {
  return `${ref.view_id}|${ref.kind}|${ref.ref_id}`;
}

export function SceneSynthesisPage({ onNavigate, initialSynthesisId }: { onNavigate?: (page: 'scenes') => void; initialSynthesisId?: string | null } = {}) {
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  /** 档案没存到本机（存储模式门）：整页改为「先说条件」。 */
  const [gateBlocked, setGateBlocked] = useState(false);
  const [errorAction, setErrorAction] = useState<string | null>(null);
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [instances, setInstances] = useState<SceneInstance[]>([]);
  const [list, setList] = useState<SynthesisListItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{
    synthesis: SceneSynthesis;
    tensions: SynthesisTension[];
    adopted: ResolvedAdoptedRef[];
  } | null>(null);
  const [questionText, setQuestionText] = useState('');
  const [pickedInstanceIds, setPickedInstanceIds] = useState<string[]>([]);
  const [adoptDraft, setAdoptDraft] = useState<Record<string, boolean>>({});
  const [noteDraft, setNoteDraft] = useState('');
  /** 每个场景可选的已完成运行（只列 status=completed，未完成的不能当依据）。 */
  const [runOptions, setRunOptions] = useState<Record<string, SceneRunSummary[]>>({});
  const [runScanComplete, setRunScanComplete] = useState(false);
  /** 用户正在为某个场景挑的运行（未保存前只是草稿）。 */
  const [bindDraft, setBindDraft] = useState<Record<string, string>>({});

  /** 所有失败都走这里：存储模式门单独标记，页面换成「先说条件」的块。 */
  const reportError = useCallback((err: unknown, fallback: string) => {
    setGateBlocked(isStorageGate((err as { code?: string } | null)?.code));
    setErrorMsg(errorText(err, fallback));
  }, []);

  const run = useCallback(async (label: string, fn: () => Promise<void>) => {
    setBusy(true);
    setErrorMsg(null);
    setErrorAction(null);
    setGateBlocked(false);
    try {
      await fn();
    } catch (err) {
      reportError(err, label + '失败');
      setErrorAction(label);
    } finally {
      setBusy(false);
    }
  }, []);

  /** 列表刷新；`keepId` 用于保留当前选中（否则选中项消失会让详情凭空换人）。 */
  const refreshList = useCallback(async (keepId?: string | null) => {
    const rows = await listSyntheses();
    setList(rows);
    const want = keepId === undefined ? selectedId : keepId;
    if (want && rows.some((r) => r.synthesis_id === want)) {
      setSelectedId(want);
      const got = await getSynthesis(want);
      setDetail(got);
      return;
    }
    if (rows.length > 0) {
      setSelectedId(rows[0].synthesis_id);
      setDetail(await getSynthesis(rows[0].synthesis_id));
      return;
    }
    setSelectedId(null);
    setDetail(null);
  }, [selectedId]);

  useEffect(() => {
    void run('读取汇总', async () => {
      const [inst, rows] = await Promise.all([listSceneInstances(), listSyntheses()]);
      setInstances(inst);
      setList(rows);
      if (rows.length > 0) {
        const want = initialSynthesisId && rows.some((row) => row.synthesis_id === initialSynthesisId)
          ? initialSynthesisId
          : rows[0].synthesis_id;
        setSelectedId(want);
        setDetail(await getSynthesis(want));
      }
    }).finally(() => setInitialLoaded(true));
    // 只在挂载时拉一次：之后的刷新都由用户动作驱动，避免和主进程队列抢顺序
  }, []);

  /**
   * 每个场景可选哪些运行。
   *
   * 只列 `status === 'completed'`：没跑完的运行没有回执，也就没有可核对的依据。
   * 这一步**不替用户挑**——列表顺序按时间倒序，但默认值留空，让用户显式指定。
   */
  useEffect(() => {
    const instanceIds = instances.filter((instance) => instance.phase !== 'closed').map((instance) => instance.instance_id);
    let cancelled = false;
    setRunScanComplete(false);
    if (instanceIds.length === 0) {
      setRunOptions({});
      setRunScanComplete(true);
      return () => { cancelled = true; };
    }
    void (async () => {
      const next: Record<string, SceneRunSummary[]> = {};
      for (const iid of instanceIds) {
        try {
          const rows = await listSceneRunSummaries({ instanceId: iid, limit: 50 });
          next[iid] = rows.filter((r) => r.status === 'completed');
        } catch {
          next[iid] = [];
        }
      }
      if (!cancelled) {
        setRunOptions(next);
        setRunScanComplete(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [instances]);

  /** 已绑定的运行（落盘值），用来给下拉框定初值。 */
  const boundByInstance = useMemo(() => {
    const map: Record<string, string> = {};
    if (!detail) return map;
    for (const b of detail.synthesis.run_bindings ?? []) {
      map[b.instance_id] = b.run_id;
    }
    return map;
  }, [detail]);

  /**
   * 保存「哪个场景用哪一次运行」。
   *
   * 整批覆盖提交：主进程按当前全部绑定校验，避免只改一个场景却把别的场景绑定弄丢。
   * 提交后立即刷新视角——视角卡的内容完全由绑定决定，不刷新会显示旧运行的证据。
   */
  const handleBindRun = useCallback(
    (instanceId: string, runId: string) => {
      void run('指定运行', async () => {
        if (!detail) return;
        setBindDraft((prev) => ({ ...prev, [instanceId]: runId }));
        const merged: Record<string, string> = { ...boundByInstance, [instanceId]: runId };
        const bindings = Object.entries(merged)
          .filter(([iid, rid]) => !!rid && detail.synthesis.instance_ids.includes(iid))
          .map(([iid, rid]) => ({ instance_id: iid, run_id: rid }));
        const bound = await bindSynthesisRuns({
          synthesisId: detail.synthesis.synthesis_id,
          baseRevision: detail.synthesis.revision,
          bindings,
        });
        // 绑定本身不改视角内容，接着刷新一次让视角卡按新运行重建。
        const got = await refreshSynthesis({
          synthesisId: bound.synthesis.synthesis_id,
          baseRevision: bound.synthesis.revision,
        });
        setDetail(got);
        setBindDraft({});
        await refreshList(got.synthesis.synthesis_id);
        setNotice('已指定这次问题用哪一次运行，视角已按新运行重建。');
      });
    },
    [boundByInstance, detail, refreshList, run],
  );

  /**
   * 采纳草稿对齐到当前详情。
   *
   * 必须按 `selectedId` + `revision` 对齐，否则会出现「勾的是 A、保存的是 B」——
   * P5 证据页踩过同一个坑（切换证据集后草稿不重置）。
   */
  useEffect(() => {
    if (!detail) {
      setAdoptDraft({});
      setNoteDraft('');
      return;
    }
    const next: Record<string, boolean> = {};
    for (const ref of detail.synthesis.adopted_refs) next[adoptedKey(ref)] = true;
    setAdoptDraft(next);
    setNoteDraft(detail.synthesis.adoption_note ?? '');
  }, [detail]);

  const selectableInstances = useMemo(
    () => instances.filter((i) => i.phase !== 'closed'),
    [instances],
  );

  const togglePick = useCallback((instanceId: string) => {
    setPickedInstanceIds((prev) => {
      if (prev.includes(instanceId)) return prev.filter((id) => id !== instanceId);
      if (prev.length >= 4) return prev;
      return [...prev, instanceId];
    });
  }, []);

  const handleCreate = useCallback(() => {
    void run('创建汇总', async () => {
      const text = questionText.trim();
      if (!text) {
        setErrorAction('创建汇总');
        setErrorMsg('先写下这一轮要问的事——汇总就是围绕这句话并列几个场景的看法。');
        return;
      }
      if (pickedInstanceIds.length < 2) {
        setErrorAction('创建汇总');
        setErrorMsg(ERROR_HINTS.ERR_SYNTHESIS_VIEW_COUNT);
        return;
      }
      const created = await createSynthesis({ questionText: text, instanceIds: pickedInstanceIds });
      setNotice(
        created.existing
          ? '这个问题和这组场景之前已经汇总过——直接打开既有那份。'
          : '已创建汇总。接着点「刷新视角」把每个场景最近一次运行取回来。',
      );
      setPickedInstanceIds([]);
      setQuestionText('');
      await refreshList(created.synthesis.synthesis_id);
    });
  }, [pickedInstanceIds, questionText, refreshList, run]);

  const handleSelect = useCallback(
    (synthesisId: string) => {
      void run('读取汇总', async () => {
        setSelectedId(synthesisId);
        setDetail(await getSynthesis(synthesisId));
        setNotice(null);
      });
    },
    [run],
  );

  const handleRefresh = useCallback(() => {
    void run('刷新视角', async () => {
      if (!selectedId) return;
      // 带上手上这一版：过期页面上的刷新不能覆盖别人刚写的结果。
      const got = await refreshSynthesis({
        synthesisId: selectedId,
        baseRevision: detail ? detail.synthesis.revision : 0,
      });
      setDetail(got);
      await refreshList(selectedId);
      const available = got.synthesis.views.filter((v) => v.unavailable_reason === null).length;
      const unbound = got.synthesis.views.filter((v) => v.unavailable_reason === 'run_unbound').length;
      setNotice(
        available === 0
          ? unbound > 0
            ? '有 ' +
              unbound +
              ' 个场景跑过但还没指定用哪一次运行——在下面的视角卡里选一次运行再刷新。'
            : '这次没有任何可用视角——汇总仍保留，问题文本也还在。去「场景」页跑一次再回来刷新。'
          : '已刷新：' + available + ' 个场景有可用视角。',
      );
    });
  }, [detail, refreshList, run, selectedId]);

  const handleToggleAdopt = useCallback(
    (view: SynthesisView, kind: 'evidence' | 'judgment', refId: string, live: boolean) => {
      if (!live) return;
      const key = `${view.view_id}|${kind}|${refId}`;
      setAdoptDraft((prev) => ({ ...prev, [key]: !prev[key] }));
    },
    [],
  );

  const handleSaveAdoption = useCallback(() => {
    void run('保存采纳', async () => {
      if (!detail) return;
      const refs: SynthesisAdoptedRef[] = [];
      for (const [key, on] of Object.entries(adoptDraft)) {
        if (!on) continue;
        const [view_id, kind, ref_id] = key.split('|');
        refs.push({ view_id, kind: kind as 'evidence' | 'judgment', ref_id });
      }
      const got = await adoptSynthesisRefs({
        synthesisId: detail.synthesis.synthesis_id,
        // 手上的版本号：过期草稿不能覆盖别人刚保存的采纳。
        baseRevision: detail.synthesis.revision,
        adoptedRefs: refs,
        adoptionNote: noteDraft.trim() ? noteDraft.trim() : null,
      });
      setDetail({ ...detail, synthesis: got.synthesis, adopted: got.adopted });
      await refreshList(detail.synthesis.synthesis_id);
      setNotice(
        refs.length === 0
          ? '已清空采纳（什么都没留下）。'
          : '已保存 ' + refs.length + ' 条采纳。',
      );
    });
  }, [adoptDraft, detail, noteDraft, refreshList, run]);

  const handleDelete = useCallback(() => {
    void run('删除汇总', async () => {
      if (!detail) return;
      await deleteSynthesis(detail.synthesis.synthesis_id);
      setDetail(null);
      await refreshList(null);
      setNotice('已删除这份汇总（场景、运行记录、知识都没有动）。');
    });
  }, [detail, refreshList, run]);

  const adoptCount = Object.values(adoptDraft).filter(Boolean).length;
  const availableViewCount = detail
    ? detail.synthesis.views.filter((v) => v.unavailable_reason === null).length
    : 0;
  const hasCompletedRuns = selectableInstances.some(
    (instance) => (runOptions[instance.instance_id] ?? []).length > 0,
  );

  if (!initialLoaded || (selectableInstances.length > 0 && !runScanComplete)) {
    return (
      <div
        id="gp-scene-synthesis"
        data-testid="gp-syn-page"
        className="gp-synthesis-page gp-synthesis-v6"
        style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
      >
        <section className="gp-card" style={{ padding: 20 }}>
          <div className="gp-muted" style={{ fontSize: 13 }}>正在读取场景…</div>
        </section>
      </div>
    );
  }

  // 没有可匹配的场景时，协议、输入和绑定都不具备下一步；只给出真实导航入口。
  if (selectableInstances.length === 0) {
    return (
      <div
        id="gp-scene-synthesis"
        data-testid="gp-syn-page"
        className="gp-synthesis-page gp-synthesis-v6"
        style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
      >
        <section className="gp-card" style={{ padding: 24, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 12 }}>
          <h2 style={{ margin: 0, fontSize: 20, fontWeight: 500 }}>先创建长期场景</h2>
          <p data-testid="gp-syn-no-instance" className="gp-muted" style={{ margin: 0, fontSize: 13, lineHeight: 1.8 }}>
            当前没有可用于汇总的场景。先创建一个长期场景并完成运行，再回来并列查看。
          </p>
          <button
            type="button"
            className="gp-btn gp-btn-primary"
            data-testid="gp-syn-go-scenes"
            disabled={!onNavigate}
            onClick={() => {
              if (onNavigate) onNavigate('scenes');
            }}
          >
            创建长期场景
          </button>
          {errorMsg && !gateBlocked && <p data-testid="gp-syn-error" role="alert" style={{ ...mutedStyle, color: 'var(--color-accent)' }}>{errorMsg}</p>}
          {gateBlocked && <StorageGateNotice what="跨场景汇总" testId="gp-syn-needs-archive" />}
          {notice && <p data-testid="gp-syn-notice" role="status" style={{ ...mutedStyle, color: 'var(--color-ink)' }}>{notice}</p>}
        </section>
      </div>
    );
  }

  return (
    <div
      id="gp-scene-synthesis"
      data-testid="gp-syn-page"
      className="gp-synthesis-page gp-synthesis-v6"
      style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-section)' }}
    >
      <section style={cardStyle} className="gp-synthesis-v6-intro">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <h2 style={sectionTitleStyle}>{hasCompletedRuns ? '新建一份汇总' : '先完成一次场景运行'}</h2>
          <p style={{ ...mutedStyle, fontSize: 'var(--font-size-aux)', maxWidth: '66ch' }}>
            {hasCompletedRuns
              ? '选择 2–4 个场景，对照依据、判断与限制。'
              : '完成后，就能在这里对照各个场景的结果。'}
          </p>
        </div>
        {!hasCompletedRuns && (
          <button
            type="button"
            className="gp-btn gp-btn-primary gp-synthesis-v6-primary"
            data-testid="gp-syn-go-scenes"
            disabled={!onNavigate}
            onClick={() => { if (onNavigate) onNavigate('scenes'); }}
          >
            打开长期场景
          </button>
        )}
        {notice && (
          <p data-testid="gp-syn-notice" role="status" style={{ ...mutedStyle, color: 'var(--color-ink)' }}>{notice}</p>
        )}
        {errorMsg && errorAction !== '创建汇总' && !detail && (
          <p data-testid="gp-syn-error" role="alert" style={{ ...mutedStyle, color: 'var(--color-accent)' }}>{errorMsg}</p>
        )}
      </section>

      {/* ① 新建：只有存在已完成运行时才可进入协议与绑定。 */}
      {hasCompletedRuns && <section style={cardStyle} className="gp-synthesis-v6-create">
        <h3 style={sectionTitleStyle}>写下问题，选 2–4 个场景</h3>
        <p style={mutedStyle}>
          写下这一轮要弄清的问题。同样的问题加同样的场景，会打开既有那份，不会重复建。
        </p>
        <textarea
          className="gp-textarea"
          data-testid="gp-syn-question"
          value={questionText}
          maxLength={500}
          rows={2}
          placeholder="比如：我的数学建模练习到底卡在哪一步？"
          onChange={(e) => setQuestionText(e.target.value)}
        />
        {selectableInstances.length === 0 ? (
          <p data-testid="gp-syn-no-instance" style={{ ...bodyStyle, color: 'var(--color-accent)' }}>
            现在没有可选的场景。先去「场景」页创建一个长期场景并跑一次，再回来汇总。
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {selectableInstances.map((inst) => {
              const picked = pickedInstanceIds.includes(inst.instance_id);
              const full = !picked && pickedInstanceIds.length >= 4;
              return (
                <label
                  key={inst.instance_id}
                  data-testid="gp-syn-instance-option"
                  data-instance-id={inst.instance_id}
                  data-picked={picked ? 'true' : 'false'}
                  style={{ ...rowStyle, cursor: full ? 'not-allowed' : 'pointer', opacity: full ? 0.5 : 1 }}
                >
                  <input
                    type="checkbox"
                    checked={picked}
                    disabled={full}
                    onChange={() => togglePick(inst.instance_id)}
                  />
                  <span style={bodyStyle}>{inst.title || '（未命名场景）'}</span>
                  <span style={chipStyle}>{inst.phase}</span>
                </label>
              );
            })}
          </div>
        )}
        <div style={rowStyle}>
          <button
            type="button"
            className="gp-btn gp-btn-primary"
            data-testid="gp-syn-create"
            disabled={busy}
            onClick={handleCreate}
          >
            创建汇总（已选 {pickedInstanceIds.length}）
          </button>
        </div>
        {errorMsg && errorAction === '创建汇总' && (
          <p data-testid="gp-syn-error" role="alert" className="gp-v6-operation-error">{errorMsg}</p>
        )}
      </section>}

      {/* ② 列表：一条都没有且还没有可用的运行时，上面那段已经说明了下一步，这里不再重复 */}
      {(hasCompletedRuns || list.length > 0) && (
      <section style={cardStyle}>
        <h3 style={sectionTitleStyle}>已有的汇总</h3>
        {list.length === 0 ? (
          <p data-testid="gp-syn-empty" style={mutedStyle}>
            还没有任何汇总。上面选好场景创建一份。
          </p>
        ) : (
          <div data-testid="gp-syn-list" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {list.map((row) => (
              <button
                key={row.synthesis_id}
                type="button"
                data-testid="gp-syn-list-item"
                data-synthesis-id={row.synthesis_id}
                data-active={row.synthesis_id === selectedId ? 'true' : 'false'}
                onClick={() => handleSelect(row.synthesis_id)}
                style={{
                  textAlign: 'left',
                  padding: 'var(--spacing-sm)',
                  borderRadius: 'var(--radius-card)',
                  border: '1px solid ' + (row.synthesis_id === selectedId ? 'var(--color-accent)' : 'var(--color-divider)'),
                  background: 'transparent',
                  cursor: 'pointer',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                }}
              >
                <span style={bodyStyle}>{row.question_text}</span>
                <span style={mutedStyle}>
                  {row.instance_count} 个场景 · {row.view_count} 个有视角 · 采纳 {row.adopted_count} 条 ·
                  刷新于 {formatMoment(row.refreshed_at)}
                </span>
              </button>
            ))}
          </div>
        )}
      </section>
      )}

      {/* ③ 详情：视角卡 + 张力 + 采纳 */}
      {detail && (
        <>
          <section style={cardStyle}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <h3 style={sectionTitleStyle}>{detail.synthesis.question_text}</h3>
              <p style={mutedStyle}>
                {detail.synthesis.instance_ids.length} 个场景 · {availableViewCount} 个有可用视角 ·
                版本 {detail.synthesis.revision} · 刷新于 {formatMoment(detail.synthesis.refreshed_at)}
              </p>
            </div>
            <div style={rowStyle}>
              <button
                type="button"
                className="gp-btn"
                data-testid="gp-syn-refresh"
                disabled={busy}
                onClick={handleRefresh}
              >
                刷新视角
              </button>
              <button
                type="button"
                className="gp-btn"
                data-testid="gp-syn-delete"
                disabled={busy}
                onClick={handleDelete}
              >
                删除这份汇总
              </button>
            </div>
            {errorMsg && errorAction !== '创建汇总' && errorAction !== '保存采纳' && (
              <p data-testid="gp-syn-error" role="alert" className="gp-v6-operation-error">{errorMsg}</p>
            )}
          </section>

          <section className="gp-syn-save-bar" data-testid="gp-syn-save-bar" aria-label="保存本次采纳">
            <div className="gp-syn-save-count">
              <strong>已选 {adoptCount} 条</strong>
              <span>{notice || '选择证据或判断；保存只记录你的采纳，不改写场景。'}</span>
            </div>
            <textarea
              className="gp-textarea"
              data-testid="gp-syn-note"
              value={noteDraft}
              maxLength={2000}
              rows={1}
              aria-label="采纳备注"
              placeholder="写一句你为什么留下这几条（可空）"
              onChange={(e) => setNoteDraft(e.target.value)}
            />
            {errorMsg && errorAction === '保存采纳' && (
              <p data-testid="gp-syn-error" role="alert" className="gp-v6-operation-error">{errorMsg}</p>
            )}
            <button
              type="button"
              className="gp-btn gp-btn-primary"
              data-testid="gp-syn-adopt-save"
              disabled={busy}
              onClick={handleSaveAdoption}
            >
              {busy ? '保存中…' : '保存采纳'}
            </button>
          </section>

          <section style={cardStyle} className="gp-synthesis-v6-views-section">
            <h3 style={sectionTitleStyle}>各场景怎么说</h3>
            {detail.synthesis.views.length === 0 ? (
              <p data-testid="gp-syn-views-empty" style={mutedStyle}>
                还没有取到任何视角。点上面的「刷新视角」。
              </p>
            ) : (
              <div
                data-testid="gp-syn-views"
                className="gp-syn-v6-views"
                data-sand-anchor={availableViewCount >= 2 ? 'synthesis' : undefined}
                data-sand-kind={availableViewCount >= 2 ? 'lift' : undefined}
                data-sand-active={availableViewCount >= 2 ? 'true' : undefined}
              >
                {detail.synthesis.views.map((view) => {
                  const unavailable = unavailableLabel(view.unavailable_reason);
                  return (
                    <div
                      key={view.view_id}
                      data-testid="gp-syn-view"
                      data-view-id={view.view_id}
                      data-instance-id={view.instance_id}
                      data-unavailable={view.unavailable_reason ?? ''}
                      style={viewCardStyle}
                    >
                      <div style={rowStyle}>
                        <strong data-testid="gp-syn-view-title" style={bodyStyle}>
                          {viewTitle(view)}
                        </strong>
                        {view.run_status && <span style={chipStyle}>{view.run_status}</span>}
                        <span style={chipStyle}>
                          送达 {view.limitation.delivered_count} · 挡住 {view.limitation.blocked_count}
                        </span>
                      </div>
                      {unavailable ? (
                        <p
                          data-testid="gp-syn-view-unavailable"
                          style={{ ...mutedStyle, color: 'var(--color-accent)' }}
                        >
                          {UNAVAILABLE_LABEL[view.unavailable_reason as keyof typeof UNAVAILABLE_LABEL]}
                          {view.unavailable_reason === 'run_unbound'
                            ? ' —— 在下面选一次运行。'
                            : ' —— 去「场景」页跑一次再回来刷新。'}
                        </p>
                      ) : null}
                      {(runOptions[view.instance_id] ?? []).length > 0 && (
                        <label style={rowStyle} data-testid="gp-syn-run-picker" className="gp-syn-v6-run-picker">
                          <span style={mutedStyle}>选择运行：</span>
                          <select
                            data-testid="gp-syn-run-select"
                            data-instance-id={view.instance_id}
                            value={bindDraft[view.instance_id] ?? boundByInstance[view.instance_id] ?? ''}
                            disabled={busy}
                            onChange={(e) => {
                              const runId = e.target.value;
                              if (runId) handleBindRun(view.instance_id, runId);
                            }}
                            style={inputStyle}
                          >
                            <option value="">（还没指定）</option>
                            {(runOptions[view.instance_id] ?? []).map((r) => (
                              <option key={r.run_id} value={r.run_id}>
                                {formatMoment(r.started_at)} · 送达{' '}
                                {r.scope_summary?.delivered_knowledge_count ?? 0} 条
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      {unavailable ? null : (
                        <>
                          {view.evidence.length > 0 && (
                            <div
                              data-testid="gp-syn-evidence"
                              style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
                            >
                              <span style={mutedStyle}>这次运行用到的依据：</span>
                              {view.evidence.map((ev) => {
                                const live = ev.state === 'live';
                                return (
                                  <label
                                    key={ev.object_id}
                                    data-testid="gp-syn-evidence-item"
                                    data-object-id={ev.object_id}
                                    data-state={ev.state}
                                    style={{ ...rowStyle, cursor: live ? 'pointer' : 'not-allowed', opacity: live ? 1 : 0.6 }}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={!!adoptDraft[`${view.view_id}|evidence|${ev.object_id}`]}
                                      disabled={!live}
                                      onChange={() => handleToggleAdopt(view, 'evidence', ev.object_id, live)}
                                    />
                                    <span style={bodyStyle}>{ev.title || '（标题不可用）'}</span>
                                    {!live && (
                                      <span style={{ ...mutedStyle, color: 'var(--color-accent)' }}>
                                        {invalidLabel(ev.invalid_reason) ?? '已失效'}
                                      </span>
                                    )}
                                  </label>
                                );
                              })}
                            </div>
                          )}
                          {view.judgment.length > 0 && (
                            <div
                              data-testid="gp-syn-judgment"
                              style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
                            >
                              <span style={mutedStyle}>这次运行留下的判断：</span>
                              {view.judgment.map((j) => {
                                const live = j.state === 'live';
                                return (
                                  <label
                                    key={j.candidate_id}
                                    data-testid="gp-syn-judgment-item"
                                    data-candidate-id={j.candidate_id}
                                    data-state={j.state}
                                    style={{
                                      ...rowStyle,
                                      alignItems: 'flex-start',
                                      cursor: live ? 'pointer' : 'not-allowed',
                                      opacity: live ? 1 : 0.6,
                                    }}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={!!adoptDraft[`${view.view_id}|judgment|${j.candidate_id}`]}
                                      disabled={!live}
                                      onChange={() => handleToggleAdopt(view, 'judgment', j.candidate_id, live)}
                                    />
                                    <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                      <span style={bodyStyle}>{j.title}</span>
                                      {live ? (
                                        <span style={mutedStyle}>{j.summary_excerpt}</span>
                                      ) : (
                                        <span style={{ ...mutedStyle, color: 'var(--color-accent)' }}>
                                          {invalidLabel(j.invalid_reason) ?? '已失效'}
                                          —— 出处都不可用，摘要不再展示。
                                        </span>
                                      )}
                                    </span>
                                  </label>
                                );
                              })}
                            </div>
                          )}
                          {view.evidence.length === 0 && view.judgment.length === 0 && (
                            <p data-testid="gp-syn-view-bare" style={mutedStyle}>
                              这次运行没有留下可回看的判断与依据（或已过重启、内存记录不再可读）。
                            </p>
                          )}
                          <p data-testid="gp-syn-limitation" style={mutedStyle}>
                            限制：送达 {view.limitation.delivered_count} 条 · 挡住{' '}
                            {view.limitation.blocked_count} 条 · 能力{' '}
                            {view.limitation.invoked_capability_ids.length > 0
                              ? view.limitation.invoked_capability_ids.join('、')
                              : '无外部调用'}
                            {view.limitation.error_code ? ' · 错误 ' + view.limitation.error_code : ''}
                          </p>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {detail.synthesis.question_id || detail.synthesis.instance_ids.length > 0 ? (
            <section style={cardStyle}>
              <CrossScenePlanBoard
                synthesisId={detail.synthesis.synthesis_id}
                onChanged={() => {
                  if (selectedId) void handleSelect(selectedId);
                }}
              />
            </section>
          ) : null}

          {detail.tensions.length > 0 && (
            <section style={cardStyle}>
              <h3 style={sectionTitleStyle}>④ 它们之间的张力（只并列，不排序）</h3>
              <div
                data-testid="gp-syn-tensions"
                style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
              >
                {detail.tensions.map((t, idx) => (
                  <div
                    key={t.kind + ':' + idx}
                    data-testid="gp-syn-tension"
                    data-kind={t.kind}
                    style={{ display: 'flex', flexDirection: 'column', gap: 2 }}
                  >
                    <span style={bodyStyle}>{TENSION_LABEL[t.kind]}</span>
                    <span style={mutedStyle}>{TENSION_HINT[t.kind]}</span>
                    {t.summary && <span style={mutedStyle}>{t.summary}</span>}
                  </div>
                ))}
              </div>
            </section>
          )}

          <section style={cardStyle}>
            <h3 style={sectionTitleStyle}>⑤ 你要留下哪几条（采纳）</h3>
            <p style={mutedStyle}>
              上面勾过的条目会出现在这里。采纳只是记下「你选了这条」，不复制正文、不改场景、
              也不写问题枝条。失效的条目不能采纳；已经采纳但后来失效的会留在下面并标「已失效」。
            </p>
            {detail.adopted.length === 0 ? (
              <p data-testid="gp-syn-adopted-empty" style={mutedStyle}>
                还没有采纳任何条目。
              </p>
            ) : (
              <div
                data-testid="gp-syn-adopted"
                style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
              >
                {detail.adopted.map((ref) => {
                  const live = ref.state === 'live';
                  return (
                    <div
                      key={adoptedKey(ref)}
                      data-testid="gp-syn-adopted-item"
                      data-state={ref.state}
                      style={rowStyle}
                    >
                      <span style={bodyStyle}>{adoptedRefLabel(ref)}</span>
                      {!live && (
                        <span style={{ ...mutedStyle, color: 'var(--color-accent)' }}>
                          已失效：{invalidLabel(ref.invalid_reason) ?? '来源不可用'}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

          </section>
        </>
      )}
    </div>
  );
}
