import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  acknowledgeSceneReminders,
  describeReminderCadence,
  effectiveReminderCadence,
  getSceneReminderPref,
  markSceneReminderDelivered,
  scanSceneReminders,
  skipSceneReminder,
  snoozeSceneReminder,
  type SceneReminderScan,
} from '../lib/scene-reminders';
import { describeCadence, listSceneInstances, type SceneInstance } from '../lib/scene-instances';

const EMPTY_SCAN: SceneReminderScan = { due: [], upcoming: [], missed_total: 0, missed_titles: [] };

/**
 * 到点那行要显示「实际生效的节奏」：本机覆盖成每月/每 N 天时，不能还写场景自身的「每天提醒」。
 */
function cadenceText(instance: SceneInstance): string {
  const cadence = effectiveReminderCadence(instance, getSceneReminderPref(instance.instance_id));
  return cadence ? describeReminderCadence(cadence) : describeCadence(instance.cadence);
}

function timeText(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function localZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '本地时间';
  } catch {
    return '本地时间';
  }
}

/**
 * 首页的「场景提醒」轻提示。
 *
 * 只在真有待到点或下一次提醒时出现，不占常驻版面；点「去场景」定位到实例与本期任务。
 * 应用关闭期间没有系统级调度，打开时用一条汇总补上错过的周期（不重复刷屏）。
 */
export function SceneReminderCard({ onOpenScene }: { onOpenScene?: (instanceId: string) => void }) {
  const [scan, setScan] = useState<SceneReminderScan>(EMPTY_SCAN);
  const [missed, setMissed] = useState<{ total: number; titles: string[] } | null>(null);
  const [tick, setTick] = useState(0);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const rows = await listSceneInstances();
      const next = scanSceneReminders(rows, new Date());
      setScan(next);
      if (next.missed_total > 1) {
        setMissed({ total: next.missed_total, titles: next.missed_titles });
        acknowledgeSceneReminders(rows, new Date());
      } else if (next.missed_total === 1) {
        acknowledgeSceneReminders(rows, new Date());
      }
    } catch {
      // 场景读不到时保持安静：提醒不是主链，不阻塞此刻页。
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, tick]);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), 60_000);
    const onFocus = () => setTick((value) => value + 1);
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'gp:scene-reminders-v1') setTick((value) => value + 1);
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('storage', onStorage);
    window.addEventListener('gp:scene-reminders-changed', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('gp:scene-reminders-changed', onFocus);
    };
  }, []);

  const upcoming = useMemo(() => scan.upcoming.slice(0, 3), [scan.upcoming]);
  const hasAnything = scan.due.length > 0 || upcoming.length > 0 || !!missed;
  if (!hasAnything) return null;

  function openScene(id: string) {
    onOpenScene?.(id);
  }

  function handleSnooze(instance: SceneInstance, period: string) {
    void period;
    const until = new Date(Date.now() + 60 * 60 * 1000);
    if (!snoozeSceneReminder(instance.instance_id, until)) {
      setNote('本机保存失败，稍后设置没有写下。');
      return;
    }
    setNote('一小时后再说。');
    setTick((value) => value + 1);
  }

  function handleOpen(instance: SceneInstance, period: string) {
    markSceneReminderDelivered(instance.instance_id, period);
    openScene(instance.instance_id);
  }

  function handleSkip(instance: SceneInstance, period: string) {
    if (!skipSceneReminder(instance.instance_id, period)) {
      setNote('本机保存失败，这次跳过没有写下。');
      return;
    }
    setNote('这次先跳过。');
    setTick((value) => value + 1);
  }

  return (
    <section className="gp-card gp-scene-reminders" aria-label="场景提醒" data-testid="gp-scene-reminders">
      <div className="gp-scene-reminders-head">
        <span className="gp-scene-reminders-title">场景提醒</span>
        <span className="gp-scene-reminders-zone">{localZone()}</span>
      </div>

      {missed && (
        <div className="gp-scene-reminders-missed" data-testid="gp-scene-reminder-missed">
          你离开的这段时间里有 {missed.total} 次场景提醒没赶上（{missed.titles.slice(0, 2).join('、')}
          {missed.titles.length > 2 ? ' 等' : ''}）。应用关闭时没有后台提醒，这次一并补上。
        </div>
      )}

      {scan.due.length > 0 && (
        <ul className="gp-scene-reminders-list" data-testid="gp-scene-reminder-due">
          {scan.due.map(({ instance, period, scheduled_at }) => (
            <li key={instance.instance_id} data-instance-id={instance.instance_id}>
              <div className="gp-scene-reminders-copy">
                <strong>{instance.title}</strong>
                <span>
                  {cadenceText(instance)} · 原定 {timeText(scheduled_at)}
                </span>
              </div>
              <div className="gp-scene-reminders-actions">
                <button type="button" className="gp-btn-primary" data-testid="gp-scene-reminder-open" onClick={() => handleOpen(instance, period)}>
                  去场景
                </button>
                <button type="button" className="gp-btn-secondary" data-testid="gp-scene-reminder-snooze" onClick={() => handleSnooze(instance, period)}>
                  一小时后
                </button>
                <button type="button" className="gp-btn-ghost" data-testid="gp-scene-reminder-skip" onClick={() => handleSkip(instance, period)}>
                  跳过这次
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {upcoming.length > 0 && (
        <ul className="gp-scene-reminders-upcoming" data-testid="gp-scene-reminder-upcoming">
          {upcoming.map(({ instance, at }) => (
            <li key={instance.instance_id} data-instance-id={instance.instance_id}>
              下次提醒：{timeText(at)} · {instance.title}
            </li>
          ))}
        </ul>
      )}

      {note && (
        <p className="gp-scene-reminders-note" role="status">
          {note}
        </p>
      )}

      <p className="gp-scene-reminders-foot">
        同一场景同一周期只提醒一次；提醒不会自动调用模型、读取资料或创建行动。
      </p>
    </section>
  );
}
