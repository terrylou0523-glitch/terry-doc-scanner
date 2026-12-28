import { detectDocumentQuad } from '../src/cv-quad.js';
import { QuadStabilizer, maxCornerDrift } from '../src/stabilizer.js';
import { warpPerspectiveToImageData } from '../src/cv-warp.js';
import { enhanceImageData } from '../src/cv-enhance.js';
import { detectBookGutter, splitBookImageData } from '../src/cv-book.js';
import { buildPdfFromJpegPages } from '../src/pdf-writer.js';
import {
  AutoShutterController,
  computeFrameGridFingerprint,
  computeQuadPatchFingerprint,
  fingerprintMad,
} from '../src/auto-shutter.js';

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

async function canvasToJpegBytes(canvas, q = 0.88) {
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', q));
  const buf = await blob.arrayBuffer();
  return new Uint8Array(buf);
}

// -------------------------------------------------------------------------
// Test 1: 3-Stage Quad Stabilizer Anti-Jitter & Anti-Jump
// -------------------------------------------------------------------------
async function testStabilizer() {
  const stab = new QuadStabilizer({ isBookMode: false });
  const baseQuad = [
    { x: 0.1, y: 0.1 },
    { x: 0.9, y: 0.1 },
    { x: 0.9, y: 0.9 },
    { x: 0.1, y: 0.9 },
  ];

  // Frame 1: Initialize
  const r0 = stab.update({ quad: baseQuad, score: 0.9, isFallback: false });
  assert(maxCornerDrift(r0.quad, baseQuad) === 0, 'Initial frame should anchor cleanly');

  // Micro-noise (<1.8% diagonal) -> ZERO drift in output
  const jitterQuad = baseQuad.map((p, i) => ({
    x: p.x + (i % 2 === 0 ? 0.009 : -0.008),
    y: p.y + (i < 2 ? 0.007 : -0.006),
  }));
  const r1 = stab.update({ quad: jitterQuad, score: 0.9, isFallback: false });
  assert(
    maxCornerDrift(r1.quad, baseQuad) === 0,
    `Deadzone failed: expected 0 drift, got ${maxCornerDrift(r1.quad, baseQuad)}`
  );

  // Single-frame 25% wild jump -> MUST be rejected
  const wildQuad = [
    { x: 0.35, y: 0.35 },
    { x: 0.75, y: 0.35 },
    { x: 0.75, y: 0.75 },
    { x: 0.35, y: 0.75 },
  ];
  const rWild = stab.update({ quad: wildQuad, score: 0.85, isFallback: false });
  assert(
    maxCornerDrift(rWild.quad, baseQuad) === 0,
    'Single-frame wild jump should be completely rejected'
  );

  // Sustained 5-frame valid shift -> accepted smoothly after confirmFrames (4)
  const movedQuad = [
    { x: 0.25, y: 0.2 },
    { x: 0.85, y: 0.2 },
    { x: 0.85, y: 0.85 },
    { x: 0.25, y: 0.85 },
  ];
  let rMove;
  for (let f = 0; f < 5; f++) {
    rMove = stab.update({ quad: movedQuad, score: 0.9, isFallback: false });
  }
  assert(
    maxCornerDrift(rMove.quad, movedQuad) < 0.01,
    `Sustained shift was not accepted after 5 frames: drift=${maxCornerDrift(rMove.quad, movedQuad)}`
  );

  return 'Micro-jitter drift = 0.000, 1-frame 25% jump rejected, 5-frame sustained shift accepted.';
}

// -------------------------------------------------------------------------
// Test 2: Worksheet Quad Detection with Dark Inner Table
// -------------------------------------------------------------------------
async function testWorksheetQuadDetection() {
  const w = 600;
  const h = 800;
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d');

  // Dark textured desk background
  ctx.fillStyle = '#251c16';
  ctx.fillRect(0, 0, w, h);

  const trueCorners = [
    { x: 0.12, y: 0.09 },
    { x: 0.87, y: 0.12 },
    { x: 0.91, y: 0.9 },
    { x: 0.09, y: 0.88 },
  ];

  ctx.beginPath();
  ctx.moveTo(trueCorners[0].x * w, trueCorners[0].y * h);
  ctx.lineTo(trueCorners[1].x * w, trueCorners[1].y * h);
  ctx.lineTo(trueCorners[2].x * w, trueCorners[2].y * h);
  ctx.lineTo(trueCorners[3].x * w, trueCorners[3].y * h);
  ctx.closePath();
  ctx.fillStyle = '#ebedf2';
  ctx.fill();

  // Prominent dark table + text lines INSIDE paper (must NOT hijack corner detection)
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 4;
  ctx.strokeRect(w * 0.22, h * 0.25, w * 0.56, h * 0.45);
  for (let i = 1; i <= 4; i++) {
    ctx.beginPath();
    ctx.moveTo(w * 0.22, h * (0.25 + i * 0.09));
    ctx.lineTo(w * 0.78, h * (0.25 + i * 0.09));
    ctx.stroke();
  }

  const imgData = ctx.getImageData(0, 0, w, h);
  const res = detectDocumentQuad(imgData, { isBookMode: false, maxDim: 320 });
  assert(!res.isFallback, 'Worksheet quad returned fallback unexpectedly');

  let maxErr = 0;
  for (let i = 0; i < 4; i++) {
    const err = Math.hypot(res.quad[i].x - trueCorners[i].x, res.quad[i].y - trueCorners[i].y);
    if (err > maxErr) maxErr = err;
  }
  assert(maxErr < 0.05, `Corner error too high (${maxErr.toFixed(4)} >= 0.05)`);
  return `Detected outer worksheet corners with max normalized error ${maxErr.toFixed(4)} (< 0.05).`;
}

// -------------------------------------------------------------------------
// Test 3: Highlight-Safe Color Filter (Anti-Overexposure & Pastel Safety)
// -------------------------------------------------------------------------
async function testHighlightSafeEnhance() {
  const w = 480;
  const h = 360;
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d');

  // Shadowed white paper background: 170 on left -> 235 on right
  const grad = ctx.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, 'rgb(170, 170, 170)');
  grad.addColorStop(1, 'rgb(235, 235, 235)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // Pastel Yellow Highlighter, Pastel Blue Box, Pastel Pink Ink
  ctx.fillStyle = 'rgb(250, 244, 155)';
  ctx.fillRect(40, 60, 110, 80);

  ctx.fillStyle = 'rgb(205, 232, 250)';
  ctx.fillRect(180, 60, 110, 80);

  ctx.fillStyle = 'rgb(250, 205, 220)';
  ctx.fillRect(320, 60, 110, 80);

  const srcImg = ctx.getImageData(0, 0, w, h);
  const out = enhanceImageData(srcImg, {
    filter: 'natural-color',
    strength: 65,
    exposure: 0,
  });

  const sampleRGB = (x, y) => {
    const i = (y * w + x) * 4;
    return [out.data[i], out.data[i + 1], out.data[i + 2]];
  };

  // Shadowed left gray paper lifted above 225 cleanly
  const shadowPaper = sampleRGB(20, 260);
  const shadowLum = 0.299 * shadowPaper[0] + 0.587 * shadowPaper[1] + 0.114 * shadowPaper[2];
  assert(shadowLum >= 225, `Shadow paper not lifted enough: ${shadowLum.toFixed(1)}`);

  // Verify ZERO clipped pure white [255,255,255] pixels anywhere!
  let clippedCount = 0;
  for (let i = 0; i < out.data.length; i += 4) {
    if (out.data[i] === 255 && out.data[i + 1] === 255 && out.data[i + 2] === 255) {
      clippedCount++;
    }
  }
  assert(clippedCount === 0, `Found ${clippedCount} overexposed [255,255,255] clipped pixels`);

  // Verify all 3 pastel patches retain chroma (maxC - minC >= 20)
  const patches = [
    { name: 'Yellow Highlighter', pt: [95, 100] },
    { name: 'Pastel Blue Box', pt: [235, 100] },
    { name: 'Pink Ink', pt: [375, 100] },
  ];
  const details = [];
  for (const p of patches) {
    const [r, g, b] = sampleRGB(p.pt[0], p.pt[1]);
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    assert(chroma >= 20, `${p.name} bleached! rgb=(${r},${g},${b}), chroma=${chroma}`);
    details.push(`${p.name}:(${r},${g},${b})`);
  }

  return `Shadow lifted to Y=${shadowLum.toFixed(1)}, 0 clipped white pixels, chroma preserved [${details.join(', ')}].`;
}

// -------------------------------------------------------------------------
// Test 4: Book Spread Gutter Detection & Split (LTR & RTL)
// -------------------------------------------------------------------------
async function testBookGutterSplit() {
  const w = 640;
  const h = 440;
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d');

  ctx.fillStyle = '#eff1f5';
  ctx.fillRect(0, 0, w, h);

  // Darkened spine crease slightly right of center (x = 0.515)
  const spineX = w * 0.515;
  const spineGrad = ctx.createLinearGradient(spineX - 24, 0, spineX + 24, 0);
  spineGrad.addColorStop(0, 'rgba(0,0,0,0)');
  spineGrad.addColorStop(0.5, 'rgba(30,35,45,0.5)');
  spineGrad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = spineGrad;
  ctx.fillRect(spineX - 24, 0, 48, h);

  // Distinct color markers on left vs right page to prove order
  ctx.fillStyle = '#dc2626'; // Left = Red block
  ctx.fillRect(80, 150, 80, 80);
  ctx.fillStyle = '#2563eb'; // Right = Blue block
  ctx.fillRect(w - 160, 150, 80, 80);

  const spreadImg = ctx.getImageData(0, 0, w, h);
  const gutter = detectBookGutter(spreadImg);
  assert(
    gutter >= 0.46 && gutter <= 0.55,
    `Gutter out of expected range [0.46..0.55]: ${gutter.toFixed(3)}`
  );

  const ltr = splitBookImageData(spreadImg, { gutterRatio: gutter, direction: 'ltr' });
  const rtl = splitBookImageData(spreadImg, { gutterRatio: gutter, direction: 'rtl' });

  const hasColor = (imgData, target) => {
    let hits = 0;
    for (let i = 0; i < imgData.data.length; i += 4) {
      const r = imgData.data[i];
      const g = imgData.data[i + 1];
      const b = imgData.data[i + 2];
      if (target === 'red' && r > 180 && b < 80) hits++;
      if (target === 'blue' && b > 180 && r < 80) hits++;
    }
    return hits > 100;
  };

  assert(hasColor(ltr[0], 'red') && hasColor(ltr[1], 'blue'), 'LTR split order wrong');
  assert(hasColor(rtl[0], 'blue') && hasColor(rtl[1], 'red'), 'RTL split order wrong');

  return `Gutter detected at ${(gutter * 100).toFixed(1)}%, LTR=[Left,Right] and RTL=[Right,Left] verified.`;
}

// -------------------------------------------------------------------------
// Test 5: Binary PDF 1.4 Output + Duplex Even-Page Blank Padding
// -------------------------------------------------------------------------
async function testPdfWriterAndEvenPadding() {
  const c = makeCanvas(240, 320);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 240, 320);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(30, 40, 180, 24);
  const jpegBytes = await canvasToJpegBytes(c, 0.85);

  const threePages = [
    { jpegBytes, width: 240, height: 320 },
    { jpegBytes, width: 240, height: 320 },
    { jpegBytes, width: 240, height: 320 },
  ];

  const evenRes = buildPdfFromJpegPages(threePages, {
    pageMode: 'a4-fit',
    padToEven: true,
    title: 'Selftest_Duplex',
  });
  assert(evenRes.finalPageCount === 4, `Expected 4 pages, got ${evenRes.finalPageCount}`);
  assert(evenRes.paddedBlankCount === 1, `Expected 1 padded blank, got ${evenRes.paddedBlankCount}`);

  const oddRes = buildPdfFromJpegPages(threePages, {
    pageMode: 'a4-fit',
    padToEven: false,
    title: 'Selftest_NoPad',
  });
  assert(oddRes.finalPageCount === 3, `Expected 3 pages, got ${oddRes.finalPageCount}`);

  const head = new TextDecoder('ascii').decode(evenRes.pdfBytes.slice(0, 8));
  const tail = new TextDecoder('ascii').decode(evenRes.pdfBytes.slice(-16));
  assert(head === '%PDF-1.4', `Bad PDF header: ${head}`);
  assert(tail.includes('%%EOF'), `Missing %%EOF trailer: ${tail}`);

  // Also test perspective warp helper sanity
  const warped = warpPerspectiveToImageData(
    ctx.getImageData(0, 0, 240, 320),
    [
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.1 },
      { x: 0.9, y: 0.9 },
      { x: 0.1, y: 0.9 },
    ],
    400
  );
  assert(warped.width > 100 && warped.height > 100, 'Perspective warp output invalid');

  return `3 pages -> padToEven=true emitted 4-page %PDF-1.4 (${evenRes.pdfBytes.byteLength} bytes), padToEven=false emitted 3 pages.`;
}

// -------------------------------------------------------------------------
// Test 6: Auto-Shutter 3s Countdown, Motion Reset & Page-Turn Re-Arm
// -------------------------------------------------------------------------
async function testAutoShutter3s() {
  const auto = new AutoShutterController({ holdDurationMs: 3000 });
  const qA = [
    { x: 0.1, y: 0.1 },
    { x: 0.9, y: 0.1 },
    { x: 0.9, y: 0.9 },
    { x: 0.1, y: 0.9 },
  ];

  // Create two distinct synthetic page images (Page 1 bright sheet vs Page 2 darker diagram)
  const makePageImg = (bg, barColor) => {
    const c = makeCanvas(160, 200);
    const ctx = c.getContext('2d');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 160, 200);
    ctx.fillStyle = barColor;
    ctx.fillRect(30, 50, 100, 80);
    return ctx.getImageData(0, 0, 160, 200);
  };
  const page1Img = makePageImg('#f1f5f9', '#1e293b');
  const page2Img = makePageImg('#cbd5e1', '#0f766e');
  const fp1 = computeQuadPatchFingerprint(page1Img, qA);
  const fp2 = computeQuadPatchFingerprint(page2Img, qA);

  // 1. Fallback / low-score detection must NOT start countdown
  let step = auto.update({
    nowMs: 100,
    detection: { quad: qA, score: 0, isFallback: true },
    stabilizerResult: { quad: qA, status: 'fallback' },
    fingerprint: fp1,
  });
  assert(step.state === 'searching', `Expected searching on fallback, got ${step.state}`);

  // 2. Accurate stable detection triggers 3.0s countdown -> 3 -> 2 -> 1 -> fired
  const goodDet = { quad: qA, score: 0.82, isFallback: false };
  const stableRes = { quad: qA, status: 'stable', stableFrames: 5 };

  step = auto.update({ nowMs: 1000, detection: goodDet, stabilizerResult: stableRes, fingerprint: fp1 });
  assert(step.state === 'counting' && step.remainingSec === 3, `Expected counting 3s, got ${JSON.stringify(step)}`);

  step = auto.update({ nowMs: 2050, detection: goodDet, stabilizerResult: stableRes, fingerprint: fp1 });
  assert(step.state === 'counting' && step.remainingSec === 2, `Expected counting 2s, got ${JSON.stringify(step)}`);

  step = auto.update({ nowMs: 3100, detection: goodDet, stabilizerResult: stableRes, fingerprint: fp1 });
  assert(step.state === 'counting' && step.remainingSec === 1, `Expected counting 1s, got ${JSON.stringify(step)}`);

  step = auto.update({ nowMs: 3900, detection: goodDet, stabilizerResult: stableRes, fingerprint: fp1 });
  assert(step.state === 'counting' && step.remainingSec === 1, `Expected counting before 3000ms elapsed, got ${step.state}`);

  step = auto.update({ nowMs: 4000, detection: goodDet, stabilizerResult: stableRes, fingerprint: fp1 });
  assert(step.state === 'fired', `Expected fired at 3000ms elapsed, got ${step.state}`);

  // 3. Same unchanged page must stay in waiting-flip (never double-fire)
  step = auto.update({ nowMs: 4500, detection: goodDet, stabilizerResult: stableRes, fingerprint: fp1 });
  assert(step.state === 'waiting-flip', `Expected waiting-flip at 4500ms, got ${step.state}`);
  step = auto.update({ nowMs: 9000, detection: goodDet, stabilizerResult: stableRes, fingerprint: fp1 });
  assert(step.state === 'waiting-flip', `Must not re-fire on unchanged page at 9000ms, got ${step.state}`);

  // 4. Flipping to page 2 re-arms on the flip transition frame, then starts counting once page 2 settles;
  //    mid-countdown movement (>0.04 drift) resets countdown; holding steady 3s fires #2
  step = auto.update({ nowMs: 9200, detection: goodDet, stabilizerResult: stableRes, fingerprint: fp2 });
  assert(step.state === 'searching', `Expected re-arm searching on flip transition frame, got ${step.state}`);
  step = auto.update({ nowMs: 9360, detection: goodDet, stabilizerResult: stableRes, fingerprint: fp2 });
  assert(step.state === 'counting' && step.remainingSec === 3, `Expected re-armed counting on settled page 2, got ${step.state}`);

  // Sudden camera drift mid-countdown must reset!
  const shiftedQuad = qA.map((p) => ({ x: p.x + 0.06, y: p.y + 0.06 }));
  step = auto.update({
    nowMs: 10500,
    detection: { quad: shiftedQuad, score: 0.8, isFallback: false },
    stabilizerResult: { quad: shiftedQuad, status: 'stable' },
    fingerprint: fp2,
  });
  assert(step.state === 'searching', `Expected reset to searching on >2.5% drift, got ${step.state}`);

  // Hold steady on new position for 3000ms -> fires shot #2
  auto.update({ nowMs: 11000, detection: { quad: shiftedQuad, score: 0.8, isFallback: false }, stabilizerResult: { quad: shiftedQuad, status: 'stable' }, fingerprint: fp2 });
  step = auto.update({ nowMs: 14000, detection: { quad: shiftedQuad, score: 0.8, isFallback: false }, stabilizerResult: { quad: shiftedQuad, status: 'stable' }, fingerprint: fp2 });
  assert(step.state === 'fired', `Expected shot #2 to fire after steady 3s, got ${step.state}`);

  return 'Fallback ignored, 3->2->1s countdown fired at 3000ms, duplicate blocked until page flip, mid-countdown drift reset, shot #2 fired.';
}

// -------------------------------------------------------------------------
// Test 7: Tough Real-World Lighting & Desk Edge Detection Matrix
// -------------------------------------------------------------------------
async function testToughEdgeMatrix() {
  const w = 600;
  const h = 800;

  const evalCase = (name, corners, drawFn, expectFallback = false) => {
    const c = makeCanvas(w, h);
    const ctx = c.getContext('2d');
    drawFn(ctx);
    const imgData = ctx.getImageData(0, 0, w, h);
    const res = detectDocumentQuad(imgData, { isBookMode: false, maxDim: 360 });
    if (expectFallback) {
      assert(res.isFallback, `${name}: expected isFallback=true on empty desk, got quad=${JSON.stringify(res.quad)} score=${res.score}`);
      return `${name}: rejected (fallback)`;
    }
    assert(!res.isFallback, `${name}: returned fallback unexpectedly`);
    let maxErr = 0;
    for (let i = 0; i < 4; i++) {
      const err = Math.hypot(res.quad[i].x - corners[i].x, res.quad[i].y - corners[i].y);
      if (err > maxErr) maxErr = err;
    }
    assert(maxErr < 0.05, `${name}: corner error ${maxErr.toFixed(4)} >= 0.05 (detected=${JSON.stringify(res.quad)})`);
    return `${name}: err=${maxErr.toFixed(4)}`;
  };

  const tracePoly = (ctx, corners) => {
    ctx.beginPath();
    ctx.moveTo(corners[0].x * w, corners[0].y * h);
    for (let i = 1; i < 4; i++) ctx.lineTo(corners[i].x * w, corners[i].y * h);
    ctx.closePath();
  };

  const reports = [];

  // Case A: White paper (#eef0f3) on light cream desk (#e4dfd5) with thin perimeter shadow (#bec2c9)
  const cA = [
    { x: 0.14, y: 0.11 },
    { x: 0.86, y: 0.13 },
    { x: 0.88, y: 0.89 },
    { x: 0.12, y: 0.87 },
  ];
  reports.push(
    evalCase('WhiteOnCream', cA, (ctx) => {
      ctx.fillStyle = '#e4dfd5';
      ctx.fillRect(0, 0, w, h);
      tracePoly(ctx, cA);
      ctx.lineWidth = 5;
      ctx.strokeStyle = '#bec2c9';
      ctx.stroke();
      ctx.fillStyle = '#eef0f3';
      ctx.fill();
      ctx.fillStyle = '#1e293b';
      for (let r = 0; r < 8; r++) {
        ctx.fillRect(w * 0.22, h * (0.24 + r * 0.07), w * 0.56, 5);
      }
    })
  );

  // Case B: Heavy diagonal shadow (#f0f2f5 top-left -> #888e96 bottom-right) on wood desk (#4a3728)
  const cB = [
    { x: 0.12, y: 0.10 },
    { x: 0.87, y: 0.12 },
    { x: 0.89, y: 0.88 },
    { x: 0.10, y: 0.86 },
  ];
  reports.push(
    evalCase('HeavyDiagShadow', cB, (ctx) => {
      ctx.fillStyle = '#4a3728';
      ctx.fillRect(0, 0, w, h);
      tracePoly(ctx, cB);
      const grad = ctx.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, '#f0f2f5');
      grad.addColorStop(0.55, '#c4cad1');
      grad.addColorStop(1, '#888e96');
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.fillStyle = '#111827';
      ctx.fillRect(w * 0.24, h * 0.30, w * 0.50, 8);
    })
  );

  // Case C: Close-up paper filling ~85% of frame (corners at 0.04..0.96)
  const cC = [
    { x: 0.04, y: 0.04 },
    { x: 0.96, y: 0.05 },
    { x: 0.95, y: 0.96 },
    { x: 0.05, y: 0.95 },
  ];
  reports.push(
    evalCase('CloseUp85Pct', cC, (ctx) => {
      ctx.fillStyle = '#332922';
      ctx.fillRect(0, 0, w, h);
      tracePoly(ctx, cC);
      ctx.fillStyle = '#f1f5f9';
      ctx.fill();
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 3;
      ctx.strokeRect(w * 0.16, h * 0.20, w * 0.68, h * 0.56);
    })
  );

  // Case D: Dark navy book cover (#243b6b) on bright white desk (#eaedf0)
  const cD = [
    { x: 0.13, y: 0.12 },
    { x: 0.86, y: 0.11 },
    { x: 0.88, y: 0.87 },
    { x: 0.12, y: 0.88 },
  ];
  reports.push(
    evalCase('DarkCoverOnWhite', cD, (ctx) => {
      ctx.fillStyle = '#eaedf0';
      ctx.fillRect(0, 0, w, h);
      tracePoly(ctx, cD);
      ctx.fillStyle = '#243b6b';
      ctx.fill();
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(w * 0.26, h * 0.28, w * 0.48, 22);
    })
  );

  // Case E: Empty desk with wood grain lines and NO paper -> must return fallback
  reports.push(
    evalCase('EmptyWoodDesk', cA, (ctx) => {
      ctx.fillStyle = '#5c4433';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#4e3829';
      for (let y = 20; y < h; y += 36) {
        ctx.fillRect(0, y, w, 4);
      }
    }, true)
  );

  return reports.join(' | ');
}

// -------------------------------------------------------------------------
// Test 8: Handheld Dense-Text Video Stream Stability & 3s Auto-Shutter
// -------------------------------------------------------------------------
async function testHandheldDenseTextStream() {
  const mw = 600;
  const mh = 800;
  const master = makeCanvas(mw, mh);
  const mctx = master.getContext('2d');

  // Light cream/wood desk (#cfc6b8)
  mctx.fillStyle = '#cfc6b8';
  mctx.fillRect(0, 0, mw, mh);

  // Outer paper polygon with subtle perimeter rim
  const corners = [
    { x: 0.13, y: 0.10 },
    { x: 0.87, y: 0.11 },
    { x: 0.88, y: 0.90 },
    { x: 0.12, y: 0.89 },
  ];
  mctx.beginPath();
  mctx.moveTo(corners[0].x * mw, corners[0].y * mh);
  for (let i = 1; i < 4; i++) mctx.lineTo(corners[i].x * mw, corners[i].y * mh);
  mctx.closePath();
  mctx.lineWidth = 4;
  mctx.strokeStyle = '#aba396';
  mctx.stroke();
  mctx.fillStyle = '#f2f4f8';
  mctx.fill();

  // Dense 32-line exam text + bold black inner question box
  mctx.fillStyle = '#0f172a';
  for (let row = 0; row < 32; row++) {
    const y = mh * (0.145 + row * 0.022);
    const barW = mw * (0.46 + ((row * 17) % 18) * 0.01);
    mctx.fillRect(mw * 0.18, y, barW, 4);
  }
  mctx.strokeStyle = '#090d16';
  mctx.lineWidth = 4;
  mctx.strokeRect(mw * 0.22, mh * 0.26, mw * 0.56, mh * 0.44);

  const fw = 360;
  const fh = 480;
  const frameCanvas = makeCanvas(fw, fh);
  const fctx = frameCanvas.getContext('2d', { willReadFrequently: true });

  const stab = new QuadStabilizer({ isBookMode: false });
  const auto = new AutoShutterController({ holdDurationMs: 3000 });

  let latchedPrevQuad = null;
  let postLatchJitter = 0;
  let firedCount = 0;
  let firedAtMs = -1;
  let finalStateAfterFire = '';
  let maxOuterErr = 0;
  let validDetCount = 0;
  let stableCount = 0;
  let countingCount = 0;
  let prevFp = null;
  let maxCalmMad = 0;

  let seed = 1337;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed & 0xff) / 255;
  };

  for (let f = 0; f < 35; f++) {
    const nowMs = f * 120;
    if (f === 12 || f === 20) {
      // Transient blank/glare autofocus blip frame
      fctx.fillStyle = '#e2e6ec';
      fctx.fillRect(0, 0, fw, fh);
    } else {
      const dx = Math.sin(f * 1.9) * 2.4;
      const dy = Math.cos(f * 2.3) * 2.4;
      fctx.fillStyle = '#cfc6b8';
      fctx.fillRect(0, 0, fw, fh);
      fctx.drawImage(master, dx, dy, fw, fh);
    }

    const imgData = fctx.getImageData(0, 0, fw, fh);
    // Deterministic sensor noise +-5 RGB
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      const n = ((nextRand() - 0.5) * 10) | 0;
      d[i] = Math.max(0, Math.min(255, d[i] + n));
      d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + n));
      d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + n));
    }

    const det = detectDocumentQuad(imgData, {
      isBookMode: false,
      maxDim: 360,
      prevQuad: stab.hasDetection ? stab.currentQuad : null,
    });
    if (!det.isFallback) validDetCount++;
    const stabRes = stab.update(det);
    if (stabRes.status === 'stable') stableCount++;
    const fp = computeFrameGridFingerprint(imgData);
    if (prevFp && f !== 12 && f !== 13 && f !== 20 && f !== 21) {
      const mad = fingerprintMad(fp, prevFp);
      if (mad > maxCalmMad) maxCalmMad = mad;
    }
    prevFp = fp;
    const autoStep = auto.update({
      nowMs,
      detection: det,
      stabilizerResult: stabRes,
      fingerprint: fp,
      isFrameLocked: false,
    });
    if (autoStep.state === 'counting') countingCount++;

    if (f >= 3) {
      if (latchedPrevQuad) {
        const j = maxCornerDrift(stabRes.quad, latchedPrevQuad);
        if (j > postLatchJitter) postLatchJitter = j;
      }
      latchedPrevQuad = stabRes.quad.map((p) => ({ x: p.x, y: p.y }));
    }

    if (autoStep.state === 'fired') {
      firedCount++;
      firedAtMs = nowMs;
      for (let i = 0; i < 4; i++) {
        const err = Math.hypot(stabRes.quad[i].x - corners[i].x, stabRes.quad[i].y - corners[i].y);
        if (err > maxOuterErr) maxOuterErr = err;
      }
    } else if (firedCount > 0) {
      finalStateAfterFire = autoStep.state;
    }
  }

  assert(
    firedCount === 1,
    `Expected 1 auto-shutter fire, got ${firedCount} (firedAtMs=${firedAtMs}, validDet=${validDetCount}/35, stable=${stableCount}, counting=${countingCount}, maxCalmMad=${maxCalmMad.toFixed(2)})`
  );
  assert(maxOuterErr < 0.04, `Outer worksheet corner error too high: ${maxOuterErr.toFixed(4)}`);
  assert(postLatchJitter === 0, `Expected 0.0000 post-latch jitter, got ${postLatchJitter.toFixed(5)}`);
  assert(finalStateAfterFire === 'waiting-flip', `Expected waiting-flip after fire, got ${finalStateAfterFire}`);

  return `35 noisy handheld dense-text frames (2 glare blips): postLatchJitter=0.0000, outerErr=${maxOuterErr.toFixed(4)}, fired once at ${firedAtMs}ms -> waiting-flip.`;
}

// -------------------------------------------------------------------------
// Runner
// -------------------------------------------------------------------------
// Keep the actual review markup and stylesheet but do not run the camera app.
async function testReviewToolbar() {
  const response = await fetch('../index.html');
  assert(response.ok, 'Cannot load the review page');
  const template = new DOMParser().parseFromString(await response.text(), 'text/html');
  const review = template.getElementById('view-review');
  const css = template.querySelector('link[rel="stylesheet"]');
  assert(review && css, 'Review page or stylesheet missing');
  review.classList.remove('hidden');
  const grid = review.querySelector('#pages-grid');
  for (let i = 0; i < 10; i++) {
    const card = template.createElement('div');
    card.className = 'page-card';
    card.innerHTML = '<div class="page-thumb-box"></div><div class="page-card-actions"><button class="icon-btn"></button></div>';
    grid.appendChild(card);
  }

  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.style.cssText = 'position:fixed; left:-2000px; top:0; border:0; visibility:hidden';
  frame.srcdoc = '<!doctype html><html lang="zh-HK"><body><div class="app-shell"></div></body></html>';
  try {
    await new Promise(resolve => {
      frame.onload = resolve;
      document.body.appendChild(frame);
    });
    const doc = frame.contentDocument;
    doc.querySelector('.app-shell').appendChild(doc.importNode(review, true));
    const link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = new URL(css.getAttribute('href'), response.url).href;
    await new Promise((resolve, reject) => {
      link.onload = resolve;
      link.onerror = () => reject(new Error('Cannot load app stylesheet'));
      doc.head.appendChild(link);
    });
    const results = [];
    for (const [w, h] of [[375, 667], [390, 844], [430, 932]]) {
      frame.style.width = w + 'px';
      frame.style.height = h + 'px';
      frame.getBoundingClientRect();
      const scroller = doc.querySelector('.scroll-body');
      const bar = doc.querySelector('.batch-bar');
      const buttons = bar.querySelectorAll('button');
      assert(scroller.scrollHeight > scroller.clientHeight, 'Expected a long page grid');
      assert(buttons.length === 4, 'Missing review controls');
      const bounds = bar.getBoundingClientRect();
      for (const button of buttons) {
        const rect = button.getBoundingClientRect();
        assert(rect.height >= 32 && rect.top >= bounds.top && rect.bottom <= bounds.bottom,
          w + 'px: clipped ' + button.id + ', toolbar height = ' + bounds.height);
      }
      results.push(w + '×' + h + ' toolbar height ' + bounds.height + 'px');
    }
    return results.join(' · ');
  } finally {
    frame.remove();
  }
}

async function runAll() {
  const tests = [
    ['1. Stabilizer Anti-Jitter & Anti-Jump', testStabilizer],
    ['2. Worksheet Quad Detection (Dark Inner Table)', testWorksheetQuadDetection],
    ['3. Highlight-Safe Natural Color (Anti-Overexposure)', testHighlightSafeEnhance],
    ['4. Book Spread Gutter Detection & LTR/RTL Split', testBookGutterSplit],
    ['5. PDF-1.4 Writer + Even-Page Duplex Padding', testPdfWriterAndEvenPadding],
    ['6. Auto-Shutter 3s Countdown, Motion Reset & Page-Turn Re-Arm', testAutoShutter3s],
    ['7. Tough Real-World Lighting & Desk Edge Matrix', testToughEdgeMatrix],
    ['8. Handheld Dense-Text Video Stream Stability & 3s Auto-Shutter', testHandheldDenseTextStream],
  ];

  // Node's Canvas adapter does not implement browser layout.
  if (typeof HTMLIFrameElement !== 'undefined') {
    tests.push(['9. Review Toolbar at Three Mobile Viewports', testReviewToolbar]);
  }

  const resultsEl = document.getElementById('results');
  const summaryEl = document.getElementById('summary');
  let passed = 0;

  for (const [name, fn] of tests) {
    const card = document.createElement('div');
    card.className = 'case';
    try {
      const detail = await fn();
      passed++;
      card.innerHTML = `<span class="badge pass">PASS</span><strong>${name}</strong><pre>${detail}</pre>`;
    } catch (err) {
      card.innerHTML = `<span class="badge fail">FAIL</span><strong>${name}</strong><pre>${err?.stack || err}</pre>`;
    }
    resultsEl.appendChild(card);
  }

  const allPassed = passed === tests.length;
  summaryEl.className = `summary ${allPassed ? 'pass' : 'fail'}`;
  summaryEl.textContent = allPassed
    ? `PASS: ${passed}/${tests.length} automated tests succeeded.`
    : `FAIL: ${passed}/${tests.length} tests succeeded.`;

  window.__SELFTEST_SUMMARY__ = { passed, total: tests.length, allPassed };
}

runAll();
