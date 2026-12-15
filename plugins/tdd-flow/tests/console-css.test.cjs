'use strict';
// Tests for plugins/tdd-flow/console/console.css. Run from the repo root: node --test plugins/tdd-flow/tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const CONSOLE = path.join(__dirname, '..', 'console');
const CSS_FILE = path.join(CONSOLE, 'console.css');
const FONTS = path.join(CONSOLE, 'fonts');

function readCss() {
  return fs.readFileSync(CSS_FILE, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
}
function rootBlock(css) {
  const m = /:root\s*\{([^}]*)\}/.exec(css);
  return m ? { body: m[1], whole: m[0] } : null;
}
function rootTokens(css) {
  const r = rootBlock(css);
  const out = {};
  if (!r) return out;
  for (const m of r.body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);?/g)) out[m[1]] = m[2].trim();
  return out;
}
function toRgb(v) {
  let m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255);
  m = /^hsl\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%\s*\)$/i.exec(v);
  if (!m) throw new Error(`unsupported colour value: ${v}`);
  const h = Number(m[1]), s = Number(m[2]) / 100, l = Number(m[3]) / 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  return [0, 8, 4].map((n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)));
}
function luminance(v) {
  const [r, g, b] = toRgb(v).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

test('AC-24 console.css defines the UI tokens in :root, names contrast-safe colour pairs, ships its fonts with the OFL licence, and has no colour outside :root, no dark scheme and no foreign url', () => {
  const css = readCss();
  const tokens = rootTokens(css);

  const required = [
    '--font', '--font-mono',
    '--text-md', '--text-sm', '--text-xs', '--text-xl', '--text-lg',
    '--space-1', '--space-2', '--space-3', '--space-4', '--space-6', '--space-8', '--space-12',
    '--radius-sm', '--radius', '--radius-lg',
    '--background', '--surface-2', '--foreground', '--muted', '--muted-foreground', '--border', '--border-strong',
    '--primary', '--primary-hover', '--ring', '--selection',
    '--destructive', '--destructive-bg', '--warning-fg', '--warning-bg',
  ];
  for (const s of ['draft', 'queued', 'running', 'done', 'merged', 'skipped']) {
    for (const part of ['fg', 'bg', 'dot']) required.push(`--st-${s}-${part}`);
  }
  const missing = required.filter((t) => !(t in tokens));
  assert.deepStrictEqual(missing, [], `tokens missing from :root: ${missing.join(', ')}`);

  const pairs = [];
  for (const fg of ['--foreground', '--muted-foreground']) {
    for (const bg of ['--background', '--surface-2', '--muted']) pairs.push([fg, bg]);
  }
  pairs.push(['--destructive', '--background'], ['--destructive', '--destructive-bg'], ['--warning-fg', '--warning-bg']);
  for (const k of Object.keys(tokens)) {
    const m = /^--st-(.+)-fg$/.exec(k);
    if (m) pairs.push([k, `--st-${m[1]}-bg`]);
  }
  for (const [fg, bg] of pairs) {
    const r = ratio(tokens[fg], tokens[bg]);
    assert.ok(r >= 4.5, `${fg} on ${bg}: contrast ${r.toFixed(2)} < 4.5`);
  }

  // fonts: every @font-face url is a local file of console/fonts/ that exists, and the licence is there
  const faces = [...css.matchAll(/@font-face\s*\{[^}]*\}/g)].map((m) => m[0]);
  assert.ok(faces.length >= 4, 'at least four @font-face rules');
  for (const face of faces) {
    const urls = [...face.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)].map((m) => m[1]);
    assert.ok(urls.length > 0, '@font-face without url()');
    for (const u of urls) {
      const mm = /^fonts\/([\w.-]+\.woff2)$/.exec(u);
      assert.ok(mm, `@font-face url is not a relative fonts/ file: ${u}`);
      assert.ok(fs.existsSync(path.join(FONTS, mm[1])), `font file missing: ${u}`);
    }
  }
  assert.ok(fs.readdirSync(FONTS).includes('OFL.txt'), 'OFL.txt in fonts/');

  // must not: colour values outside :root, dark scheme, foreign hosts
  const r = rootBlock(css);
  const outside = r ? css.replace(r.whole, '') : css;
  assert.deepStrictEqual(outside.match(/#[0-9a-f]{3,8}\b|\bhsla?\(|\brgba?\(/gi) || [], [], 'colour value outside :root');
  assert.ok(!/prefers-color-scheme\s*:\s*dark/i.test(css), 'prefers-color-scheme: dark block');
  assert.deepStrictEqual(css.match(/https?:\/\/|\/\/[\w.-]+\.\w+/gi) || [], [], 'foreign host in css');
  for (const m of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
    assert.ok(/^fonts\/[\w.-]+\.woff2$/.test(m[1]), `url() points elsewhere: ${m[1]}`);
  }
});
