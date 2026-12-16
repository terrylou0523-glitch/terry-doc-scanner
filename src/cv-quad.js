/**
 * Document Quad Detector (`src/cv-quad.js`)
 * Multi-cue paper segmentation with morphological closing + convex hull
 * simplification to prevent snapping to inner worksheet tables or text boxes.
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
  // 'a4' default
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

  // Rotate so the top-left-most point (minimum x + y) is index 0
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

export function isValidQuad(quad, minArea = 0.16, maxArea = 0.97) {
  if (!quad || quad.length !== 4) return false;
  const area = quadArea(quad);
  if (area < minArea || area > maxArea) return false;

  // Check convexity (all cross products same sign) and angles
  let sign = 0;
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
    if (ang < 42 || ang > 138) return false;

    const edgeLen = Math.hypot(b.x - a.x, b.y - a.y);
    if (edgeLen < 0.14) return false;
  }
  return true;
}

function downscaleGrayscale(imageData, maxDim = 320) {
  const srcW = imageData.width;
  const srcH = imageData.height;
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
  const w = Math.max(32, Math.round(srcW * scale));
  const h = Math.max(32, Math.round(srcH * scale));
  const gray = new Uint8Array(w * h);
  const data = imageData.data;

  for (let y = 0; y < h; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y * srcH) / h));
    const rowOff = sy * srcW;
    const dstOff = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x * srcW) / w));
      const idx = (rowOff + sx) * 4;
      gray[dstOff + x] = (77 * data[idx] + 150 * data[idx + 1] + 29 * data[idx + 2]) >> 8;
    }
  }
  return { gray, w, h };
}

function gaussianBlur5x5(src, w, h) {
  const tmp = new Float32Array(w * h);
  const dst = new Uint8Array(w * h);
  const k = [1, 4, 6, 4, 1];

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let i = -2; i <= 2; i++) {
        const sx = Math.min(w - 1, Math.max(0, x + i));
        sum += src[row + sx] * k[i + 2];
      }
      tmp[row + x] = sum / 16;
    }
  }

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let i = -2; i <= 2; i++) {
        const sy = Math.min(h - 1, Math.max(0, y + i));
        sum += tmp[sy * w + x] * k[i + 2];
      }
      dst[y * w + x] = Math.round(sum / 16);
    }
  }
  return dst;
}

function computePaperThreshold(gray, w, h) {
  const hist = new Int32Array(256);
  const n = w * h;
  for (let i = 0; i < n; i++) hist[gray[i]]++;

  // Otsu threshold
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

  // Percentiles to avoid threshold drifting too high when paper covers >70% of frame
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

  // Border vs interior contrast estimate
  let borderSum = 0;
  let borderCnt = 0;
  const bx0 = Math.floor(w * 0.03);
  const bx1 = Math.floor(w * 0.97);
  const by0 = Math.floor(h * 0.03);
  const by1 = Math.floor(h * 0.97);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x <= bx0 || x >= bx1 || y <= by0 || y >= by1) {
        borderSum += gray[y * w + x];
        borderCnt++;
      }
    }
  }
  const borderMean = borderCnt > 0 ? borderSum / borderCnt : p12;
  const spread = p72 - p12;

  if (spread < 16) {
    return { thresh: otsu, contrastSpread: spread };
  }

  const midThresh = Math.min(otsu, Math.max(borderMean + 12, p12 + spread * 0.44));
  return { thresh: Math.round(midThresh), contrastSpread: spread };
}

function morphBinary(mask, w, h, radius, isDilate) {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  const target = isDilate ? 1 : 0;
  const fallback = isDilate ? 0 : 1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let hit = fallback;
      const xStart = Math.max(0, x - radius);
      const xEnd = Math.min(w - 1, x + radius);
      for (let kx = xStart; kx <= xEnd; kx++) {
        if (mask[row + kx] === target) {
          hit = target;
          break;
        }
      }
      tmp[row + x] = hit;
    }
  }

  for (let y = 0; y < h; y++) {
    const yStart = Math.max(0, y - radius);
    const yEnd = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      let hit = fallback;
      for (let ky = yStart; ky <= yEnd; ky++) {
        if (tmp[ky * w + x] === target) {
          hit = target;
          break;
        }
      }
      out[y * w + x] = hit;
    }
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

  const cxMin = w * 0.25;
  const cxMax = w * 0.75;
  const cyMin = h * 0.25;
  const cyMax = h * 0.75;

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
    if (areaFrac < 0.14 || areaFrac > 0.985) continue;
    // Favor components centered in the camera frame
    const centerBonus = centerCount / Math.max(1, count);
    const score = areaFrac * (0.5 + centerBonus);
    if (score > bestScore) {
      bestScore = score;
      bestBlob = { labelId, count, minX, maxX, minY, maxY };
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

/**
 * Visvalingam-style convex polygon decimation down to 4 dominant corners.
 * Minor edge bumps/rounded corners carry small triangle area and drop first.
 */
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

function measureEdgeContrast(gray, w, h, quadNorm) {
  let contrastSum = 0;
  let samples = 0;
  const cx = (quadNorm[0].x + quadNorm[1].x + quadNorm[2].x + quadNorm[3].x) * 0.25 * w;
  const cy = (quadNorm[0].y + quadNorm[1].y + quadNorm[2].y + quadNorm[3].y) * 0.25 * h;

  for (let i = 0; i < 4; i++) {
    const p1 = { x: quadNorm[i].x * w, y: quadNorm[i].y * h };
    const p2 = { x: quadNorm[(i + 1) % 4].x * w, y: quadNorm[(i + 1) % 4].y * h };
    const ex = p2.x - p1.x;
    const ey = p2.y - p1.y;
    const elen = Math.hypot(ex, ey);
    if (elen < 4) continue;
    // Unit normal pointing toward centroid
    let nx = -ey / elen;
    let ny = ex / elen;
    const mx = (p1.x + p2.x) * 0.5;
    const my = (p1.y + p2.y) * 0.5;
    if (nx * (cx - mx) + ny * (cy - my) < 0) {
      nx = -nx;
      ny = -ny;
    }

    const steps = 12;
    for (let s = 1; s < steps; s++) {
      const t = s / steps;
      const bx = p1.x + ex * t;
      const by = p1.y + ey * t;
      const ix = Math.round(bx + nx * 4);
      const iy = Math.round(by + ny * 4);
      const ox = Math.round(bx - nx * 4);
      const oy = Math.round(by - ny * 4);
      if (ix >= 0 && ix < w && iy >= 0 && iy < h && ox >= 0 && ox < w && oy >= 0 && oy < h) {
        contrastSum += gray[iy * w + ix] - gray[oy * w + ox];
        samples++;
      }
    }
  }
  return samples > 0 ? contrastSum / samples : 0;
}

/**
 * Detects the outer document boundary in normalized [0..1] coordinates.
 * @param {ImageData} imageData
 * @param {{ isBookMode?: boolean, maxDim?: number }} options
 * @returns {{ quad: Array<{x:number,y:number}>, score: number, isFallback: boolean }}
 */
export function detectDocumentQuad(imageData, options = {}) {
  const isBookMode = Boolean(options.isBookMode);
  const maxDim = options.maxDim || 320;
  const { gray, w, h } = downscaleGrayscale(imageData, maxDim);
  const blurred = gaussianBlur5x5(gray, w, h);

  const { thresh, contrastSpread } = computePaperThreshold(blurred, w, h);
  if (contrastSpread < 12) {
    return { quad: defaultQuadForMode(isBookMode), score: 0, isFallback: true };
  }

  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    mask[i] = blurred[i] >= thresh ? 1 : 0;
  }

  // Morphological closing bridges dark worksheet tables, grids & text lines
  const closeRadius = Math.max(4, Math.round(Math.min(w, h) * 0.025));
  const dilated = morphBinary(mask, w, h, closeRadius, true);
  const closed = morphBinary(dilated, w, h, closeRadius, false);

  const boundary = findBestPaperComponent(closed, w, h);
  if (boundary.length < 16) {
    return { quad: defaultQuadForMode(isBookMode), score: 0, isFallback: true };
  }

  const hull = convexHull(boundary);
  const rawQuadPx = simplifyHullToQuad(hull);
  if (!rawQuadPx) {
    return { quad: defaultQuadForMode(isBookMode), score: 0, isFallback: true };
  }

  const normQuad = orderQuadCorners(
    rawQuadPx.map((p) => ({
      x: Math.min(0.995, Math.max(0.005, p.x / (w - 1))),
      y: Math.min(0.995, Math.max(0.005, p.y / (h - 1))),
    }))
  );

  if (!isValidQuad(normQuad, 0.16, 0.97)) {
    return { quad: defaultQuadForMode(isBookMode), score: 0, isFallback: true };
  }

  const edgeContrast = measureEdgeContrast(blurred, w, h, normQuad);
  if (edgeContrast < 8) {
    return { quad: defaultQuadForMode(isBookMode), score: 0, isFallback: true };
  }

  const area = quadArea(normQuad);
  const score = Math.min(1, (edgeContrast / 55) * 0.65 + Math.min(1, area / 0.65) * 0.35);
  return {
    quad: normQuad,
    score: Number(score.toFixed(3)),
    isFallback: false,
  };
}
