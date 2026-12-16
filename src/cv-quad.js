/**
 * Multi-Cue Document Quad Detector (`src/cv-quad.js`)
 * Combines three physical hypotheses scored by directional Sobel edge alignment + RGB contrast:
 *   1. Inward 4-side edge-ray RANSAC (handles white-on-white / light-desk & dark-on-light scans)
 *   2. Illumination-compensated center color region (handles heavy diagonal shadows & colored covers)
 *   3. Multi-threshold luminance segmentation with zero-padded closing (fast classic backup)
 */

export function defaultQuadForMode(isBookMode = false) {
  if (isBookMode) {
    return [
      { x: 0.04, y: 0.12 },
      { x: 0.96, y: 0.12 },
      { x: 0.96, y: 0.88 },
      { x: 0.04, y: 0.88 },
    ];
  }
  return [
    { x: 0.08, y: 0.06 },
    { x: 0.92, y: 0.06 },
    { x: 0.92, y: 0.94 },
    { x: 0.08, y: 0.94 },
  ];
}

export function presetQuad(preset) {
  if (preset === 'book') {
    return defaultQuadForMode(true);
  }
  if (preset === 'full') {
    return [
      { x: 0.03, y: 0.03 },
      { x: 0.97, y: 0.03 },
      { x: 0.97, y: 0.97 },
      { x: 0.03, y: 0.97 },
    ];
  }
  return defaultQuadForMode(false);
}

export function cloneQuad(quad) {
  return quad.map((p) => ({ x: p.x, y: p.y }));
}

export function clampQuad(quad) {
  return quad.map((p) => ({
    x: Math.min(0.995, Math.max(0.005, p.x)),
    y: Math.min(0.995, Math.max(0.005, p.y)),
  }));
}

/**
 * Orders 4 points into [TL, TR, BR, BL] clockwise in screen coordinates.
 */
export function orderQuadCorners(points) {
  if (!points || points.length !== 4) {
    return defaultQuadForMode(false);
  }
  let cx = 0;
  let cy = 0;
  for (const p of points) {
    cx += p.x;
    cy += p.y;
  }
  cx /= 4;
  cy /= 4;

  const sorted = points
    .map((p) => ({
      x: p.x,
      y: p.y,
      angle: Math.atan2(p.y - cy, p.x - cx),
    }))
    .sort((a, b) => a.angle - b.angle);

  let bestIdx = 0;
  let bestSum = Infinity;
  for (let i = 0; i < 4; i++) {
    const s = sorted[i].x + sorted[i].y;
    if (s < bestSum) {
      bestSum = s;
      bestIdx = i;
    }
  }
  const ordered = [];
  for (let i = 0; i < 4; i++) {
    const pt = sorted[(bestIdx + i) % 4];
    ordered.push({ x: pt.x, y: pt.y });
  }
  return ordered;
}

export function quadArea(quad) {
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const p1 = quad[i];
    const p2 = quad[(i + 1) % 4];
    area += p1.x * p2.y - p2.x * p1.y;
  }
  return Math.abs(area) * 0.5;
}

function interiorAngleDeg(a, b, c) {
  const v1x = a.x - b.x;
  const v1y = a.y - b.y;
  const v2x = c.x - b.x;
  const v2y = c.y - b.y;
  const n1 = Math.hypot(v1x, v1y);
  const n2 = Math.hypot(v2x, v2y);
  if (n1 < 1e-6 || n2 < 1e-6) return 0;
  const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (n1 * n2)));
  return (Math.acos(cos) * 180) / Math.PI;
}

export function isValidQuad(quad, minArea = 0.10, maxArea = 0.965) {
  if (!quad || quad.length !== 4) return false;
  const area = quadArea(quad);
  if (area < minArea || area > maxArea) return false;

  let sign = 0;
  const lens = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-6) return false;
    const curSign = cross > 0 ? 1 : -1;
    if (sign === 0) sign = curSign;
    else if (sign !== curSign) return false;

    const ang = interiorAngleDeg(a, b, c);
    if (ang < 38 || ang > 142) return false;

    const edgeLen = Math.hypot(b.x - a.x, b.y - a.y);
    if (edgeLen < 0.12) return false;
    lens[i] = edgeLen;
  }

  const r02 = lens[0] / Math.max(1e-6, lens[2]);
  const r13 = lens[1] / Math.max(1e-6, lens[3]);
  if (r02 < 0.40 || r02 > 2.5 || r13 < 0.40 || r13 > 2.5) return false;

  return true;
}

// =========================================================================
// Anti-Aliased Downscaling, 3x3 Smoothing & Color-Aware Sobel
// =========================================================================

function smooth3x3(src, w, h) {
  const tmp = new Uint16Array(w * h);
  const dst = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    tmp[row] = src[row];
    for (let x = 1; x < w - 1; x++) {
      tmp[row + x] = (src[row + x - 1] + (src[row + x] << 1) + src[row + x + 1] + 2) >> 2;
    }
    tmp[row + w - 1] = src[row + w - 1];
  }
  for (let x = 0; x < w; x++) dst[x] = tmp[x];
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      dst[row + x] = (tmp[row - w + x] + (tmp[row + x] << 1) + tmp[row + w + x] + 2) >> 2;
    }
  }
  const last = (h - 1) * w;
  for (let x = 0; x < w; x++) dst[last + x] = tmp[last + x];
  return dst;
}

function downsampleRGBL(imageData, maxDim = 360) {
  const srcW = imageData.width;
  const srcH = imageData.height;
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
  const w = Math.max(32, Math.round(srcW * scale));
  const h = Math.max(32, Math.round(srcH * scale));
  const n = w * h;
  const rawR = new Uint8Array(n);
  const rawG = new Uint8Array(n);
  const rawB = new Uint8Array(n);
  const rawL = new Uint8Array(n);
  const data = imageData.data;

  const stepX = srcW / w;
  const stepY = srcH / h;

  for (let y = 0; y < h; y++) {
    const sy0 = Math.min(srcH - 1, Math.floor((y + 0.25) * stepY));
    const sy1 = Math.min(srcH - 1, Math.floor((y + 0.75) * stepY));
    const dstOff = y * w;
    for (let x = 0; x < w; x++) {
      const sx0 = Math.min(srcW - 1, Math.floor((x + 0.25) * stepX));
      const sx1 = Math.min(srcW - 1, Math.floor((x + 0.75) * stepX));
      const i00 = (sy0 * srcW + sx0) * 4;
      const i10 = (sy0 * srcW + sx1) * 4;
      const i01 = (sy1 * srcW + sx0) * 4;
      const i11 = (sy1 * srcW + sx1) * 4;

      const r = (data[i00] + data[i10] + data[i01] + data[i11] + 2) >> 2;
      const g = (data[i00 + 1] + data[i10 + 1] + data[i01 + 1] + data[i11 + 1] + 2) >> 2;
      const b = (data[i00 + 2] + data[i10 + 2] + data[i01 + 2] + data[i11 + 2] + 2) >> 2;

      rawR[dstOff + x] = r;
      rawG[dstOff + x] = g;
      rawB[dstOff + x] = b;
      rawL[dstOff + x] = (77 * r + 150 * g + 29 * b) >> 8;
    }
  }

  return {
    R: smooth3x3(rawR, w, h),
    G: smooth3x3(rawG, w, h),
    B: smooth3x3(rawB, w, h),
    L: smooth3x3(rawL, w, h),
    w,
    h,
  };
}

function sobelAt(ch, idx, w) {
  const tl = ch[idx - w - 1];
  const tc = ch[idx - w];
  const tr = ch[idx - w + 1];
  const ml = ch[idx - 1];
  const mr = ch[idx + 1];
  const bl = ch[idx + w - 1];
  const bc = ch[idx + w];
  const br = ch[idx + w + 1];
  const gx = (-tl + tr - 2 * ml + 2 * mr - bl + br) * 0.25;
  const gy = (-tl - 2 * tc - tr + bl + 2 * bc + br) * 0.25;
  return [gx, gy];
}

function computeColorSobel(R, G, B, L, w, h) {
  const n = w * h;
  const mag = new Float32Array(n);
  const gxArr = new Float32Array(n);
  const gyArr = new Float32Array(n);
  const hist = new Int32Array(256);
  let borderCount = 0;
  const bx0 = Math.floor(w * 0.14);
  const bx1 = Math.ceil(w * 0.86);
  const by0 = Math.floor(h * 0.14);
  const by1 = Math.ceil(h * 0.86);

  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    const isRowBorder = y < by0 || y > by1;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      const [lx, ly] = sobelAt(L, idx, w);
      let bestGx = lx;
      let bestGy = ly;
      let bestM = Math.hypot(lx, ly);

      const [rx, ry] = sobelAt(R, idx, w);
      const rm = Math.hypot(rx, ry) * 0.85;
      if (rm > bestM) {
        bestM = rm;
        bestGx = rx * 0.85;
        bestGy = ry * 0.85;
      }

      const [gx, gy] = sobelAt(G, idx, w);
      const gm = Math.hypot(gx, gy) * 0.85;
      if (gm > bestM) {
        bestM = gm;
        bestGx = gx * 0.85;
        bestGy = gy * 0.85;
      }

      const [bx, by] = sobelAt(B, idx, w);
      const bm = Math.hypot(bx, by) * 0.85;
      if (bm > bestM) {
        bestM = bm;
        bestGx = bx * 0.85;
        bestGy = by * 0.85;
      }

      mag[idx] = bestM;
      gxArr[idx] = bestGx;
      gyArr[idx] = bestGy;
      if (isRowBorder || x < bx0 || x > bx1) {
        hist[Math.min(255, Math.round(bestM))]++;
        borderCount++;
      }
    }
  }

  let cum = 0;
  let borderP70 = 8;
  const target = borderCount * 0.70;
  for (let i = 0; i < 256; i++) {
    cum += hist[i];
    if (cum >= target) {
      borderP70 = i;
      break;
    }
  }
  const gradFloor = Math.min(14, Math.max(6.5, borderP70 * 0.85));
  return { mag, gxArr, gyArr, gradFloor };
}

function isSymmetricInkStroke(R, G, B, L, w, h, x, y, nx, ny) {
  if (x < 0 || x >= w || y < 0 || y >= h) return false;
  const ix = Math.round(x + nx * 5);
  const iy = Math.round(y + ny * 5);
  const ox = Math.round(x - nx * 5);
  const oy = Math.round(y - ny * 5);
  if (ix < 0 || ix >= w || iy < 0 || iy >= h || ox < 0 || ox >= w || oy < 0 || oy >= h) {
    return false;
  }
  const cLum = L[y * w + x];
  const iIdx = iy * w + ix;
  const oIdx = oy * w + ox;
  const minSideLum = Math.min(L[iIdx], L[oIdx]);
  if (cLum >= minSideLum - 32) return false;
  const sideColorDiff = Math.hypot(R[iIdx] - R[oIdx], G[iIdx] - G[oIdx], B[iIdx] - B[oIdx]);
  return sideColorDiff < 15;
}

// =========================================================================
// Zero-Padded Morphological Closing & Hull/Line-Intersection Extraction
// =========================================================================

function morphStepPadded(src, pw, ph, radius, isDilate) {
  const tmp = new Uint8Array(pw * ph);
  const out = new Uint8Array(pw * ph);
  const target = isDilate ? 1 : 0;
  const fallback = isDilate ? 0 : 1;

  for (let y = 0; y < ph; y++) {
    const row = y * pw;
    for (let x = 0; x < pw; x++) {
      let hit = fallback;
      const xStart = Math.max(0, x - radius);
      const xEnd = Math.min(pw - 1, x + radius);
      for (let kx = xStart; kx <= xEnd; kx++) {
        if (src[row + kx] === target) {
          hit = target;
          break;
        }
      }
      tmp[row + x] = hit;
    }
  }

  for (let y = 0; y < ph; y++) {
    const yStart = Math.max(0, y - radius);
    const yEnd = Math.min(ph - 1, y + radius);
    for (let x = 0; x < pw; x++) {
      let hit = fallback;
      for (let ky = yStart; ky <= yEnd; ky++) {
        if (tmp[ky * pw + x] === target) {
          hit = target;
          break;
        }
      }
      out[y * pw + x] = hit;
    }
  }
  return out;
}

function morphCloseZeroPadded(mask, w, h, radius) {
  const pad = radius + 1;
  const pw = w + 2 * pad;
  const ph = h + 2 * pad;
  const padded = new Uint8Array(pw * ph);
  for (let y = 0; y < h; y++) {
    padded.set(mask.subarray(y * w, y * w + w), (y + pad) * pw + pad);
  }
  const dilated = morphStepPadded(padded, pw, ph, radius, true);
  const eroded = morphStepPadded(dilated, pw, ph, radius, false);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    out.set(eroded.subarray((y + pad) * pw + pad, (y + pad) * pw + pad + w), y * w);
  }
  return out;
}

function findBestPaperComponent(mask, w, h) {
  const n = w * h;
  const labels = new Int32Array(n);
  const queue = new Int32Array(n);
  let labelId = 0;
  let bestBlob = null;
  let bestScore = -1;

  const cxMin = w * 0.22;
  const cxMax = w * 0.78;
  const cyMin = h * 0.22;
  const cyMax = h * 0.78;

  for (let i = 0; i < n; i++) {
    if (mask[i] === 0 || labels[i] !== 0) continue;
    labelId++;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    labels[i] = labelId;

    let count = 0;
    let centerCount = 0;
    let minX = w;
    let maxX = 0;
    let minY = h;
    let maxY = 0;

    while (head < tail) {
      const cur = queue[head++];
      count++;
      const x = cur % w;
      const y = (cur / w) | 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x >= cxMin && x <= cxMax && y >= cyMin && y <= cyMax) {
        centerCount++;
      }

      if (x > 0 && mask[cur - 1] === 1 && labels[cur - 1] === 0) {
        labels[cur - 1] = labelId;
        queue[tail++] = cur - 1;
      }
      if (x + 1 < w && mask[cur + 1] === 1 && labels[cur + 1] === 0) {
        labels[cur + 1] = labelId;
        queue[tail++] = cur + 1;
      }
      if (y > 0 && mask[cur - w] === 1 && labels[cur - w] === 0) {
        labels[cur - w] = labelId;
        queue[tail++] = cur - w;
      }
      if (y + 1 < h && mask[cur + w] === 1 && labels[cur + w] === 0) {
        labels[cur + w] = labelId;
        queue[tail++] = cur + w;
      }
    }

    const areaFrac = count / n;
    if (areaFrac < 0.09 || areaFrac > 0.97) continue;
    const centerBonus = centerCount / Math.max(1, count);
    const score = areaFrac * (0.45 + centerBonus);
    if (score > bestScore) {
      bestScore = score;
      bestBlob = { labelId, minX, maxX, minY, maxY };
    }
  }

  if (!bestBlob) return [];
  const boundary = [];
  const tid = bestBlob.labelId;
  for (let y = bestBlob.minY; y <= bestBlob.maxY; y++) {
    const row = y * w;
    for (let x = bestBlob.minX; x <= bestBlob.maxX; x++) {
      const idx = row + x;
      if (labels[idx] !== tid) continue;
      if (
        x === 0 ||
        x === w - 1 ||
        y === 0 ||
        y === h - 1 ||
        labels[idx - 1] !== tid ||
        labels[idx + 1] !== tid ||
        labels[idx - w] !== tid ||
        labels[idx + w] !== tid
      ) {
        boundary.push({ x, y });
      }
    }
  }
  return boundary;
}

function convexHull(points) {
  if (points.length <= 3) return points.slice();
  const pts = points.slice().sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function simplifyHullToQuad(hull) {
  if (hull.length < 4) return null;
  const poly = hull.slice();
  const triArea = (a, b, c) =>
    Math.abs((a.x - c.x) * (b.y - a.y) - (a.x - b.x) * (c.y - a.y)) * 0.5;

  while (poly.length > 4) {
    let minArea = Infinity;
    let minIdx = 0;
    const len = poly.length;
    for (let i = 0; i < len; i++) {
      const prev = poly[(i - 1 + len) % len];
      const cur = poly[i];
      const next = poly[(i + 1) % len];
      const a = triArea(prev, cur, next);
      if (a < minArea) {
        minArea = a;
        minIdx = i;
      }
    }
    poly.splice(minIdx, 1);
  }
  return poly;
}

/**
 * Total least squares line fit: a*x + b*y + c = 0 with a^2 + b^2 = 1.
 */
function fitLineTLS(pts) {
  const m = pts.length;
  if (m < 2) return null;
  let mx = 0;
  let my = 0;
  for (const p of pts) {
    mx += p.x;
    my += p.y;
  }
  mx /= m;
  my /= m;

  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const p of pts) {
    const dx = p.x - mx;
    const dy = p.y - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  // Normal direction corresponds to smallest eigenvalue of [[sxx, sxy], [sxy, syy]]
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  // Tangent is (cos theta, sin theta), normal is (-sin theta, cos theta)
  const a = -Math.sin(theta);
  const b = Math.cos(theta);
  const c = -(a * mx + b * my);
  return { a, b, c };
}

function intersectLines(L1, L2) {
  if (!L1 || !L2) return null;
  const det = L1.a * L2.b - L2.a * L1.b;
  if (Math.abs(det) < 1e-5) return null;
  const x = (L1.b * L2.c - L2.b * L1.c) / det;
  const y = (L2.a * L1.c - L1.a * L2.c) / det;
  return { x, y };
}

function refineQuadWithSideLines(boundary, coarsePx) {
  const sideLines = [];
  for (let i = 0; i < 4; i++) {
    const p1 = coarsePx[i];
    const p2 = coarsePx[(i + 1) % 4];
    const ex = p2.x - p1.x;
    const ey = p2.y - p1.y;
    const elen = Math.hypot(ex, ey);
    if (elen < 10) return coarsePx;
    const ux = ex / elen;
    const uy = ey / elen;

    const sidePts = [];
    for (const p of boundary) {
      const dx = p.x - p1.x;
      const dy = p.y - p1.y;
      const proj = (dx * ux + dy * uy) / elen;
      if (proj < 0.12 || proj > 0.88) continue;
      const perp = Math.abs(dx * -uy + dy * ux);
      if (perp <= 3.5) sidePts.push(p);
    }
    if (sidePts.length < 8) return coarsePx;
    const line = fitLineTLS(sidePts);
    if (!line) return coarsePx;
    sideLines.push(line);
  }

  const c0 = intersectLines(sideLines[3], sideLines[0]);
  const c1 = intersectLines(sideLines[0], sideLines[1]);
  const c2 = intersectLines(sideLines[1], sideLines[2]);
  const c3 = intersectLines(sideLines[2], sideLines[3]);
  if (!c0 || !c1 || !c2 || !c3) return coarsePx;

  const refined = [c0, c1, c2, c3];
  for (let i = 0; i < 4; i++) {
    if (Math.hypot(refined[i].x - coarsePx[i].x, refined[i].y - coarsePx[i].y) > 8) {
      return coarsePx;
    }
  }
  return refined;
}

function extractQuadFromMask(mask, w, h) {
  const boundary = findBestPaperComponent(mask, w, h);
  if (boundary.length < 16) return null;
  const hull = convexHull(boundary);
  const simplified = simplifyHullToQuad(hull);
  if (!simplified) return null;

  const coarsePx = orderQuadCorners(simplified);
  const refinedPx = refineQuadWithSideLines(boundary, coarsePx);
  const norm = orderQuadCorners(
    refinedPx.map((p) => ({
      x: Math.min(0.995, Math.max(0.005, p.x / (w - 1))),
      y: Math.min(0.995, Math.max(0.005, p.y / (h - 1))),
    }))
  );
  return norm;
}

// =========================================================================
// Generator 1: Inward 4-Side Edge-Ray RANSAC (White-on-White & High Contrast)
// =========================================================================

function fitDominantLinesRansac(pts, isHorizontal, maxLines = 2) {
  if (pts.length < 6) return [];
  const results = [];
  let remaining = pts.slice();

  for (let iter = 0; iter < maxLines; iter++) {
    if (remaining.length < 6) break;
    let bestScore = -1;
    let bestInliers = null;

    const m = remaining.length;
    for (let i = 0; i < m; i++) {
      for (let j = i + 1; j < m; j++) {
        const p1 = remaining[i];
        const p2 = remaining[j];
        if (Math.abs(p1.rayIdx - p2.rayIdx) < 3) continue;

        const dx = p2.x - p1.x;
        const dy = p2.y - p1.y;
        const len = Math.hypot(dx, dy);
        if (len < 10) continue;
        if (isHorizontal && Math.abs(dy) > Math.abs(dx) * 1.1) continue;
        if (!isHorizontal && Math.abs(dx) > Math.abs(dy) * 1.1) continue;

        const a = -dy / len;
        const b = dx / len;
        const c = -(a * p1.x + b * p1.y);

        const seenRays = new Set();
        const inliers = [];
        let score = 0;
        for (let k = 0; k < m; k++) {
          const pk = remaining[k];
          const dist = Math.abs(a * pk.x + b * pk.y + c);
          if (dist <= 2.4) {
            inliers.push(pk);
            if (!seenRays.has(pk.rayIdx)) {
              seenRays.add(pk.rayIdx);
              score += 1 + 0.25 * (1 - pk.inwardFrac);
            }
          }
        }
        if (seenRays.size >= 7 && score > bestScore) {
          bestScore = score;
          bestInliers = inliers;
        }
      }
    }

    if (!bestInliers) break;
    const tls = fitLineTLS(bestInliers);
    if (!tls) break;
    results.push(tls);

    // Strip inliers of line1 to allow discovering a second candidate line
    const nextRem = [];
    for (const pk of remaining) {
      if (Math.abs(tls.a * pk.x + tls.b * pk.y + tls.c) > 3.2) {
        nextRem.push(pk);
      }
    }
    remaining = nextRem;
  }
  return results;
}

function collectRayPeaks(img, rayVals, rayCoords, rayIdx, floor, nx, ny) {
  const { R, G, B, L, w, h } = img;
  const len = rayVals.length;
  const peaks = [];
  for (let i = 2; i < len - 2; i++) {
    const v = rayVals[i];
    if (v < floor) continue;
    if (
      v >= rayVals[i - 1] &&
      v >= rayVals[i + 1] &&
      v >= rayVals[i - 2] &&
      v >= rayVals[i + 2]
    ) {
      const pt = rayCoords[i];
      if (isSymmetricInkStroke(R, G, B, L, w, h, pt.x, pt.y, nx, ny)) {
        continue;
      }
      const inwardFrac = i / Math.max(1, len - 1);
      peaks.push({
        x: pt.x,
        y: pt.y,
        rayIdx,
        inwardFrac,
        weight: v * (1 + 0.35 * (1 - inwardFrac)),
      });
    }
  }
  if (peaks.length <= 2) return peaks;
  // Always keep the outermost valid peak (closest to frame edge) plus the strongest peak
  const outermost = peaks[0];
  const byWeight = peaks.slice().sort((a, b) => b.weight - a.weight);
  const strongest = byWeight[0] !== outermost ? byWeight[0] : byWeight[1];
  return [outermost, strongest];
}

function candidatesFromInwardRays(img, sobel, w, h) {
  const { mag, gxArr, gyArr, gradFloor } = sobel;
  const floor = Math.max(6.5, gradFloor * 0.85);
  const numRays = 28;

  const leftPts = [];
  const rightPts = [];
  const topPts = [];
  const bottomPts = [];

  const maxDepthX = Math.floor(w * 0.46);
  const maxDepthY = Math.floor(h * 0.46);

  for (let r = 0; r < numRays; r++) {
    const ty = Math.round(h * (0.10 + (r / (numRays - 1)) * 0.80));
    // Left -> Right
    {
      const vals = [];
      const coords = [];
      for (let x = 2; x <= maxDepthX; x++) {
        const idx = ty * w + x;
        const gDir = Math.abs(gxArr[idx]) >= Math.abs(gyArr[idx]) * 0.7 ? mag[idx] : 0;
        vals.push(gDir);
        coords.push({ x, y: ty });
      }
      leftPts.push(...collectRayPeaks(img, vals, coords, r, floor, 1, 0));
    }
    // Right -> Left
    {
      const vals = [];
      const coords = [];
      for (let x = w - 3; x >= w - 1 - maxDepthX; x--) {
        const idx = ty * w + x;
        const gDir = Math.abs(gxArr[idx]) >= Math.abs(gyArr[idx]) * 0.7 ? mag[idx] : 0;
        vals.push(gDir);
        coords.push({ x, y: ty });
      }
      rightPts.push(...collectRayPeaks(img, vals, coords, r, floor, -1, 0));
    }

    const tx = Math.round(w * (0.10 + (r / (numRays - 1)) * 0.80));
    // Top -> Bottom
    {
      const vals = [];
      const coords = [];
      for (let y = 2; y <= maxDepthY; y++) {
        const idx = y * w + tx;
        const gDir = Math.abs(gyArr[idx]) >= Math.abs(gxArr[idx]) * 0.7 ? mag[idx] : 0;
        vals.push(gDir);
        coords.push({ x: tx, y });
      }
      topPts.push(...collectRayPeaks(img, vals, coords, r, floor, 0, 1));
    }
    // Bottom -> Top
    {
      const vals = [];
      const coords = [];
      for (let y = h - 3; y >= h - 1 - maxDepthY; y--) {
        const idx = y * w + tx;
        const gDir = Math.abs(gyArr[idx]) >= Math.abs(gxArr[idx]) * 0.7 ? mag[idx] : 0;
        vals.push(gDir);
        coords.push({ x: tx, y });
      }
      bottomPts.push(...collectRayPeaks(img, vals, coords, r, floor, 0, -1));
    }
  }

  const topLines = fitDominantLinesRansac(topPts, true, 2);
  const rightLines = fitDominantLinesRansac(rightPts, false, 2);
  const bottomLines = fitDominantLinesRansac(bottomPts, true, 2);
  const leftLines = fitDominantLinesRansac(leftPts, false, 2);

  const quads = [];
  for (const tL of topLines) {
    for (const rL of rightLines) {
      const tr = intersectLines(tL, rL);
      if (!tr) continue;
      for (const bL of bottomLines) {
        const br = intersectLines(bL, rL);
        if (!br) continue;
        for (const lL of leftLines) {
          const tl = intersectLines(tL, lL);
          const bl = intersectLines(bL, lL);
          if (!tl || !bl) continue;
          const norm = orderQuadCorners([
            { x: tl.x / (w - 1), y: tl.y / (h - 1) },
            { x: tr.x / (w - 1), y: tr.y / (h - 1) },
            { x: br.x / (w - 1), y: br.y / (h - 1) },
            { x: bl.x / (w - 1), y: bl.y / (h - 1) },
          ]);
          if (norm.every((p) => p.x >= -0.02 && p.x <= 1.02 && p.y >= -0.02 && p.y <= 1.02)) {
            quads.push(clampQuad(norm));
          }
        }
      }
    }
  }
  return quads;
}

// =========================================================================
// Generator 2: Illumination-Compensated Center Color Segmentation
// =========================================================================

function solveLinear3x3(A, b) {
  const M = [
    [A[0][0], A[0][1], A[0][2], b[0]],
    [A[1][0], A[1][1], A[1][2], b[1]],
    [A[2][0], A[2][1], A[2][2], b[2]],
  ];
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (piv !== col) [M[col], M[piv]] = [M[piv], M[col]];
    if (Math.abs(M[col][col]) < 1e-8) return null;
    const d = M[col][col];
    for (let c = col; c < 4; c++) M[col][c] /= d;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = M[r][col];
      for (let c = col; c < 4; c++) M[r][c] -= f * M[col][c];
    }
  }
  return [M[0][3], M[1][3], M[2][3]];
}

function medianOf(arr) {
  const s = arr.slice().sort((a, b) => a - b);
  return s[(s.length / 2) | 0] || 0;
}

function candidatesFromCenterColor(R, G, B, L, w, h, closeRadius) {
  const quads = [];
  const x0 = Math.floor(w * 0.25);
  const y0 = Math.floor(h * 0.25);
  const bw = Math.max(6, Math.floor((w * 0.5) / 3));
  const bh = Math.max(6, Math.floor((h * 0.5) / 3));

  const anchors = [];
  const allR = [];
  const allG = [];
  const allB = [];

  for (let by = 0; by < 3; by++) {
    for (let bx = 0; bx < 3; bx++) {
      const samples = [];
      const sy0 = y0 + by * bh;
      const sx0 = x0 + bx * bw;
      for (let y = sy0; y < sy0 + bh; y += 2) {
        const row = y * w;
        for (let x = sx0; x < sx0 + bw; x += 2) {
          const i = row + x;
          samples.push({ x, y, r: R[i], g: G[i], b: B[i], l: L[i] });
          allR.push(R[i]);
          allG.push(G[i]);
          allB.push(B[i]);
        }
      }
      if (samples.length === 0) continue;
      samples.sort((a, b) => a.l - b.l);
      const p78 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.78))];
      anchors.push(p78);
    }
  }

  if (anchors.length >= 6) {
    // Fit linear illumination plane L_hat(x, y) = a*nx + b*ny + c
    const A = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ];
    const rhs = [0, 0, 0];
    for (const a of anchors) {
      const nx = a.x / w;
      const ny = a.y / h;
      const v = [nx, ny, 1];
      for (let r = 0; r < 3; r++) {
        rhs[r] += v[r] * a.l;
        for (let c = 0; c < 3; c++) A[r][c] += v[r] * v[c];
      }
    }
    const plane = solveLinear3x3(A, rhs);
    if (plane) {
      const [pa, pb, pc] = plane;
      const drC = medianOf(anchors.map((a) => a.r - a.l));
      const dgC = medianOf(anchors.map((a) => a.g - a.l));
      const dbC = medianOf(anchors.map((a) => a.b - a.l));

      const anchorErrs = anchors.map((a) => {
        const lHat = pa * (a.x / w) + pb * (a.y / h) + pc;
        const dc = Math.hypot(a.r - a.l - drC, a.g - a.l - dgC, a.b - a.l - dbC);
        return dc * 1.25 + Math.abs(a.l - lHat) * 0.75;
      });
      const centerSpread = medianOf(anchorErrs);
      const tol1 = Math.max(18, Math.min(42, centerSpread * 2.5 + 8));
      const tol2 = Math.max(tol1 + 8, 32);

      const n = w * h;
      const distMap = new Float32Array(n);
      for (let y = 0; y < h; y++) {
        const ny = y / h;
        const row = y * w;
        for (let x = 0; x < w; x++) {
          const i = row + x;
          const lHat = pa * (x / w) + pb * ny + pc;
          const lum = L[i];
          const dc = Math.hypot(R[i] - lum - drC, G[i] - lum - dgC, B[i] - lum - dbC);
          distMap[i] = dc * 1.25 + Math.abs(lum - lHat) * 0.75;
        }
      }

      for (const tol of [tol1, tol2]) {
        const mask = new Uint8Array(n);
        for (let i = 0; i < n; i++) mask[i] = distMap[i] <= tol ? 1 : 0;
        const closed = morphCloseZeroPadded(mask, w, h, closeRadius);
        const q = extractQuadFromMask(closed, w, h);
        if (q) quads.push(q);
      }
    }
  }

  // Backup median-color mask for dark solid colored book covers on bright desks
  if (allR.length > 0) {
    const rMed = medianOf(allR);
    const gMed = medianOf(allG);
    const bMed = medianOf(allB);
    const n = w * h;
    const mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const d = Math.hypot(R[i] - rMed, G[i] - gMed, B[i] - bMed);
      mask[i] = d <= 34 ? 1 : 0;
    }
    const closed = morphCloseZeroPadded(mask, w, h, closeRadius);
    const q = extractQuadFromMask(closed, w, h);
    if (q) quads.push(q);
  }

  return quads;
}

// =========================================================================
// Generator 3: Multi-Threshold Luminance Region (Classic Fast Backup)
// =========================================================================

function candidatesFromLuminance(L, w, h, closeRadius) {
  const hist = new Int32Array(256);
  const n = w * h;
  for (let i = 0; i < n; i++) hist[L[i]]++;

  let sumAll = 0;
  for (let i = 0; i < 256; i++) sumAll += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let otsu = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = n - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const diff = mB - mF;
    const between = wB * wF * diff * diff;
    if (between > maxVar) {
      maxVar = between;
      otsu = t;
    }
  }

  let cum = 0;
  let p12 = 0;
  let p72 = 255;
  let got12 = false;
  for (let i = 0; i < 256; i++) {
    cum += hist[i];
    if (!got12 && cum >= n * 0.12) {
      p12 = i;
      got12 = true;
    }
    if (cum >= n * 0.72) {
      p72 = i;
      break;
    }
  }

  const spread = p72 - p12;
  if (spread < 10) return [];

  const midThresh = Math.min(otsu, Math.round(p12 + spread * 0.44));
  const thresholds = otsu === midThresh ? [otsu] : [midThresh, otsu];

  const quads = [];
  for (const th of thresholds) {
    const mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) mask[i] = L[i] >= th ? 1 : 0;
    const closed = morphCloseZeroPadded(mask, w, h, closeRadius);
    const q = extractQuadFromMask(closed, w, h);
    if (q) quads.push(q);
  }
  return quads;
}

// =========================================================================
// Unified Physical Edge-Alignment Scorer
// =========================================================================

function quadDriftDiag(a, b) {
  let maxD = 0;
  for (let i = 0; i < 4; i++) {
    const d = Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y) / Math.SQRT2;
    if (d > maxD) maxD = d;
  }
  return maxD;
}

function scoreQuadCandidate(quad, img, sobel, prevQuad = null) {
  if (!isValidQuad(quad, 0.10, 0.965)) return -1;

  const { R, G, B, L, w, h } = img;
  const { gxArr, gyArr, gradFloor } = sobel;
  const alignThresh = Math.max(6.5, gradFloor * 0.72);

  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25 * (w - 1);
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25 * (h - 1);

  const sideSupports = [];
  let alignedSum = 0;
  let rgbDiffSum = 0;
  let totalSamples = 0;

  for (let i = 0; i < 4; i++) {
    const p1 = { x: quad[i].x * (w - 1), y: quad[i].y * (h - 1) };
    const p2 = { x: quad[(i + 1) % 4].x * (w - 1), y: quad[(i + 1) % 4].y * (h - 1) };
    const ex = p2.x - p1.x;
    const ey = p2.y - p1.y;
    const elen = Math.hypot(ex, ey);
    if (elen < 6) return -1;

    let nx = -ey / elen;
    let ny = ex / elen;
    const mx = (p1.x + p2.x) * 0.5;
    const my = (p1.y + p2.y) * 0.5;
    if (nx * (cx - mx) + ny * (cy - my) < 0) {
      nx = -nx;
      ny = -ny;
    }

    let sideHits = 0;
    const steps = 24;
    for (let s = 0; s < steps; s++) {
      const t = 0.06 + (s / (steps - 1)) * 0.88;
      const bx = p1.x + ex * t;
      const by = p1.y + ey * t;

      let maxAligned = 0;
      if (!isSymmetricInkStroke(R, G, B, L, w, h, Math.round(bx), Math.round(by), nx, ny)) {
        for (let k = -2; k <= 2; k++) {
          const sx = Math.round(bx + nx * k);
          const sy = Math.round(by + ny * k);
          if (sx >= 1 && sx < w - 1 && sy >= 1 && sy < h - 1) {
            const idx = sy * w + sx;
            const aligned = Math.abs(gxArr[idx] * nx + gyArr[idx] * ny);
            if (aligned > maxAligned) maxAligned = aligned;
          }
        }
      }
      if (maxAligned >= alignThresh) sideHits++;
      alignedSum += maxAligned;

      const ix = Math.round(bx + nx * 3.5);
      const iy = Math.round(by + ny * 3.5);
      const ox = Math.round(bx - nx * 3.5);
      const oy = Math.round(by - ny * 3.5);
      if (ix >= 0 && ix < w && iy >= 0 && iy < h && ox >= 0 && ox < w && oy >= 0 && oy < h) {
        const iIdx = iy * w + ix;
        const oIdx = oy * w + ox;
        rgbDiffSum += Math.hypot(R[iIdx] - R[oIdx], G[iIdx] - G[oIdx], B[iIdx] - B[oIdx]);
      }
      totalSamples++;
    }
    sideSupports.push(sideHits / steps);
  }

  let strongSides = 0;
  let meanSupport = 0;
  for (const sup of sideSupports) {
    if (sup < 0.06) return -1;
    if (sup >= 0.32) strongSides++;
    meanSupport += sup;
  }
  meanSupport /= 4;

  if (strongSides < 3 || meanSupport < 0.42) return -1;

  const meanAligned = alignedSum / Math.max(1, totalSamples);
  const meanRgbDiff = rgbDiffSum / Math.max(1, totalSamples);
  if (meanAligned < 8.5 && meanRgbDiff < 8.0) return -1;

  const area = quadArea(quad);
  let score = Math.min(
    1,
    meanSupport * 0.48 +
      Math.min(1, meanAligned / 34) * 0.26 +
      Math.min(1, meanRgbDiff / 32) * 0.14 +
      Math.min(1, area / 0.48) * 0.12
  );

  if (prevQuad && score > 0) {
    const prevDrift = quadDriftDiag(quad, prevQuad);
    if (prevDrift < 0.075) {
      score = Math.min(1, score + 0.085 * (1 - prevDrift / 0.075));
    }
  }
  return score;
}

/**
 * Detects the outer document boundary in normalized [0..1] coordinates.
 * @param {ImageData} imageData
 * @param {{ isBookMode?: boolean, maxDim?: number, prevQuad?: Array<{x:number,y:number}>|null }} options
 * @returns {{ quad: Array<{x:number,y:number}>, score: number, isFallback: boolean }}
 */
export function detectDocumentQuad(imageData, options = {}) {
  const isBookMode = Boolean(options.isBookMode);
  const maxDim = options.maxDim || 360;
  const prevQuad = options.prevQuad || null;

  const img = downsampleRGBL(imageData, maxDim);
  const { R, G, B, L, w, h } = img;
  const sobel = computeColorSobel(R, G, B, L, w, h);
  const closeRadius = Math.max(4, Math.round(Math.min(w, h) * 0.025));

  const candidates = [
    ...candidatesFromInwardRays(img, sobel, w, h),
    ...candidatesFromCenterColor(R, G, B, L, w, h, closeRadius),
    ...candidatesFromLuminance(L, w, h, closeRadius),
  ];

  let bestQuad = null;
  let bestScore = -1;
  for (const q of candidates) {
    const s = scoreQuadCandidate(q, img, sobel, prevQuad);
    if (s > bestScore) {
      bestScore = s;
      bestQuad = q;
    }
  }

  if (!bestQuad || bestScore < 0.28) {
    return { quad: defaultQuadForMode(isBookMode), score: 0, isFallback: true };
  }

  return {
    quad: bestQuad,
    score: Number(bestScore.toFixed(3)),
    isFallback: false,
  };
}
