import * as THREE from 'three';
import { HEIGHT, vesselRadius } from './time-vessel';

// Use a small, soft disc for each grain. Heat follows the material, not the frame.
// Blend directly in the display palette so ink on paper never turns milky.
export function grainMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, depthTest: false,
    uniforms: {
      ink: { value: new THREE.Color() }, accent: { value: new THREE.Color() },
      middle: { value: new THREE.Color() }, light: { value: new THREE.Color() },
      pixel: { value: 1 }, clock: { value: 0 },
    },
    vertexShader: `
      attribute vec3 pigment;
      attribute float sparkle;
      uniform vec3 ink, accent, middle, light;
      uniform float pixel, clock;
      varying vec4 tone;
      void main() {
        vec4 eye = modelViewMatrix * vec4(position, 1.);
        float heat = clamp(pigment.z, 0., 1.);
        float wave = max(0., sin(2.1 * clock + 528. * sparkle));
        float glint = smoothstep(.956, 1., sparkle) * wave * wave;
        vec3 base = mix(ink, middle, smoothstep(.05, .48, heat));
        base = mix(base, accent, smoothstep(.45, .95, heat));
        vec3 col = mix(base, light, .88 * glint);
        float z = smoothstep(-1., 1., position.z);
        float d = pigment.x * (.65 + sparkle * .64) * (1. + glint * 1.26);
        float size = d * pixel * 7.9 / -eye.z;
        gl_PointSize = max(1.45, size);
        float alpha = min(1., pigment.y * (.55 + .59 * z + .65 * glint));
        tone = vec4(col, alpha * min(1., size / 1.45));
        gl_Position = projectionMatrix * eye;
      }
    `,
    fragmentShader: `
      varying vec4 tone;
      void main() {
        vec2 uv = gl_PointCoord * 2. - 1.;
        float d = dot(uv, uv);
        gl_FragColor = vec4(tone.rgb, tone.a * (1. - smoothstep(.085, 1., d)));
      }
    `,
  });
}

/** Uncapped optical surface. Only grazing light and a soft moving reflection
 * remain; the travelling particles provide both rims. */
export function makeShell() {
  const profile: THREE.Vector2[] = [];
  for (let i = -56; i <= 56; i++) {
    profile.push(new THREE.Vector2(vesselRadius(Math.abs(i) / 56), HEIGHT * i / 56));
  }
  const geometry = new THREE.LatheGeometry(profile, 96);
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.FrontSide,
    uniforms: {
      tint: { value: new THREE.Color() },
      strength: { value: 0 }, clock: { value: 0 },
    },
    vertexShader: `
      varying vec3 n, eye;
      varying float y;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.);
        eye = -mv.xyz;
        n = normalMatrix * normal;
        y = abs(position.y);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: `
      uniform vec3 tint;
      uniform float strength, clock;
      varying vec3 n, eye;
      varying float y;
      void main() {
        vec3 N = normalize(n);
        float rim = 1. - clamp(dot(N, normalize(eye)), 0., 1.);
        float stripe = N.x + .53 + .11 * sin(y * 2.6 + clock * .36);
        float intensity = .023 + .64 * pow(rim, 4.) + .108 * exp(-44. * stripe * stripe);
        gl_FragColor = vec4(tint, strength * intensity);
      }
    `,
  });
  return new THREE.Mesh(geometry, material);
}
