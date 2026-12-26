// 擦除收敛的宿主：整个应用挂一次，跟着正式擦除把本机排期覆盖层收敛掉。
// 不渲染任何界面——收敛是数据纪律，不应变成需要用户点击的提示。

import { useEffect, useRef } from 'react';
import {
  LOCAL_ERASURE_CONVERGE_EVENT,
  captureErasureTargets,
  convergeLocalErasure,
  readLocalErasureTargets,
  type ErasureTargetSource,
} from '../lib/local-erasure';

interface ErasureRequestsApi {
  erasureRequests?: () => Promise<{ ok: boolean; requests?: ErasureTargetSource[]; code?: string; message?: string }>;
}

function erasureApi(): ErasureRequestsApi | undefined {
  return (window as unknown as { electronAPI?: { gpData?: ErasureRequestsApi } }).electronAPI?.gpData;
}

/** 有请求还停在执行前/执行中时加快轮询；平时放慢，避免频繁全量读。 */
const ACTIVE_MS = 1500;
const IDLE_MS = 4000;

export function LocalErasureConverge() {
  const timer = useRef<number | null>(null);
  const running = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;

    const clear = () => {
      if (timer.current != null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
    };

    const schedule = (ms: number) => {
      clear();
      if (!mounted.current) return;
      timer.current = window.setTimeout(() => { void run(); }, ms);
    };

    const hasPending = (requests: ErasureTargetSource[]) => {
      const byId = new Map(requests.map((r) => [r.id, r]));
      return readLocalErasureTargets().some((t) => {
        const req = byId.get(t.request_id);
        return !!req && (req.request_status === 'recorded' || req.request_status === 'processing');
      });
    };

    const run = async () => {
      if (!mounted.current || running.current) return;
      const api = erasureApi();
      if (!api?.erasureRequests) {
        // 浏览器模式没有擦除执行面：不做任何猜测性清理。
        schedule(IDLE_MS);
        return;
      }
      running.current = true;
      try {
        const res = await api.erasureRequests();
        if (!mounted.current) return;
        // 读失败一律不动：宁可下一轮再试，也不误删仍然有效的本机排期。
        if (!res?.ok || !Array.isArray(res.requests)) {
          schedule(IDLE_MS);
          return;
        }
        captureErasureTargets(res.requests);
        const outcome = convergeLocalErasure(res.requests);
        schedule(outcome.deferred.length ? ACTIVE_MS : (hasPending(res.requests) ? ACTIVE_MS : IDLE_MS));
      } catch {
        schedule(IDLE_MS);
      } finally {
        running.current = false;
      }
    };

    const kick = () => { void run(); };

    void run();
    window.addEventListener(LOCAL_ERASURE_CONVERGE_EVENT, kick);
    window.addEventListener('focus', kick);
    document.addEventListener('visibilitychange', kick);

    return () => {
      mounted.current = false;
      clear();
      window.removeEventListener(LOCAL_ERASURE_CONVERGE_EVENT, kick);
      window.removeEventListener('focus', kick);
      document.removeEventListener('visibilitychange', kick);
    };
  }, []);

  return null;
}