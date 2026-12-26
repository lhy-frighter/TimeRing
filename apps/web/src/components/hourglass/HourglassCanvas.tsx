/** TimeRing — one continuous, reversible particle field for every page. */
import { useEffect, useMemo } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { cloudPose } from './cloud-pose';
import { ease, makeGrain, vesselPoint } from './time-vessel';
import { grainMaterial, makeShell } from './time-materials';

const COUNT = 18000;
export type ParticleForm = 'now' | 'growth' | 'workspace' | 'workbench' | 'scenes' | 'synthesis' | 'knowledge' | 'knowledge-map' | 'confirmations' | 'evidence' | 'skills' | 'profile' | 'chat';
type MorphState = 'draining' | 'split_half' | 'flipping' | 'flowing_infinity' | 'steady_or_reversed';

/* ── 令牌读取：颜色/时长单一事实来源在 tokens.css ── */
function readToken(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}
function readSeconds(name: string, fallback: number): number {
  const raw = readToken(name, '');
  const m = raw.match(/^([\d.]+)ms$/);
  if (m) return Number(m[1]) / 1000;
  const s = parseFloat(raw);
  return Number.isFinite(s) && s > 0 ? s : fallback;
}
function readColor(name: string, fallback: string): THREE.Color {
  return new THREE.Color(readToken(name, fallback));
}

type LocalSandKind = 'sediment' | 'lift' | 'gather' | 'excerpt' | 'arrive';
interface LocalSandAnchor { rect: DOMRect; kind: LocalSandKind }
/* 所有内容空间都有自己的时间外化；不能因为没有 DOM 锚点就退回“空白页”。 */
const LOCAL_SAND_FORMS = new Set<ParticleForm>([
  'knowledge', 'knowledge-map', 'confirmations', 'workspace', 'workbench', 'scenes', 'synthesis', 'evidence', 'skills', 'profile', 'chat',
]);
function isLocalSandForm(form: ParticleForm): boolean { return LOCAL_SAND_FORMS.has(form); }
function readLocalSandAnchor(form: ParticleForm): LocalSandAnchor | null {
  if (!isLocalSandForm(form)) return null;
  const nodes = document.querySelectorAll<HTMLElement>(`[data-sand-anchor="${form}"][data-sand-active="true"]`);
  let selected: { el: HTMLElement; rect: DOMRect; kind: LocalSandKind } | null = null;
  let activePriority = -1;
  /* 短暂动作 > 当前真实对象 > 常驻环境；离屏出处不能吞掉可见的常驻沉积。 */
  const priority: Record<LocalSandKind, number> = { sediment: 0, lift: 1, arrive: 2, excerpt: 3, gather: 4 };
  for (const node of nodes) {
    const rect = node.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2 || rect.bottom < 0 || rect.top > innerHeight) continue;
    const kind = node.dataset.sandKind as LocalSandKind;
    if (!selected || priority[kind] > activePriority) {
      selected = { el: node, rect, kind };
      activePriority = priority[kind];
    }
  }
  return selected ? { rect: selected.rect, kind: selected.kind } : null;
}
function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }

/** 沉积：宽而不规则的墨沙薄层。
    三层结构：① 核心带（70%）——厚度沿横向起伏，有的地方堆厚、有的地方只剩薄薄一层；
    ② 裙边（22%）——向上下稀疏扩散；③ 沙堆（8%）——四座小沙丘，浓到能看清颗粒。
    进入页面时沙从上方缓缓落定，落定后只剩极慢的呼吸漂移。 */
function sedimentPose(rect: DOMRect, s1: number, s2: number, s3: number, clock: number, enter: number): [number, number] {
  const lane = (s2 - 0.5) * 2;
  const thick = 0.5 + 0.5 * Math.sin(s1 * 6.1 + 0.9) * Math.sin(s1 * 2.3 + 2.1);
  const wave = Math.sin(s1 * 5.2 + 0.7) * rect.height * 0.04 + Math.sin(s1 * 13.1 + 2.4) * rect.height * 0.018;
  const baseY = rect.top + rect.height * 0.44 + wave;
  const drift = Math.sin(clock * 0.19 + s1 * 6.283) * 1.6 + Math.sin(clock * 0.07 + s3 * 9.4) * 1.1;
  const settle = clamp01((enter - s3 * 1.7) / 1.6);
  const ease = settle * settle * (3 - 2 * settle);
  const fall = (1 - ease) * (22 + s2 * 64);

  if (s3 > 0.88) {
    /* 沙堆：四座小丘，颗粒密到能一粒一粒看清。 */
    const heaps = 4;
    const hi = Math.min(heaps - 1, Math.floor(s1 * heaps));
    const u = ((s1 * heaps) % 1) * 2 - 1;
    const hx = rect.left + rect.width * (0.14 + 0.24 * hi + (((s3 * 97.3) % 1) - 0.5) * 0.05);
    const mound = 1 - u * u;
    const hgt = rect.height * (0.07 + 0.06 * ((s3 * 31.7) % 1));
    const x = hx + u * rect.width * 0.04 + drift * 0.3;
    const y = baseY - mound * hgt * (0.3 + 0.7 * ((s2 * 7.7) % 1)) + drift * 0.2 - fall;
    return [x, y];
  }

  const core = s3 < 0.66;
  const halfH = rect.height * (core ? 0.05 + 0.12 * thick : 0.3);
  const bias = Math.sign(lane) * Math.pow(Math.abs(lane), core ? 2.4 : 1.4);
  const clump = Math.sin(s1 * 8.6 + 1.3) * 0.018 + Math.sin(s1 * 21.3 + 4.1) * 0.008;
  const x = rect.left + rect.width * (s1 + clump) + drift * 0.6;
  const y = baseY + bias * halfH + drift * 0.35 - fall;
  return [x, y];
}

/** 起势：一条宽窄与速度都在变的流线经过中下部，再向远处散开。
    主流束收得很窄（看得出从哪被带起、经过哪），末段才张开成扇形消散。 */
function liftPose(rect: DOMRect, s1: number, s2: number, s3: number, clock: number): [number, number] {
  const speed = 0.017 + 0.009 * Math.sin(s3 * 6.283);
  const t = (s1 + clock * speed) % 1;
  const pathX = rect.left + rect.width * (0.015 + 0.93 * t);
  const pathY = rect.top + rect.height * (0.70 - 0.30 * Math.sin(t * Math.PI * 0.92));
  const lane = (s2 - 0.5) * 2;
  const core = s3 < 0.7;
  const narrow = core ? Math.sign(lane) * Math.pow(Math.abs(lane), 3) : lane;
  const halfW = rect.height * (0.022 + (core ? 0.05 : 0.16) * Math.sin(t * Math.PI));
  const disp = ease(0.62, 1, t);
  const x = pathX + narrow * halfW * 0.25 + (s3 - 0.5) * 6 + Math.sin(clock * 0.5 + s1 * 11) * 1.8;
  const y = pathY + narrow * halfW + narrow * disp * rect.height * 0.38 + Math.sin(clock * 0.6 + s1 * 12) * 1.5;
  return [x, y];
}

/** 收拢：一小束沙离开流线，朝所选任务标题聚起。 */
function gatherPose(rect: DOMRect, s1: number, s2: number, s3: number, clock: number): [number, number] {
  const t = (s1 + clock * 0.9) % 1;
  const e = t * t * (3 - 2 * t);
  const fromX = rect.left + rect.width * (0.5 + (s3 - 0.5) * 2.4);
  const fromY = rect.top + rect.height * (1.6 + s2 * 2.2);
  const toX = rect.left + rect.width * (0.05 + s2 * 0.9);
  const toY = rect.top + rect.height * (0.5 + (s3 - 0.5) * 0.55);
  return [fromX + (toX - fromX) * e, fromY + (toY - fromY) * e];
}

/** 把相对锚点的像素坐标投到 z=0 的相机平面；resize/滚动后每帧重新读取同一 DOM rect。 */
function localSandPose(
  anchor: LocalSandAnchor, canvasRect: DOMRect, camera: THREE.Camera,
  _index: number, s1: number, s2: number, s3: number, clock: number, enter: number,
): [number, number, number] {
  const perspective = camera as THREE.PerspectiveCamera;
  const worldPerPixel = 2 * Math.tan(THREE.MathUtils.degToRad(perspective.fov * 0.5)) * perspective.position.z / Math.max(1, canvasRect.height);
  const { rect, kind } = anchor;
  let px = rect.left, py = rect.top;
  if (kind === 'sediment') {
    [px, py] = sedimentPose(rect, s1, s2, s3, clock, enter);
  } else if (kind === 'lift') {
    [px, py] = liftPose(rect, s1, s2, s3, clock);
  } else if (kind === 'gather') {
    [px, py] = gatherPose(rect, s1, s2, s3, clock);
  } else if (kind === 'excerpt') {
    /* 打开真实出处时，一小束暖沙沿那行文字聚起后消散（不是常驻插图）。 */
    const t = (s1 + clock * (0.05 + s3 * 0.03)) % 1;
    const rise = Math.sin(t * Math.PI);
    px = rect.left + rect.width * (0.02 + 0.96 * s1) + Math.sin(t * 7 + s2 * 4) * 3;
    py = rect.top + rect.height * 0.5 + (s2 - 0.5) * (6 + 26 * t) - rise * 12;
  } else {
    const t = (s1 + clock * 0.035) % 1;
    px = rect.left - 36 + t * (rect.width + 92);
    py = rect.bottom + 9 - Math.sin(t * Math.PI) * 26 + (s2 - 0.5) * 9;
  }
  return [
    (px - canvasRect.left - canvasRect.width * 0.5) * worldPerPixel,
    -(py - canvasRect.top - canvasRect.height * 0.5) * worldPerPixel,
    (s3 - 0.5) * 0.025,
  ];
}

export interface InteractionRefs {
  pointer: { x: number; y: number; active: boolean };
  shock: { x: number; y: number; t: number };
  /* 场景时钟（秒）：外层发冲击波时用它对齐时基（shock.t = now） */
  now: number;
}

interface SceneProps {
  dark: boolean;
  reduced: boolean;
  morphTarget: 0 | 1;
  form: ParticleForm;
  /* 背景模式下的水平偏移（世界单位）：让沙漏让出内容文字轴 */
  offsetX?: number;
  interaction: React.MutableRefObject<InteractionRefs>;
}


function makeField() {
  const seeds = new Float32Array(COUNT * 3);
  const sparkle = new Float32Array(COUNT);
  let seed = 78122;
  const next = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (let j = 0; j < seeds.length; j++) seeds[j] = next();
  for (let i = 0; i < COUNT; i++) sparkle[i] = next();

  const xyz = new Float32Array(COUNT * 3);
  const pigment = new Float32Array(COUNT * 3);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(xyz, 3).setUsage(THREE.DynamicDrawUsage));
  geometry.setAttribute('pigment', new THREE.BufferAttribute(pigment, 3).setUsage(THREE.DynamicDrawUsage));
  geometry.setAttribute('sparkle', new THREE.BufferAttribute(sparkle, 1));
  const points = new THREE.Points(geometry, grainMaterial());
  points.frustumCulled = false;
  points.renderOrder = 1;

  return {
    seeds, xyz, pigment, points, shell: makeShell(), grain: makeGrain(),
    velocity: new Float32Array(COUNT * 2), displacement: new Float32Array(COUNT * 2),
    previousXYZ: new Float32Array(xyz.length), previousPigment: new Float32Array(xyz.length),
    from: '' as ParticleForm | '', form: '' as ParticleForm | '',
    elapsed: 0, clock: 0, homeClock: 0, growthClock: 0, frames: 0,
    drain: readSeconds('--hourglass-drain-duration', 20),
    flip: readSeconds('--hourglass-flip-duration', 4.6),
  };
}

function HourglassScene({ dark, reduced, form, offsetX = 0, interaction }: SceneProps) {
  const { gl, camera, invalidate } = useThree();
  const field = useMemo(makeField, []);
  useEffect(() => () => {
    field.points.geometry.dispose();
    field.points.material.dispose();
    field.shell.geometry.dispose();
    field.shell.material.dispose();
  }, [field]);

  useEffect(() => {
    const color = (token: string, fallback: string) => readColor(token, fallback).convertLinearToSRGB();
    const palette = field.points.material.uniforms;
    palette.ink.value.copy(color('--hourglass-sand', dark ? '#EDD9A6' : '#33291D'));
    palette.accent.value.copy(color('--hourglass-sand-accent', dark ? '#E0603A' : '#C84B2B'));
    palette.middle.value.set(dark ? '#FFD289' : '#96542B').convertLinearToSRGB();
    palette.light.value.set(dark ? '#FFF9EA' : '#EC822F').convertLinearToSRGB();
    field.shell.material.uniforms.tint.value.copy(color('--hourglass-fresnel', dark ? '#E6C98C' : '#55504A'));
    invalidate();
  }, [field, dark, reduced, form, invalidate]);

  useFrame((_, delta) => {
    const s = field;
    const { xyz, pigment, previousXYZ, previousPigment, displacement, velocity, points, shell, grain } = s;
    const dt = reduced ? 0 : Math.min(.1, delta);
    const size = gl.domElement;
    const aspect = Math.max(1, size.clientWidth) / Math.max(1, size.clientHeight);
    const halfY = camera.position.z * Math.tan(THREE.MathUtils.degToRad((camera as THREE.PerspectiveCamera).fov / 2));
    const halfX = halfY * aspect;
    const now = form === 'now';
    const growth = form === 'growth';
    const local = isLocalSandForm(form);
    const anchor = local ? readLocalSandAnchor(form) : null;
    const rect = anchor ? size.getBoundingClientRect() : null;
    const input = interaction.current;

    // Snapshot the actual displayed positions. Reversing mid-flight never
    // jumps back to a canonical start pose or generates a new population.
    if (s.form !== form) {
      previousXYZ.set(xyz);
      previousPigment.set(pigment);
      displacement.fill(0);
      velocity.fill(0);
      s.from = s.form;
      s.form = form;
      s.elapsed = s.from ? 0 : 3;
      input.shock.t = -9;
    }
    s.clock += dt;
    s.elapsed = reduced ? 3 : s.elapsed + dt;
    s.frames++;
    input.now = s.clock;
    if (now) s.homeClock += dt;
    if (growth) s.growthClock += dt;
    const vesselClock = reduced ? 0 : s.homeClock;
    const toLoop = growth && s.from === 'now';
    const toGlass = now && s.from === 'growth';
    const branded = toLoop || toGlass;
    const duration = branded ? 1.88 : 1.12;
    const travel = ease(0, duration, s.elapsed);
    const homeTime = vesselClock + s.drain * .16;
    const cycle = homeTime % (s.drain + s.flip);
    const inverted = Math.floor(homeTime / (s.drain + s.flip)) % 2 === 1;
    const fill = Math.max(0, 1 - cycle / s.drain);
    const turn = ease(s.drain, s.drain + s.flip, cycle);
    const tilt = .038 * Math.sin(vesselClock * .41) + Math.PI * (Number(inverted) + turn);
    // First lean the intact silhouette onto its side, then open the two bulbs.
    const swing = toLoop ? ease(0, .93, s.elapsed) : toGlass ? 1 - ease(.95, duration, s.elapsed) : 0;
    const angle = swing * Math.PI / 2;
    const xTilt = .058 + .024 * Math.sin(vesselClock * .36);
    const fit = Math.min(1, aspect / .86);
    const vesselScale = fit * (.907 + .008 * Math.sin(vesselClock * 1.02));
    const glassStrength = now ? ease(0, toGlass ? .84 : .67, s.elapsed)
      : s.from === 'now' ? 1 - ease(toLoop ? .7 : 0, toLoop ? 1.37 : .59, s.elapsed) : 0;
    shell.visible = glassStrength > .001;
    shell.rotation.set(xTilt, 0, tilt + angle, 'ZXY');
    shell.scale.setScalar(vesselScale);
    shell.position.set(offsetX, 0, 0);
    shell.updateMatrix();
    shell.material.uniforms.strength.value = glassStrength * (dark ? .88 : .78);
    shell.material.uniforms.clock.value = s.clock;
    const mat = shell.matrix.elements;
    const pixel = Math.min(1.17, Math.max(.62, Math.sqrt(size.clientHeight / 825)));
    points.material.uniforms.pixel.value = gl.getPixelRatio() * pixel * (dark ? 1.22 : 1.06);
    points.material.uniforms.clock.value = s.clock;

    const scatter = growth && !reduced ? ease(3.2, 6.4, s.growthClock % 14) * (1 - ease(8, 11.2, s.growthClock % 14)) : 0;
    const shockAge = s.clock - input.shock.t;
    const step = Math.min(dt * 60, 1.7);
    const damp = Math.pow(.856, step);
    const spinX = Math.cos(angle), spinY = Math.sin(angle);
    const strength = Math.min(1, aspect * 1.4);
    const compactHeight = 1 - ease(530, 770, size.clientHeight);
    if (reduced) {
      displacement.fill(0);
      velocity.fill(0);
    }

    for (let i = 0; i < COUNT; i++) {
      const j = 3 * i;
      const u = s.seeds[j], v = s.seeds[j + 1], q = s.seeds[j + 2];
      const n = ((i * .6180339887) % 1) * 2 - 1;
      let x: number, y: number, z: number;
      if (now) {
        vesselPoint(grain, u, v, q, n, vesselClock, fill, turn, aspect, inverted);
        x = mat[0] * grain.x + mat[4] * grain.y + mat[8] * grain.z + mat[12];
        y = mat[1] * grain.x + mat[5] * grain.y + mat[9] * grain.z;
        z = mat[2] * grain.x + mat[6] * grain.y + mat[10] * grain.z;
      } else {
        cloudPose(grain, form, u, v, q, n, growth ? s.growthClock : s.clock, aspect);
        if (rect && anchor && i % 41 === 0) {
          [grain.x, grain.y, grain.z] = localSandPose(anchor, rect, camera, i, u, v, q, s.clock, s.elapsed);
          grain.heat = .85;
        }
        x = grain.x;
        // Short windows have less space under the intake. Lower the fold,
        // so both tips remain visible, leaving the editor clear.
        y = grain.y;
        if (form === 'workbench') y -= ((y + 1.04) * .31 + .65) * compactHeight;
        if (form === 'synthesis') y -= ((y + .59) * .21 + .22) * compactHeight;
        z = grain.z;
        if (scatter) {
          const radius = scatter * q ** 6 * 1.18;
          x += radius * Math.sin(v * 2 * Math.PI + s.clock) * strength;
          y += radius * n;
          z += radius * Math.cos(u * 2 * Math.PI + s.clock);
        }
      }

      if (travel < 1) {
        const fx = previousXYZ[j], fy = previousXYZ[j + 1];
        const ax = toLoop ? fx * spinX - fy * spinY : fx;
        const ay = toLoop ? fy * spinX + fx * spinY : fy;
        const mix = branded
          ? (toLoop ? ease(.66 + .22 * v, duration - .1 + .1 * v, s.elapsed)
            : ease(.17 * v, 1.04 + .17 * v, s.elapsed))
          : ease(.22 * q, .9 + .22 * q, s.elapsed);
        const arc = mix * (1 - mix) * .88;
        const dx = x - ax, dy = y - ay;
        x = ax + mix * dx - dy * arc * Math.min(1, aspect);
        y = ay + mix * dy + dx * arc;
        z = previousXYZ[j + 2] * (1 - mix) + z * mix;
        grain.size = previousPigment[j] * (1 - mix) + grain.size * mix;
        grain.alpha = previousPigment[j + 1] * (1 - mix) + grain.alpha * mix;
        grain.heat = previousPigment[j + 2] * (1 - mix) + grain.heat * mix;
      }

      // Project the pointer to the depth of each point. A light, damped
      // curl deforms the hourglass surface less than the airborne grains.
      const k = i * 2;
      const depth = 1 - z / camera.position.z;
      if (!reduced && input.pointer.active) {
        const dx = x - input.pointer.x * halfX * depth;
        const dy = y - input.pointer.y * halfY * depth;
        const d2 = dx * dx + dy * dy;
        if (d2 < .92) {
          const f = (.92 - d2) ** 2 * .032 * step;
          velocity[k] += (dx - 1.85 * dy) * f;
          velocity[k + 1] += (dy + 1.85 * dx) * f;
        }
      }
      if (!reduced && shockAge < 1.08) {
        const dx = x - input.shock.x * halfX * depth;
        const dy = y - input.shock.y * halfY * depth;
        const d = Math.sqrt(dx * dx + dy * dy);
        const f = Math.max(0, .33 - Math.abs(d - shockAge * 3.3)) * (1.08 - shockAge) * step * .091 / (.04 + d);
        velocity[k] += dx * f;
        velocity[k + 1] += dy * f;
      }
      const response = now && q < .474 ? .34 : now && q < .901 ? .66 : 1;
      for (let a = k; a <= k + 1; a++) {
        velocity[a] = (velocity[a] - displacement[a] * .048 * step) * damp;
        displacement[a] += velocity[a] * step;
      }
      xyz[j] = x + displacement[k] * response;
      xyz[j + 1] = y + displacement[k + 1] * response;
      xyz[j + 2] = z;
      pigment[j] = grain.size;
      pigment[j + 1] = grain.alpha;
      pigment[j + 2] = grain.heat;
    }
    points.geometry.attributes.position.needsUpdate = true;
    points.geometry.attributes.pigment.needsUpdate = true;

    const state: MorphState = travel < 1 ? 'split_half'
      : now ? turn ? 'flipping' : 'draining' : growth ? 'flowing_infinity' : 'steady_or_reversed';
    Object.assign(size.dataset, {
      hourglassForm: form, hourglassState: state, particleCount: String(COUNT),
      glassVisible: String(shell.visible), morphTarget: now ? '0' : '1',
      morphProgress: (now ? 1 - travel : travel).toFixed(3),
      infinityFlip: '0', sandAnchor: anchor?.kind ?? 'none',
      reducedMotion: String(reduced), frames: String(s.frames), clock: s.clock.toFixed(3),
    });
  });

  /* 静态模式也要跟随真实锚点的挂载、展开、滚动与窗口尺寸，而不是保存一张旧构图。 */
  useEffect(() => {
    if (!reduced || !isLocalSandForm(form)) return;
    let raf = 0;
    const refresh = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => invalidate()); };
    const observer = new MutationObserver(refresh);
    // 只观察真实内容锚点与折叠变化；不能监听 Canvas 回写的 data-sand-anchor，
    // 否则每次 invalidate 都产生新 mutation，demand 模式会被伪造成持续动画。
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-sand-active', 'data-sand-kind', 'open'] });
    window.addEventListener('resize', refresh);
    window.addEventListener('scroll', refresh, true);
    refresh();
    return () => { cancelAnimationFrame(raf); observer.disconnect(); window.removeEventListener('resize', refresh); window.removeEventListener('scroll', refresh, true); };
  }, [reduced, form, invalidate]);


  return <><primitive object={field.shell} /><primitive object={field.points} /></>;
}
/** R3F Canvas 包装：透明底、dpr≤1.5、无色调映射（与 demo 渲染口径一致） */
export default function HourglassCanvas(props: {
  dark: boolean;
  reduced: boolean;
  paused: boolean;
  morphTarget?: 0 | 1;
  form?: ParticleForm;
  offsetX?: number;
  interaction: React.MutableRefObject<InteractionRefs>;
}) {
  const { dark, reduced, paused, morphTarget = 0, form = 'now', offsetX = 0, interaction } = props;
  const frameloop: 'always' | 'never' | 'demand' = reduced ? 'demand' : paused ? 'never' : 'always';
  return (
    <Canvas
      frameloop={frameloop}
      dpr={[1, 1.5]}
      flat
      gl={{ alpha: true, antialias: true, powerPreference: 'low-power' }}
      camera={{ fov: 38, near: 0.1, far: 60, position: [0, 0, 7.9] }}
      style={{ position: 'absolute', inset: 0 }}
    >
      <HourglassScene dark={dark} reduced={reduced} morphTarget={morphTarget} form={form} offsetX={offsetX} interaction={interaction} />
    </Canvas>
  );
}
