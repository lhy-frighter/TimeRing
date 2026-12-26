'use strict';
// Rebuild the desktop icon and GitHub artwork from our SVG and bundled fonts.
// Requires Playwright Chromium or Microsoft Edge. No network or user archive.
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f));
const write = (f, buf) => {
  const dest = path.join(root, f);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
};

// Windows can select an exact-size PNG for each DPI instead of scaling down
// one large bitmap. A zero in an ICO directory dimension means 256px.
function ico(pngs) {
  const dir = Buffer.alloc(6 + 16 * pngs.length);
  dir.writeUInt16LE(1, 2);
  dir.writeUInt16LE(pngs.length, 4);
  let offset = dir.length;
  pngs.forEach((data, i) => {
    const size = data.readUInt32BE(16);
    const entry = 6 + 16 * i;
    dir[entry] = dir[entry + 1] = size % 256;
    dir.writeUInt16LE(1, entry + 4);
    dir.writeUInt16LE(32, entry + 6);
    dir.writeUInt32LE(data.length, entry + 8);
    dir.writeUInt32LE(offset, entry + 12);
    offset += data.length;
  });
  return Buffer.concat([dir, ...pngs]);
}

// A half-twisted band, drawn in depth order. Narrow ribbons of light trace
// past experience crossing back into the present.
function drawLoop(canvas, night) {
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  const size = Math.min(width * .201, height * .586);
  ctx.translate(width * .714, height * .513);
  ctx.rotate(-.31);
  let seed = 91213;
  const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const grains = [];
  for (let i = 0; i < 71300; i++) {
    const a = rnd() * 2 * Math.PI;
    const u = rnd() * 2 - 1;
    const rib = .85 * Math.round(u * 26) / 26 + u * .15;
    const band = rib * (.155 + .053 * Math.cos(a * 3 + 2.3));
    const twist = a / 2 - .25;
    const tx = Math.cos(a), ty = .84 * Math.cos(2 * a);
    const normal = band * Math.cos(twist) / Math.hypot(tx, ty);
    const spread = (.002 + .025 * rnd() ** 5 + .48 * rnd() ** 36);
    const x = Math.sin(a) - ty * normal + (rnd() - .5) * spread;
    const y = .42 * Math.sin(2 * a) + tx * normal + (rnd() - .5) * spread;
    const z = .44 * Math.cos(a) + band * Math.sin(twist);
    const light = .5 + .5 * Math.cos(a * 2 + 1.9 - u * .8);
    grains.push({x, y, z, light, spread});
  }
  for (const {x, y, z, light, spread} of grains.sort((a,b)=>a.z-b.z)) {
    const hot = light > .81 && rnd() < (light - .81) * 4.6;
    ctx.fillStyle = night ? (hot ? '#ff7441' : light > .46 ? '#ffd59c' : '#fff2dc')
      : (hot ? '#cf4825' : light > .46 ? '#a9613e' : '#27221e');
    ctx.globalAlpha = (.31 + .65 * rnd()) * (.82 + z * .3);
    const radius = (.46 + .49 * rnd() + (spread > .17 ? .47 : 0)) * Math.sqrt(size / 300);
    ctx.beginPath();
    ctx.arc(x * size, y * size, radius, 0, Math.PI * 2);
    ctx.fill();
  }
}

async function main() {
  const browser = await chromium.launch(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'msedge' });
  try {
    const page = await browser.newPage();
    const svg = 'data:image/svg+xml;base64,' + read('apps/web/public/timering.svg').toString('base64');
    const pngs = [];
    for (const size of [16, 20, 24, 32, 40, 48, 64, 128, 256, 512]) {
      const url = await page.evaluate(async ({ svg, size }) => {
        const img = new Image();
        img.src = svg;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = c.height = size;
        c.getContext('2d').drawImage(img, 0, 0, size, size);
        return c.toDataURL();
      }, { svg, size });
      const bytes = Buffer.from(url.split(',')[1], 'base64');
      if (size === 512) write('docs/brand/timering.png', bytes);
      else pngs.push(bytes);
    }
    write('electron/brand/timering.ico', ico(pngs));

    const font = read('node_modules/@fontsource-variable/fraunces/files/fraunces-latin-full-normal.woff2').toString('base64');
    for (const [width, height, name] of [[1600, 500, 'banner'], [1280, 640, 'social']]) {
      const night = name === 'social';
      await page.setViewportSize({width, height});
      await page.setContent(`<style>
        @font-face { font-family: Ring; src: url(data:font/woff2;base64,${font}); font-weight: 100 900; }
        body { margin: 0; background: ${night?'#191a19':'#f7f4ed'}; color: ${night?'#fff2dc':'#202324'}; }
        .type { position:absolute; left:7%; top:50%; transform:translateY(-50%); }
        img { display:block; width:5.2vw; }
        h1 { margin:1.7vw 0 1.7vw -.43vw; font: 480 8.6vw/1 Ring; letter-spacing:-.023em; font-variation-settings: "opsz" 88, "SOFT" 32; }
        small { font: 460 1.74vw/1.2 "Microsoft YaHei", sans-serif; letter-spacing:.19em; }
        header { display:flex; gap:1.3vw; align-items:center; }
        canvas { display:block; }
      </style><canvas width="${width}" height="${height}"></canvas><div class="type"><header><img src="${svg}"><small>成长合伙人</small></header><h1>TimeRing</h1></div>`);
      await page.evaluate(() => document.fonts.ready);
      await page.locator('canvas').evaluate(drawLoop, night);
      await page.screenshot({ path: path.join(root,'docs/brand', name + '.png') });
    }
  } finally {
    await browser.close();
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
