/**
 * page-field.ts - 2D particle field for the work surfaces (not 此刻 / 成长).
 *
 * Ported 1:1 from the design 校样 `时之环-全界面动态校样.html` (2D canvas, N=4400,
 * seed 53, per-page field math, same jitter and colour rules) so the in-product
 * background matches the delivered mock instead of inventing a new look.
 *
 * Contract:
 *   const field = createPageField(canvas, { form: 'workspace' });
 *   field.setForm('knowledge');   // blended morph, 1.1s
 *   field.setDark(true);          // repaint with dark palette
 *   field.setReduced(true);       // static frame, no rAF ticking
 *   field.destroy();
 */

export type PageFieldForm =
  | 'now'
  | 'workspace'
  | 'workbench'
  | 'scenes'
  | 'synthesis'
  | 'knowledge'
  | 'growth'
  | 'evidence'
  | 'profile'
  | 'chat'
  | 'skills';

/* 校样 pages[] 下标：0 此刻 1 工作空间 2 临时工作台 3 长期场景 4 跨场景汇总
 * 5 知识 6 成长 7 能力证据 8 我的 9 对话 10 工具能力 */
const CASE: Record<PageFieldForm, number> = {
  now: 0,
  workspace: 1,
  workbench: 2,
  scenes: 3,
  synthesis: 4,
  knowledge: 5,
  growth: 6,
  evidence: 7,
  profile: 8,
  chat: 9,
  skills: 10,
};

const TAU = Math.PI * 2;

export interface PageFieldOptions {
  form: PageFieldForm;
  dark?: boolean;
  reduced?: boolean;
  count?: number;
}

export interface PageFieldHandle {
  setForm: (form: PageFieldForm) => void;
  setDark: (dark: boolean) => void;
  setReduced: (reduced: boolean) => void;
  setPaused: (paused: boolean) => void;
  destroy: () => void;
}

interface Pt {
  u: number;
  v: number;
  q: number;
  z: number;
  x: number;
  y: number;
  a: number;
  b: number;
}

export function createPageField(canvas: HTMLCanvasElement, opts: PageFieldOptions): PageFieldHandle {
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { setForm() {}, setDark() {}, setReduced() {}, setPaused() {}, destroy() {} };
  }
  const ctx2d: CanvasRenderingContext2D = ctx;

  let seed = 53;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

  const n = opts.count ?? 6000;
  const ps: Pt[] = Array.from({ length: n }, () => ({
    u: rand(),
    v: rand(),
    q: rand(),
    z: rand() + rand() + rand() - 1.5,
    x: 0,
    y: 0,
    a: 0,
    b: 0,
  }));

  let page = CASE[opts.form] ?? 1;
  let dark = opts.dark === true;
  let reduced = opts.reduced === true;
  let paused = false;
  let tm = 0;
  let last = performance.now();
  let morphT0 = Number.NEGATIVE_INFINITY;
  let w = 1;
  let h = 1;
  let raf = 0;
  let destroyed = false;
  let seeded = false;


  /** 软片精灵：把实心小方块换成径向渐隐圆斑，粒子云才有体积而不是噪点。 */
  function makeSprite(rgb: string) {
    const c = document.createElement('canvas');
    c.width = 32;
    c.height = 32;
    const g = c.getContext('2d');
    if (g) {
      const grd = g.createRadialGradient(16, 16, 0, 16, 16, 16);
      grd.addColorStop(0, 'rgba(' + rgb + ',1)');
      grd.addColorStop(0.45, 'rgba(' + rgb + ',.55)');
      grd.addColorStop(1, 'rgba(' + rgb + ',0)');
      g.fillStyle = grd;
      g.fillRect(0, 0, 32, 32);
    }
    return c;
  }
  let spriteInk = makeSprite(dark ? '222,216,185' : '69,87,75');
  let spriteHot = makeSprite(dark ? '255,200,154' : '170,82,53');

  function paint() {
    if (!ctx2d) return;
    ctx2d.clearRect(0, 0, w, h);
    const K = Math.min(w * 0.39, h * 0.35);
    const morph = Math.min(1, Math.max(0, (performance.now() - morphT0) / 1000));
    const s = morph * morph * (3 - 2 * morph);
    const t = tm * 0.13;
    for (const p of ps) {
      const u = p.u;
      const v = p.v;
      const z = p.z;
      const q = p.q;
      const ph = TAU * u;
      let x = u * w;
      let y = h * 0.69;
      let alpha = 0.28;
      switch (page) {
        case 0: {
          const g = (u - 0.5) * 2;
          const r = Math.abs(g) * (0.18 + v * 0.82);
          x = w * 0.5 + K * r * Math.cos(q * TAU) * 0.52;
          y = h * 0.54 + g * K * 0.87;
          if (q < 0.055) {
            x = w * 0.5 + z * 2;
            y = h * 0.54 + ((v + tm * 0.16) % 1) * K * 0.58;
          }
          break;
        }
        case 6: {
          const an = ph + t * 0.14;
          const spread = 0.012 + 0.062 * Math.pow(0.5 - 0.5 * Math.cos((tm * TAU) / 14), 3);
          x = w * 0.5 + K * (1.08 * Math.sin(an) + z * spread);
          y = h * 0.56 + K * (0.44 * Math.sin(2 * an) + z * 0.11 * Math.cos(an * 0.5) + Math.sin(an + t) * spread);
          break;
        }
        case 1:
          y = h * (0.66 + 0.09 * Math.sin(u * 5 + t * 0.12) + (0.022 + 0.16 * Math.abs(u - 0.6)) * z);
          break;
        case 2:
          x = w * (0.1 + 0.85 * u);
          y = h * (0.81 - 0.24 * u + 0.015 * Math.sin(6 * u + t) + z * (0.014 + 0.045 * (1 - u)));
          break;
        case 3:
          y = h * (0.77 - 0.105 * u + 0.055 * Math.cos(u * 5 + t * 0.1) + Math.floor(v * 4) * 0.009 + z * 0.025);
          alpha *= 1.35 - u;
          break;
        case 4:
          y = h * (0.69 + (v > 0.5 ? 0.11 : -0.035) + 0.027 * Math.sin(5 * u + t * 0.15) + z * 0.019);
          break;
        case 5:
          y = h * (0.7 + 0.053 * Math.cos(u * 7) + 0.014 * Math.floor(v * 5) + 0.009 * z + 0.015 * Math.sin(4 * u + t * 0.1));
          break;
        case 7:
          x = w * (0.12 + 0.76 * u);
          y = h * (0.74 + 0.023 * z + 0.06 * Math.floor(q * 2));
          alpha *= Math.pow(Math.sin(4 * Math.PI * u), 4);
          break;
        case 8:
          x = w * (0.17 + 0.7 * u);
          y = h * (0.76 - 0.025 * Math.sin(Math.PI * u) + 0.022 * z);
          alpha *= Math.pow(Math.sin(Math.PI * u), 2);
          break;
        case 9:
          y = h * (0.86 + 0.03 * z);
          alpha *= 0.28 * Math.pow(Math.sin(Math.PI * u), 2);
          break;
        default:
          x = w * (0.16 + 0.72 * u);
          y = h * (0.78 + 0.013 * z + 0.025 * Math.floor(3 * v));
          alpha *= Math.pow(Math.sin(5 * Math.PI * u), 2);
          break;
      }
      x += Math.sin(TAU * q + t) * 1.2;
      y += Math.cos(ph + t) * 0.8;
      if (!seeded) {
        p.a = x;
        p.b = y;
        p.x = x;
        p.y = y;
        continue;
      }
      p.x = s * x + (1 - s) * p.a;
      p.y = s * y + (1 - s) * p.b;
      const env = 0.10 + 0.90 * Math.pow(Math.sin(Math.PI * u), 1.1);
      const strand = 0.35 + 0.65 * Math.pow(0.5 + 0.5 * Math.sin(u * 11 + v * 7 + t * 0.35), 1.5);
      ctx2d.globalAlpha = Math.min(0.34, alpha * (0.35 + v * 0.75) * env * strand * (0.35 + 0.65 * s));
      const rad = 1.3 + q * 3.8;
      ctx2d.drawImage(q < 0.045 ? spriteHot : spriteInk, p.x - rad, p.y - rad, rad * 2, rad * 2);
    }
    ctx2d.globalAlpha = 1;
    seeded = true;
  }

  function resize() {
    const r = canvas.getBoundingClientRect();
    const k = Math.min(window.devicePixelRatio || 1, 2);
    w = Math.max(1, r.width);
    h = Math.max(1, r.height);
    canvas.width = Math.round(w * k);
    canvas.height = Math.round(h * k);
    ctx2d.setTransform(k, 0, 0, k, 0, 0);
    paint();
  }

  function tick(now: number) {
    if (destroyed) return;
    const d = Math.min(0.06, (now - last) / 1000);
    last = now;
    if (!paused && !reduced && !document.hidden) {
      tm += d;

      paint();
    }
    raf = requestAnimationFrame(tick);
  }

  const ro = new ResizeObserver(resize);
  ro.observe(canvas);

  const onVis = () => {
    if (!document.hidden && !reduced) last = performance.now();
  };
  document.addEventListener('visibilitychange', onVis);

  const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
  const onMq = () => {
    if (mq.matches) {
      reduced = true;
      morphT0 = Number.NEGATIVE_INFINITY;
      paint();
    }
  };
  mq.addEventListener('change', onMq);

  resize();
  if (reduced) {
    morphT0 = Number.NEGATIVE_INFINITY;
    paint();
  } else {
    raf = requestAnimationFrame(tick);
  }

  return {
    setForm(form) {
      ps.forEach((p) => {
        p.a = p.x;
        p.b = p.y;
      });
      page = CASE[form] ?? 1;
      morphT0 = reduced ? Number.NEGATIVE_INFINITY : performance.now();
      paint();
    },
    setDark(next) {
      if (next === dark) return;
      dark = next;
      spriteInk = makeSprite(dark ? '222,216,185' : '69,87,75');
      spriteHot = makeSprite(dark ? '255,200,154' : '170,82,53');
      paint();
    },
    setReduced(next) {
      reduced = next;
      if (next) {
        morphT0 = Number.NEGATIVE_INFINITY;
        paint();
      } else {
        last = performance.now();
      }
    },
    setPaused(next) {
      paused = next;
      if (!next) last = performance.now();
    },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      mq.removeEventListener('change', onMq);
    },
  };
}
