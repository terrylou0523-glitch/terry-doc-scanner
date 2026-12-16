/**
 * Book Two-Page Gutter Detection & Split (`src/cv-book.js`)
 * Detects vertical spine shadow/crease in x ∈ [0.42, 0.58] and splits
 * a spread into 2 pages in either Left->Right or Right->Left reading order.
 */

import { createImageDataSafe } from './cv-warp.js';

/**
 * Estimates normalized gutter X position in [0.42, 0.58].
 */
export function detectBookGutter(imageData) {
  const w = imageData.width;
  const h = imageData.height;
  const data = imageData.data;

  const xMin = Math.max(1, Math.floor(w * 0.42));
  const xMax = Math.min(w - 2, Math.ceil(w * 0.58));
  const yStart = Math.floor(h * 0.08);
  const yEnd = Math.floor(h * 0.92);
  const yStep = Math.max(1, Math.floor((yEnd - yStart) / 140));

  const colMean = new Float32Array(w);
  const colVar = new Float32Array(w);

  // Measure a slightly wider range for baseline brightness comparison
  const refMin = Math.max(0, Math.floor(w * 0.34));
  const refMax = Math.min(w - 1, Math.ceil(w * 0.66));

  let maxMean = 0;
  for (let x = refMin; x <= refMax; x++) {
    let sum = 0;
    let sumSq = 0;
    let cnt = 0;
    for (let y = yStart; y < yEnd; y += yStep) {
      const i = (y * w + x) * 4;
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      sum += lum;
      sumSq += lum * lum;
      cnt++;
    }
    const m = sum / Math.max(1, cnt);
    const v = Math.max(0, sumSq / Math.max(1, cnt) - m * m);
    colMean[x] = m;
    colVar[x] = v;
    if (m > maxMean) maxMean = m;
  }

  let bestX = Math.round(w * 0.5);
  let bestScore = -Infinity;

  for (let x = xMin; x <= xMax; x++) {
    // 5-column smoothed mean around x
    let localMean = 0;
    let localVar = 0;
    let kCnt = 0;
    for (let k = -2; k <= 2; k++) {
      const xx = x + k;
      if (xx >= refMin && xx <= refMax) {
        localMean += colMean[xx];
        localVar += colVar[xx];
        kCnt++;
      }
    }
    localMean /= kCnt;
    localVar /= kCnt;

    // Spine crease is darker than surrounding paper AND has low vertical variance
    const darknessDrop = maxMean - localMean;
    const centerBias = 1 - Math.abs(x / w - 0.5) * 4;
    const lowTextPenalty = Math.sqrt(localVar) * 0.15;
    const score = darknessDrop + centerBias * 6 - lowTextPenalty;

    if (score > bestScore) {
      bestScore = score;
      bestX = x;
    }
  }

  return Math.max(0.42, Math.min(0.58, bestX / w));
}

function cropImageData(srcImageData, x0, x1) {
  const sw = srcImageData.width;
  const sh = srcImageData.height;
  const left = Math.max(0, Math.min(sw - 2, x0 | 0));
  const right = Math.max(left + 2, Math.min(sw, x1 | 0));
  const dw = right - left;

  const src = srcImageData.data;
  const out = new Uint8ClampedArray(dw * sh * 4);
  for (let y = 0; y < sh; y++) {
    const srcStart = (y * sw + left) * 4;
    const srcEnd = srcStart + dw * 4;
    out.set(src.subarray(srcStart, srcEnd), y * dw * 4);
  }
  return createImageDataSafe(dw, sh, out);
}

/**
 * Splits a spread ImageData into [firstPage, secondPage] in reading order.
 * @param {ImageData} imageData
 * @param {{ gutterRatio?: number, direction?: 'ltr'|'rtl', trimSpineRatio?: number }} options
 */
export function splitBookImageData(imageData, options = {}) {
  const gutterRatio = Math.max(0.35, Math.min(0.65, options.gutterRatio ?? 0.5));
  const direction = options.direction === 'rtl' ? 'rtl' : 'ltr';
  const trimSpineRatio = Math.max(0, Math.min(0.04, options.trimSpineRatio ?? 0.01));

  const w = imageData.width;
  const gutterPx = Math.round(w * gutterRatio);
  const halfTrim = Math.round(w * trimSpineRatio * 0.5);

  const leftEnd = Math.max(2, gutterPx - halfTrim);
  const rightStart = Math.min(w - 2, gutterPx + halfTrim);

  const leftPage = cropImageData(imageData, 0, leftEnd);
  const rightPage = cropImageData(imageData, rightStart, w);

  return direction === 'rtl' ? [rightPage, leftPage] : [leftPage, rightPage];
}
