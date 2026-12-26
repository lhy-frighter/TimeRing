/** Coordinates are in the same space as the other time fields.
 * The shell, held particles and stream share a single throat and fill height. */
export const HEIGHT = 1.78;
const TAU = Math.PI * 2;
export function vesselRadius(fraction: number) {
  const shoulder = Math.sin(fraction * 1.64);
  return .044 + .935 * shoulder * Math.sqrt(shoulder);
}

export function ease(from: number, to: number, value: number) {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

export interface Grain {
  x: number; y: number; z: number;
  size: number; alpha: number; heat: number;
}

export function makeGrain(): Grain {
  return { x: 0, y: 0, z: 0, size: 1, alpha: 1, heat: 0 };
}

/** One material point, referenced by its permanent seeds. At turnover the lower
 * pile reshapes inside its own chamber, which is now the upper chamber. */
export function vesselPoint(
  p: Grain, u: number, v: number, q: number, n: number,
  time: number, fill: number, turn: number, aspect: number, inverted = false,
) {
  const sign = v < .5 ? -1 : 1;
  const phase = v * 2 % 1;
  const deposit = Math.cbrt(1 - fill);
  const peak = 1.735 - .94 * deposit;
  const roll = ease(.38, 1, turn);
  let a: number, r: number, h: number;
  if (q < .39) {
    // Fine, slowly twisting flutes. Vary the gap between flutes so the
    // silhouette has both long highlights and transparent intervals.
    const t = Math.pow(u, .76);
    const flute = Math.floor(phase * 32);
    const across = phase * 32 - flute - .5;
    const seam = q < .21 ? across ** 3 * 1.9 : across;
    a = TAU * (flute + seam) / 32 + 1.92 * (1 - t) + time * .093 + .16 * Math.sin(t * 4 + time * .37);
    r = vesselRadius(t) * (1 + n * (q < .34 ? .009 : .074));
    h = sign * t * HEIGHT;
    const shine = Math.pow(.5 + .5 * Math.cos(a * 3 + t * 3 - time * .32), 4);
    p.heat = .09 + .7 * shine;
    p.alpha = (.23 + .5 * shine + .22 * Math.cos(a) ** 6) * (.58 + .42 * t);
    p.size = 1.75 + .76 * shine;
  } else if (q < .474) {
    // A lip made of individual travelling points, no opaque metal cap.
    a = u * TAU + .14 * time;
    const inner = q < .408;
    const dist = phase ** 4;
    r = vesselRadius(1) - (inner ? .045 : 0) - dist * .074 + .005 * n;
    h = sign * (HEIGHT - (inner ? .028 : 0) + n * .007 - dist * .02);
    p.heat = .36 + .54 * Math.cos(a + .4) ** 2;
    p.alpha = (.51 + .42 * Math.abs(Math.cos(a))) * (1 - dist * .75);
    p.size = inner ? 1.85 : 2.55;
  } else if (q < .865) {
    // Each grain crosses the throat once per cycle. A depressed centre above
    // and a cone below give the two free surfaces visibly different profiles.
    const upper = u < fill;
    // Azimuth, depth and radius are independent. Reusing v for both angle
    // and depth cuts a visible corkscrew-shaped hole in the lower pile.
    const depth = .5 + .5 * n;
    const surface = q < .603;
    const pct = surface ? (q - .474) / .129 : (q - .603) / .262;
    const level = 1.38 * Math.cbrt(upper ? fill : 1);
    const height = 1.38 * Math.cbrt(upper ? fill - u : 1 - u);
    const upperY = surface ? level * (.865 + .135 * pct) + .013 * n : height;
    const upperR = vesselRadius(upperY / HEIGHT) * .946 * Math.sqrt(pct);
    const radial = Math.sqrt(Math.max(0, u - fill) / Math.max(.00001, 1 - fill));
    const slope = peak + (1.735 - peak) * radial;
    const floor = slope + (1.735 - slope) * (surface ? .024 * n : depth);
    const lowerR = .94 * deposit * radial;
    a = TAU * v + .095 * time + .43 * u;
    h = upper ? upperY : -floor - (upperY - floor) * roll;
    r = upper ? upperR : lowerR + (upperR - lowerR) * roll;
    p.heat = .11 + .38 * depth + (surface ? .26 : 0);
    p.alpha = surface ? .94 : .77;
    p.size = surface ? 2.64 : 2.21;
  } else if (q < .901) {
    // An accelerating stream reaches the actual top of the mound at every fill.
    const t = (u + time * (.78 + v * .47)) % 1;
    const drop = .22 * t + .78 * t * t;
    a = TAU * v + t * 2;
    r = (.009 + .012 * Math.abs(n)) * (1 + .8 * drop);
    // Most grains fall straight through. A small spray spreads across the
    // crest where they hit, bridging the gap between discrete surface points.
    const impact = ease(.944, 1, t);
    r += impact * (.026 + .051 * Math.abs(n));
    h = .027 - (peak + .088) * drop + impact * .044 * n;
    // Travelling highlights give the falling stream a visible direction.
    const glint = Math.max(0, 1 - 9 * Math.abs((t * 3 + 1 - time * 1.6 % 1) % 1 - .5));
    p.heat = .94 + n * .08 - .73 * glint;
    p.alpha = .9 * ease(0, .032, fill) * (1 - ease(0, .12, turn));
    p.size = 2.12 + .95 * glint;
  } else {
    // Escaped light spirals up from the foot, increasingly sparse at the edges.
    const t = (u + time * (.019 + v * .013)) % 1;
    a = t * TAU * 1.28 + (v < .5 ? 0 : Math.PI) + .14 * time + .9 * n * phase;
    h = 3.72 * (t - .5) + .1 * n;
    const spread = (q - .901) / .099;
    r = vesselRadius(Math.min(1, Math.abs(h / HEIGHT))) + .14 + spread ** 2 * 2.58 * Math.min(1.4, aspect) + .08 * n;
    p.heat = .32 + phase * .54;
    p.size = 1.52 + .86 * phase;
    p.alpha = (.28 + .24 * spread) * Math.sin(t * Math.PI);
  }
  p.x = r * Math.cos(a);
  // Keep the same physical chamber after each turn. This lets the flutes
  // rotate continuously through 360 degrees without a mirrored reset.
  p.y = inverted && q >= .474 && q < .901 ? -h : h;
  p.z = r * Math.sin(a);
}
