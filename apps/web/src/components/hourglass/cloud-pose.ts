import type { ParticleForm } from './HourglassCanvas';
import type { Grain } from './time-vessel';

const TAU = Math.PI * 2;

/** Thread a fixed population through each scene. u moves along a surface, v
 * chooses a fold and q controls the fine-grained diffusion away from the crest. */
export function cloudPose(
  p: Grain, form: ParticleForm, u: number, v: number, q: number, noise: number,
  time: number, aspect: number,
) {
  const phase = u * TAU;
  const wind = time * .23;
  const wide = Math.min(aspect / 1.22, 1.44);
  const height = Math.min(1, .44 + .57 * aspect);
  const feather = noise * (q ** 5 * .26 + .012);
  const fringe = q > .95 ? noise * .22 : noise * .035;
  let x: number, y: number, z: number;
  p.heat = .08 + .34 * v;
  p.alpha = .69;
  p.size = 1.92;

  switch (form) {
    case 'workspace': {
      // A lit spiral of branching ink currents. Adjacent lanes travel at
      // different speeds, but remain attached to a single turning front.
      const arm = Math.floor(v * 3);
      const lane = (v * 3 % 1) - .5;
      const r = .035 + 2.89 * Math.pow(u, 1.17);
      const filament = Math.round(lane * 15) / 15;
      const a = arm * TAU / 3 + 4.85 * Math.log(1 + r * 1.2) + wind * .38
        + (filament * .84 + lane * .16) * (1.22 + .57 * Math.sin(r * 4 - wind)) + feather * 1.5;
      const w = r * Math.cos(a);
      const l = r * Math.sin(a);
      x = w + .08 * Math.sin(l * 2 + wind);
      y = (.59 * l + .19 * w + .11 * Math.sin(r * 3 + wind)) * height - .76 - .44 * (1 - height);
      z = .33 * l + .23 * lane;
      p.heat = .08 + .89 * Math.exp(-r * 1.8) + .52 * Math.max(0, lane + .22);
      p.alpha = (.89 - .48 * q) * Math.min(1, (3 - r) * 1.35);
      p.size = 2 + .76 * Math.cos(lane * Math.PI);
      break;
    }
    case 'workbench': {
      // Twin sheets unfold from one moving crease. The visible arc sits
      // between the editor and the history panel, clear of the input itself.
      const side = v < .5 ? -1 : 1;
      // A ripple runs from the crease to the tip without resetting at the edge.
      const t = Math.pow(u, .85) + .026 * Math.sin(phase * 2 - time * .94) * Math.sin(u * Math.PI);
      const sheet = v * 2 % 1;
      const fold = Math.floor(sheet * 14);
      const lane = (fold + .24 * (sheet * 14 % 1)) / 14;
      const lift = Math.sin(t * Math.PI);
      const curl = Math.sin(t * 5.4 + side * .37 + .57 * Math.sin(wind));
      const sweep = Math.sin(t * 3.1 - .45 + lane * 1.63 + side * .2);
      x = side * t * (2.93 - lane * .91) + .05 * curl;
      y = (t * 1.08 + lift * (.33 + curl * .44 - 1.28 * lane) +
        t * t * (.6 * Math.cos(lane * 3.4) - .12 * side) + feather * .62) * height - 1.04;
      z = lift * (.62 * sweep - lane) + .12 * noise;
      p.heat = .1 + .73 * (1 - t) ** 3 + .52 * Math.pow(1 - lane, 6);
      p.alpha = (1.12 - q * .34) * Math.min(1, (1 - t) * 9);
      p.size = 2.32 + .42 * Math.cos(phase) + .71 * Math.pow(1 - lane, 5);
      break;
    }
    case 'scenes': {
      // Daybreak over layered terrain. The contours have a shared slow
      // wind and independent ridges at different depths, like an ink wash.
      const sunX = .5 * wide;
      const sunY = -.42;
      if (v < .108) {
        const a = u * TAU + wind * .13;
        const r = .295 * Math.sqrt(q) * height;
        x = (sunX + r * Math.cos(a)) / wide;
        y = sunY + r * Math.sin(a);
        z = -.6;
        p.alpha = .86;
        p.size = 2.15;
        p.heat = .91 + .09 * noise;
      } else {
        const range = (v - .108) * 4 / .892;
        const k = Math.floor(range);
        const s = range - k;
        const depth = s ** 2;
        const h = (u - .5) * 6.9;
        const drift = .14 * Math.sin(wind + k) + h + depth * .54;
        const ridge = .21 * Math.sin(drift * 2.43 + k * 1.79) + .063 * Math.sin(5.7 * drift + k * 5)
          + .028 * Math.sin(13 * drift + k) + .011 * Math.cos(28 * drift + k);
        x = h;
        y = -.72 + height * (ridge + .095 * h * h - .35 * k - depth * .69 + feather * .37);
        z = -.29 + k * .18 + depth * .15;
        p.heat = .01 + .83 * Math.exp(-Math.abs(h - .5) * 1.7) * (1 - s);
        p.alpha = (.43 + k * .145) * (1 - depth * .94);
        p.size = 2.9 - .55 * s;
      }
      break;
    }
    case 'synthesis': {
      // Four folded facets meet at a suspended point. Silhouettes of the
      // two diagonals trade places as one turns in front of the other.
      const face = Math.floor(v * 4);
      const t = v * 4 % 1;
      const a = face * Math.PI / 2 + .16 * Math.sin(wind * .56);
      const distance = Math.pow(u, .72);
      const edge = Math.pow(1 - distance, 1.75);
      const rib = Math.round(t * 24) / 24;
      const band = .8 * rib + .2 * t;
      const sail = Math.sin(distance * Math.PI);
      const along = distance * (1.13 + .84 * band);
      const across = edge * (band - .5) * distance * 3 + sail * (.58 * Math.sin(4 * band - 1.4 + wind * .3) + .35) + feather * .45;
      x = (Math.cos(a) * along - Math.sin(a) * across) * 1.32;
      y = (Math.sin(a) * along + Math.cos(a) * across) * height * .91 - .59;
      z = sail * Math.cos(4.2 * band + wind * .3) * .69 + .1 * noise;
      p.heat = .1 + .85 * Math.exp(-distance * 3.7) + .42 * band ** 6;
      p.alpha = .82 - .38 * q;
      p.size = 2.48 - u * .56;
      break;
    }
    case 'growth': {
      const a = phase + time * .16;
      const twist = a / 2 + .45 * Math.sin(time * .28);
      const band = (v - .5) * .84;
      const tx = 2.36 * Math.cos(a);
      const ty = 1.54 * Math.cos(2 * a);
      const length = Math.sqrt(tx * tx + ty * ty);
      const cross = band * Math.cos(twist) + feather * .54;
      x = (2.36 * Math.sin(a) - ty / length * cross) * Math.min(1.25, aspect / 1.19);
      y = (.77 * Math.sin(2 * a) + tx / length * cross) * height + .46;
      z = .48 * Math.cos(a) + band * Math.sin(twist) + noise * .07;
      p.heat = .09 + .72 * Math.pow(.5 + .5 * Math.cos(2 * a - time * .83), 5);
      p.size = 2.14;
      p.alpha = .84 - .34 * q;
      break;
    }
    case 'knowledge': {
      // Fold a fan of faceted pages around one common spine.
      const leaf = Math.floor(v * 7);
      const side = (v * 7 % 1) - .5;
      const a = (leaf - 3) * (.39 + .024 * Math.sin(wind));
      const width = Math.min(u * .96, (1 - u) * 2.5) * side;
      const h = u * (3.05 - .11 * Math.abs(leaf - 3));
      x = h * Math.sin(a) + width * Math.cos(a) + fringe;
      y = h * Math.cos(a) - width * Math.sin(a) - 1.59;
      z = .55 * Math.abs(width) + .26 * Math.cos(a * 3 + wind) + noise * .06;
      break;
    }
    case 'profile': {
      const r = .12 + Math.floor(18 * v) * .046 + noise * .006;
      const a = phase + wind * .18;
      x = (1.65 * r * Math.cos(a) + .23 * Math.sin(2 * a) * r) * .52;
      y = 1.02 * r * Math.sin(a) + .29 * x + .10 * Math.cos(3 * a) * r + 1.34;
      z = .48 * (1 - r * r);
      break;
    }
    case 'evidence': {
      const layer = Math.floor(9 * v);
      const a = phase + wind * .14;
      const r = (1.82 - .06 * layer) * (.78 + .22 * q);
      x = r * Math.cos(a);
      y = (layer - 4) * .31 + .28 * r * Math.sin(a) + .18 * x + fringe;
      z = r * Math.sin(a);
      break;
    }
    case 'confirmations': {
      const a = phase + wind * .21;
      const h = 2 * v - 1;
      const radius = Math.sqrt(1 - h * h) * (1.39 + .09 * Math.cos(5 * a + wind + h * 4) + fringe);
      x = radius * Math.cos(a);
      y = 1.35 * h - .55 + .09 * Math.sin(wind);
      z = radius * Math.sin(a);
      break;
    }
    case 'knowledge-map': {
      const ray = Math.floor(v * 12);
      const a = TAU * ray / 12 + wind * .08 + .16 * noise * u;
      x = 2.36 * u * Math.cos(a);
      y = 1.65 * u * Math.sin(a) + fringe;
      z = noise * .36;
      break;
    }
    case 'skills': {
      const a = phase + wind * .35;
      const radius = 1.54 + .40 * Math.cos(5 * a) + (v - .5) * .52;
      x = radius * Math.cos(a);
      y = radius * Math.sin(a) * .88 + fringe;
      z = .32 * Math.sin(3 * a);
      break;
    }
    default:
      x = (u - .5) * 5.1;
      y = .78 * Math.sin(phase * 1.2 + wind) + (v - .5) * .87 + fringe;
      z = .48 * Math.cos(phase) + noise * .16;
  }
  if (form !== 'growth') {
    x *= form === 'profile' ? Math.min(1.1, aspect) : wide;
    if (q > .945) {
      const radius = .5 + Math.sqrt((q - .945) / .055) * 2.3;
      const angle = v * TAU + wind * .19;
      x = radius * Math.cos(angle) * wide;
      y = radius * .82 * Math.sin(angle);
      z = -.35 + noise * .18;
      p.alpha = .32;
      p.size = 1.82;
    }
  }
  p.x = x + Math.sin(q * TAU + wind) * .012;
  p.y = y + Math.cos(phase + wind) * .014;
  p.z = z;
}
