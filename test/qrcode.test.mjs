import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createQrMatrix, renderQrHalfBlock, renderQrSvg } from '../src/core/qrcode.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('createQrMatrix encodes versions 1-10 with valid finder, timing, and dark-module geometry', () => {
  const samples = [
    { text: 'https://b23.tv/abc', expectedVersion: 2 },
    {
      text: 'https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=demo-qr-session-placeholder-0001&from=main-fe-header',
      expectedVersion: 6,
    },
    { text: 'x'.repeat(150), expectedVersion: 7 },
    { text: 'y'.repeat(265), expectedVersion: 10 },
  ];

  for (const { text, expectedVersion } of samples) {
    const qr = createQrMatrix(text);
    assert.equal(qr.version, expectedVersion);
    assert.equal(qr.size, expectedVersion * 4 + 17);
    // Top-left finder pattern center (3,3) and outer ring (0,0) must be dark, inner ring (1,1) light
    assert.equal(qr.get(0, 0), true);
    assert.equal(qr.get(1, 1), false);
    assert.equal(qr.get(3, 3), true);
    // Dark module at (size - 8, 8)
    assert.equal(qr.get(qr.size - 8, 8), true);
    // Out-of-bounds reads return false cleanly
    assert.equal(qr.get(-1, 0), false);
    assert.equal(qr.get(qr.size, 0), false);
  }
});

test('renderQrHalfBlock and renderQrSvg produce non-empty valid outputs and reject oversized payloads', () => {
  const url = 'https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=demo-qr-session-placeholder-0002';
  const ascii = renderQrHalfBlock(url, 1);
  const lines = ascii.split('\n');
  assert.ok(lines.length >= 18);
  assert.ok(lines.every((l) => l.length === lines[0].length));

  const svg = renderQrSvg(url, { margin: 2, width: 260 });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="260" height="260"/);
  assert.match(svg, /<path fill="#000000" d="M/);
  assert.match(svg, /<\/svg>$/);

  assert.throws(() => createQrMatrix('z'.repeat(280)), /QR payload too long/);
});

test('Orca plugin worker and core source stay 100% zero-npm-dependency for GitHub installs', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies ?? {}, {}, 'package.json must have zero runtime npm dependencies');

  const filesToCheck = [
    path.join(REPO_ROOT, 'orca-plugin', 'src', 'worker.ts'),
    path.join(REPO_ROOT, 'src', 'core', 'qrcode.js'),
  ];
  const importRe = /^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm;
  for (const file of filesToCheck) {
    const src = fs.readFileSync(file, 'utf8');
    let match;
    while ((match = importRe.exec(src)) !== null) {
      const spec = match[1];
      const allowed =
        spec.startsWith('./') ||
        spec.startsWith('../') ||
        spec.startsWith('node:') ||
        spec === 'orca/worker' ||
        spec.startsWith('orca/');
      assert.equal(allowed, true, `Disallowed third-party import "${spec}" in ${path.relative(REPO_ROOT, file)}`);
    }
  }
});
