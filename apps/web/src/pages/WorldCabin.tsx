import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  sceneWorldPreview,
  sceneWorldStart,
  sceneStatus,
  sceneDecide,
  sceneCancel,
  sceneExit,
  sceneHandoffRequest,
  DataCommandError,
} from '../lib/data-command';
import type { SceneWorldPreviewView, SceneRunView, SceneReceiptView, SceneHandoffRequestResult } from '../lib/data-command';

/**
 * M5C 世界视野舱（WorldCabin）：联网、只读、带出处的外部信号连接器场景。
 * 边界：首页不自动联网；用户主动进入并选择时间范围后才产生一次预览与一次真实读取；
 * 不做后台轮询/自动刷新/推送；候选仅"稍后深入/这次忽略"，不自动创建行动或知识目标。
 */

const cardStyle: React.CSSProperties = {
  border: '1px solid var(--color-divider)',
  borderRadius: 12,
  padding: 'var(--spacing-lg)',
  background: 'var(--color-paper)',
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-sm)',
};

const tagStyle: React.CSSProperties = {
  display: 'inline-block',
  fontSize: 11,
  padding: '1px 8px',
  borderRadius: 999,
  border: '1px solid var(--color-accent)',
  color: 'var(--color-accent)',
  alignSelf: 'flex-start',
};

const buttonStyle: React.CSSProperties = {
  alignSelf: 'flex-start',
  cursor: 'pointer',
};

const FRESHNESS_LABEL: Record<string, string> = {
  fresh: '24 小时内',
  recent: '近 7 天',
  stale: '更早（不展示）',
};

const SOURCE_KIND_LABEL: Record<string, string> = {
  news: '新闻',
  research: '研究',
  social: '社区讨论',
  aggregator: '聚合',
  official: '官方',
};

const STATEMENT_KIND_LABEL: Record<string, string> = {
  factual_report: '事实报道',
  opinion: '观点',
  analysis: '分析',
  system_inference: '系统推断',
};

function isWorldRunActive(status: string | undefined): boolean {
  return status === 'running' || status === 'starting';
}

export default function WorldCabin({ onEnterLearningRoom }: { onEnterLearningRoom?: (ticket: SceneHandoffRequestResult) => void } = {}) {
  const [entered, setEntered] = useState(false);
  const [timeWindow, setTimeWindow] = useState<'24h' | '7d'>('24h');
  const [preview, setPreview] = useState<SceneWorldPreviewView | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [run, setRun] = useState<SceneRunView | null>(null);
  const [receipt, setReceipt] = useState<SceneReceiptView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);

  const runId = run?.run_id ?? null;
  const runStatus = run?.status;

  // 仅在场景运行期间轮询状态（展示进度用）；退出/完成后停止，绝不做后台常驻轮询。
  useEffect(() => {
    if (!runId || !isWorldRunActive(runStatus)) return;
    pollRef.current = window.setInterval(() => {
      sceneStatus({ run_id: runId })
        .then((next) => setRun(next))
        .catch(() => {
          /* 状态查询失败不打断场景，等下一轮 */
        });
    }, 500);
    return () => {
      if (pollRef.current !== null) {
        window.clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [runId, runStatus]);

  const loadPreview = useCallback(async (window_: '24h' | '7d') => {
    setPreviewLoading(true);
    setError(null);
    try {
      const next = await sceneWorldPreview({ scene_id: 'world-cabin', time_window: window_ });
      setPreview(next);
    } catch (err) {
      setPreview(null);
      setError(err instanceof DataCommandError ? `预览失败：${err.message}` : '预览失败：场景命令失败');
    } finally {
      setPreviewLoading(false);
    }
  }, []);

  const enterScene = useCallback(() => {
    setEntered(true);
    setError(null);
    void loadPreview(timeWindow);
  }, [loadPreview, timeWindow]);

  const pickWindow = useCallback(
    (window_: '24h' | '7d') => {
      setTimeWindow(window_);
      void loadPreview(window_);
    },
    [loadPreview],
  );

  const startRun = useCallback(async () => {
    if (!preview || busy) return;
    setBusy(true);
    setError(null);
    try {
      const started = await sceneWorldStart({
        scene_id: 'world-cabin',
        time_window: timeWindow,
        expected_commitment: preview.world.selection_commitment,
        expected_generation: preview.generation,
        expected_topic: preview.world.topic,
        expected_time_window: timeWindow,
        expected_domains: preview.world.domains,
      });
      // start 返回的是精简回执；立即拉取完整运行视图（候选/裁决/证据）
      setRun(await sceneStatus({ run_id: started.run_id }));
    } catch (err) {
      setError(err instanceof DataCommandError ? `启动失败：${err.message}` : '启动失败：场景命令失败');
    } finally {
      setBusy(false);
    }
  }, [preview, busy, timeWindow]);

  const decide = useCallback(
    async (candidateId: string, decision: 'accept' | 'reject') => {
      if (!run) return;
      try {
        const next = await sceneDecide({ run_id: run.run_id, candidate_id: candidateId, decision });
        setRun(next);
      } catch (err) {
        setError(err instanceof DataCommandError ? `裁决失败：${err.message}` : '裁决失败：场景命令失败');
      }
    },
    [run],
  );

  // M5D 确认一：选择一条信号 → 裁决 accept（唯一权威接受路径）→ 签发一次性跨场景交接票据。
  // closeout P0-7：签票不再自带"接受"语义——必须先 SceneDecide(accept) 才允许交接；
  // 未消费票据在场景退出时自动撤销并回滚候选状态。
  const enterLearning = useCallback(
    async (candidateId: string) => {
      if (!run || !onEnterLearningRoom) return;
      setError(null);
      try {
        await sceneDecide({ run_id: run.run_id, candidate_id: candidateId, decision: 'accept' });
        const ticket = await sceneHandoffRequest({ scene_id: 'world-cabin', run_id: run.run_id, candidate_id: candidateId });
        try { setRun(await sceneStatus({ run_id: run.run_id })); } catch { /* 刷新失败不阻断交接 */ }
        onEnterLearningRoom(ticket);
      } catch (err) {
        setError(err instanceof DataCommandError ? `交接失败：${err.message}` : '交接失败：场景命令失败');
      }
    },
    [run, onEnterLearningRoom],
  );

  const cancelRun = useCallback(async () => {
    if (!run) return;
    try {
      const next = await sceneCancel({ run_id: run.run_id });
      setRun(next);
    } catch (err) {
      setError(err instanceof DataCommandError ? `取消失败：${err.message}` : '取消失败：场景命令失败');
    }
  }, [run]);

  const exitScene = useCallback(async () => {
    if (!run) return;
    try {
      const result = await sceneExit({ run_id: run.run_id });
      setReceipt(result.receipt);
      setRun(null);
    } catch (err) {
      setError(err instanceof DataCommandError ? `退出失败：${err.message}` : '退出失败：场景命令失败');
    }
  }, [run]);

  const world = preview?.world ?? null;

  return (
    <section id="gp-world-cabin" data-m5c="cabin" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-lg)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 'var(--spacing-md)', flexWrap: 'wrap' }}>
        <div>
          <h2 style={{ margin: 0 }}>世界视野舱（M5C 原型）</h2>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--color-text-secondary)' }}>
            固定主题「AI 与技术变化」 · 只读外部信号 · 每条带出处与新鲜度 · 数据不入长期记忆
          </p>
        </div>
        {!entered ? (
          <button type="button" data-m5c="enter-scene" style={buttonStyle} onClick={enterScene}>
            进入世界舱
          </button>
        ) : (
          <span data-m5c="entered-tag" style={tagStyle}>
            已进入 · 未开始联网
          </span>
        )}
      </div>

      {error ? (
        <div data-m5c="error" style={{ border: '1px solid var(--color-danger, #c0392b)', borderRadius: 8, padding: '8px 12px', fontSize: 13 }}>
          ⚠ {error}
        </div>
      ) : null}

      {entered ? (
        <section data-m5c="time-window" style={cardStyle}>
          <strong>1 · 选择回看范围</strong>
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
            {(['24h', '7d'] as const).map((window_) => (
              <button
                key={window_}
                type="button"
                data-m5c={`window-${window_}`}
                style={{ ...buttonStyle, fontWeight: timeWindow === window_ ? 700 : 400 }}
                onClick={() => pickWindow(window_)}
              >
                {window_ === '24h' ? '最近 24 小时' : '最近 7 天'}
              </button>
            ))}
          </div>
          <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
            选择后立即生成本地预览（不联网）；确认开始才会真实读取。
          </span>
        </section>
      ) : null}

      {entered && world ? (
        <section data-m5c="preview" data-m5c-preview-commitment={world.selection_commitment} style={cardStyle}>
          <strong>2 · 联网范围预览（尚未联网）</strong>
          <div style={{ fontSize: 13, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span data-m5c="preview-topic">主题：{world.topic}</span>
            <span data-m5c="preview-domains">将访问域名：{world.domains.join('、')}（仅 HTTPS）</span>
            <span data-m5c="preview-shape">
              请求形态：{world.request_shape.method} · {world.request_shape.param_kind} · 最多 {world.max_items} 条 · 响应上限{' '}
              {Math.round(world.request_shape.max_bytes / 1024)} KB
            </span>
            <span data-m5c="preview-credential">
              凭据：{world.requires_credentials ? '需要' : '不需要'}（{world.credential_note}）
            </span>
            <span data-m5c="preview-retention">{world.data_retention}</span>
            <span data-m5c="preview-commitment">预览承诺：{world.selection_commitment}</span>
          </div>
          <button type="button" data-m5c="start-run" style={buttonStyle} disabled={busy || previewLoading} onClick={() => void startRun()}>
            确认并开始读取
          </button>
          <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
            点击后程序会按上面的范围真实联网一次；范围变化后需要重新预览。
          </span>
        </section>
      ) : null}

      {run ? (
        <section data-m5c="run" data-m5c-run-id={run.run_id} data-m5c-run-status={run.status} style={cardStyle}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 'var(--spacing-md)', flexWrap: 'wrap' }}>
            <strong>3 · 外部信号（最多 8 条）</strong>
            <span data-m5c="run-status" style={{ fontSize: 13 }}>
              状态：{run.status}
              {run.error_code ? ` · ${run.error_code}` : ''}
            </span>
          </div>
          <ul style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {run.candidates.map((candidate) => {
              const signal = candidate.world_signal;
              const decided = run.decisions.accepted.includes(candidate.candidate_id)
                ? 'accepted'
                : run.decisions.rejected.includes(candidate.candidate_id)
                  ? 'rejected'
                  : null;
              return (
                <li key={candidate.candidate_id} data-m5c="signal" data-m5c-signal-id={candidate.candidate_id}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13 }}>{candidate.title}</strong>
                    {signal ? (
                      <>
                        <span data-m5c="signal-freshness" style={tagStyle}>
                          {FRESHNESS_LABEL[signal.freshness_state] ?? signal.freshness_state}
                        </span>
                        <span data-m5c="signal-kind" style={tagStyle}>
                          {SOURCE_KIND_LABEL[signal.source_kind] ?? signal.source_kind} ·{' '}
                          {STATEMENT_KIND_LABEL[signal.statement_kind] ?? signal.statement_kind}
                        </span>
                      </>
                    ) : null}
                    {decided ? (
                      <span data-m5c="signal-decision" style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
                        {decided === 'accepted' ? '已记入稍后深入' : '已忽略'}
                      </span>
                    ) : null}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginTop: 2 }}>
                    <span data-m5c="signal-provider">出处：{signal?.provider ?? '—'}</span>
                    {signal ? (
                      <>
                        {' · '}
                        <a data-m5c="signal-url" href={signal.original_source_url} target="_blank" rel="noreferrer">
                          原文链接
                        </a>
                        {signal.published_at ? ` · 发布于 ${signal.published_at.slice(0, 10)}` : ' · 无发布日期'}
                        {` · 采集于 ${signal.observed_at.slice(0, 10)}`}
                      </>
                    ) : null}
                  </div>
                  <p style={{ margin: '4px 0', fontSize: 13 }}>{candidate.summary}</p>
                  {!decided ? (
                    <div style={{ display: 'flex', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
                      <button type="button" data-m5c="later" style={buttonStyle} onClick={() => void decide(candidate.candidate_id, 'accept')}>
                        稍后深入
                      </button>
                      <button type="button" data-m5c="ignore" style={buttonStyle} onClick={() => void decide(candidate.candidate_id, 'reject')}>
                        这次忽略
                      </button>
                      {onEnterLearningRoom ? (
                        <button type="button" data-m5c="enter-learning" style={buttonStyle} onClick={() => void enterLearning(candidate.candidate_id)}>
                          进入互动学习室
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
            「稍后深入」只在本场景内记录兴趣，不会自动创建行动、知识目标或学习任务。
          </span>
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
            <button type="button" data-m5c="cancel-run" style={buttonStyle} onClick={() => void cancelRun()}>
              取消本次读取
            </button>
            <button type="button" data-m5c="exit-scene" style={buttonStyle} onClick={() => void exitScene()}>
              退出世界舱
            </button>
          </div>
        </section>
      ) : null}

      {receipt ? (
        <section data-m5c="receipt" data-m5c-receipt-status={receipt.status} style={cardStyle}>
          <strong>4 · SceneReceipt（这次运行的记录）</strong>
          <div data-m5c="receipt-counters" style={{ fontSize: 13, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>状态：{receipt.status}</span>
            <span>
              信号：产出 {receipt.candidates_emitted} · 稍后深入 {receipt.candidates_accepted} · 忽略 {receipt.candidates_rejected}
            </span>
            <span>
              票据：签发 {receipt.tickets_issued} · 消费 {receipt.tickets_consumed} · 撤销 {receipt.tickets_revoked}
            </span>
            <span>
              连接器：{receipt.connector_evidence ? `${receipt.connector_evidence.provider} · ${receipt.connector_evidence.endpoints.length} 个端点 · ${receipt.connector_evidence.item_count} 条原始记录` : '无'}
            </span>
            <span>临时权限已收敛：{String(receipt.temporary_permissions_revoked)}</span>
          </div>
        </section>
      ) : null}
    </section>
  );
}
