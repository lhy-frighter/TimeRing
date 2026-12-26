/**
 * HourglassHero — 此刻页主视觉挂载件（3D 层；D-05）。
 *
 * 生命周期纪律（DESIGN.md FX-01）：
 *   - 懒加载：由页面 React.lazy 引入，three/@react-three/fiber 不进首屏 chunk；
 *   - 双初始化守卫：模块级 activeOwner 令牌，StrictMode 双挂载/重复挂载时后者降级为静态海报；
 *   - document.hidden 暂停：visibilitychange 切 frameloop='never'，回前台恢复；
 *   - prefers-reduced-motion：frameloop='demand' 只渲染一帧静态；
 *   - WebGL 失败/渲染异常：ErrorBoundary 兜底为同一构图的静态粒子图，不白屏不焦虑。
 * 交互：指针漩涡与点击冲击波由外层 div 捕获（NDC 归一）经 ref 传入场景——
 * 3D 画布上不叠任何浮层 DOM（材质三分区纪律）。
 */
import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import HourglassCanvas, { type ParticleForm } from './HourglassCanvas';
import { makeGrain, vesselPoint } from './time-vessel';
import { cloudPose } from './cloud-pose';
import '../../styles/sand-v6.css';

/* 双初始化守卫：同一时刻只允许一个实例持有 3D 场景 */
let activeOwner: symbol | null = null;

function detectWebGL(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch {
    return false;
  }
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/* 渲染异常兜底：3D 出错退回静态海报，绝不白屏 */
class HeroErrorBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function StaticPoster({ form }: { form: ParticleForm }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const render = () => {
      const { width, height } = canvas.getBoundingClientRect();
      if (width < 2 || height < 2) return;
      const dpr = Math.min(window.devicePixelRatio, 1.5);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const dark = document.documentElement.classList.contains('dark');
      const scale = height / 5.5 * (form === 'now' ? .91 * Math.min(1, width / height / .86) : 1);
      let seed = 78122;
      const next = () => (seed = seed * 16807 % 2147483647) / 2147483647;
      const p = makeGrain();
      for (let i = 0; i < 11000; i++) {
        const u = next(), v = next(), q = next(), noise = next() * 2 - 1;
        if (form === 'now') vesselPoint(p, u, v, q, noise, 0, .74, 0, width / height);
        else cloudPose(p, form, u, v, q, noise, 0, width / height);
        const size = p.size * .79;
        ctx.globalAlpha = p.alpha * .86;
        ctx.fillStyle = p.heat > .65 ? '#c06336' : dark ? '#e8d4a8' : '#453f34';
        ctx.fillRect(width / 2 + p.x * scale, height / 2 - (p.y - p.z * .12) * scale, size, size);
      }
      ctx.globalAlpha = 1;
    };
    const ro = new ResizeObserver(render);
    ro.observe(canvas);
    const theme = new MutationObserver(render);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    render();
    return () => { ro.disconnect(); theme.disconnect(); };
  }, [form]);
  return <canvas ref={ref} aria-hidden="true" data-static-time-field={form} />;
}
export default function HourglassHero({
  morphTarget = 0,
  form = 'now',
  backdrop = false,
  paused: pausedProp = false,
}: {
  morphTarget?: 0 | 1;
  form?: ParticleForm;
  /* backdrop=true：绝对定位背景舞台（App 级），内容浮于其上；false：内容流内嵌舞台 */
  backdrop?: boolean;
  /* 外部暂停（如路由进入对话页时让背景沙漏停帧） */
  paused?: boolean;
}) {
  /* 双初始化守卫：第二个实例直接静态海报（不抛错、不打断页面） */
  const ownerRef = useRef(Symbol('hourglass-hero'));
  const [duplicate, setDuplicate] = useState(false);
  useEffect(() => {
    if (activeOwner !== null) {
      setDuplicate(true);
      return;
    }
    activeOwner = ownerRef.current;
    return () => {
      if (activeOwner === ownerRef.current) activeOwner = null;
    };
  }, []);

  const [webgl] = useState(detectWebGL);
  const [systemReduced, setSystemReduced] = useState(prefersReducedMotion);
  const [hidden, setHidden] = useState(false);
  /* App 的 reducedMotion 是“静态终态”偏好，不应把 Canvas 停在初始沙漏帧。 */
  const reduced = systemReduced || pausedProp;
  const paused = hidden;
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));

  /* prefers-reduced-motion 三态变化实时跟随 */
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setSystemReduced(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  /* document.hidden 暂停 rAF（FX-01 生命周期纪律） */
  useEffect(() => {
    const onVis = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  /* 深浅模式跟随 html.dark（App 切换主题时无需重挂载） */
  useEffect(() => {
    const ob = new MutationObserver(() => setDark(document.documentElement.classList.contains('dark')));
    ob.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => ob.disconnect();
  }, []);

  /* 指针/冲击波：外层 div 捕获，NDC 归一后经 ref 交给场景 */
  const stageRef = useRef<HTMLDivElement | null>(null);
  const interaction = useRef({ pointer: { x: 99, y: 99, active: false }, shock: { x: 0, y: 0, t: -9 }, now: 0 });
  useEffect(() => {
    const el = stageRef.current;
    if (!el || reduced || duplicate || !webgl) return;
    const host = el.closest<HTMLElement>(".gp-cloud-host") ?? el;
    const toNdc = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      return {
        x: ((e.clientX - r.left) / r.width) * 2 - 1,
        y: -(((e.clientY - r.top) / r.height) * 2 - 1),
      };
    };
    const onMove = (e: PointerEvent) => {
      const n = toNdc(e);
      interaction.current.pointer.x = n.x;
      interaction.current.pointer.y = n.y;
      interaction.current.pointer.active = Math.abs(n.x) <= 1 && Math.abs(n.y) <= 1;
    };
    const onLeave = () => {
      interaction.current.pointer.active = false;
      interaction.current.pointer.x = 99;
      interaction.current.pointer.y = 99;
    };
    const onDown = (e: PointerEvent) => {
      const n = toNdc(e);
      if (Math.abs(n.x) > 1 || Math.abs(n.y) > 1) return;
      interaction.current.shock.x = n.x;
      interaction.current.shock.y = n.y;
      interaction.current.shock.t = interaction.current.now;
    };
    host.addEventListener('pointermove', onMove, true);
    host.addEventListener('pointerleave', onLeave, true);
    host.addEventListener('pointerdown', onDown, true);
    return () => {
      onLeave();
      interaction.current.shock.t = -9;
      host.removeEventListener('pointermove', onMove, true);
      host.removeEventListener('pointerleave', onLeave, true);
      host.removeEventListener('pointerdown', onDown, true);
    };
  }, [reduced, duplicate, webgl]);

  const fallback = <StaticPoster form={form} />;
  const showCanvas = webgl && !duplicate;

  return (
    <div
      ref={stageRef}
      className={backdrop ? 'gp-hero-backdrop' : 'gp-hero-stage'}
      data-hourglass-hero=""
      data-particle-form={form}
      aria-hidden={backdrop ? true : undefined}
    >
      {showCanvas ? (
        <HeroErrorBoundary fallback={fallback}>
          <HourglassCanvas
            dark={dark}
            reduced={reduced}
            paused={paused}
            morphTarget={morphTarget}
            form={form}
            offsetX={0}
            interaction={interaction}
          />
        </HeroErrorBoundary>
      ) : (
        fallback
      )}
    </div>
  );
}
