/**
 * Highlight-Safe Image Enhancement (`src/cv-enhance.js`)
 * Solves overexposure / highlight bleaching in existing color scanners:
 * - Estimates smooth local paper lighting B(x,y) via coarse dilation + box blur
 * - Chroma Protection attenuates whitening on colored pixels (highlighters, diagrams, pen)
 * - Soft-Knee highlight roll-off above Y=225 prevents clipping to [255,255,255]
 */

import { createImageDataSafe } from './cv-warp.js';

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function softKneeHighlight(y, knee = 224, cap = 253) {
  if (y <= knee) return Math.max(0, y);
  const headroom = cap - knee;
  const t = (y - knee) / headroom;
  return knee + headroom * (t / (1 + t));
}

/**
 * Estimates smooth local background luminance grid (~1/16 resolution).
 */
function estimateBackgroundLuminance(data, w, h) {
  const step = Math.max(6, Math.min(20, Math.round(Math.max(w, h) / 110)));
  const gw = Math.max(4, Math.ceil(w / step));
  const gh = Math.max(4, Math.ceil(h / step));
  const grid = new Float32Array(gw * gh);

  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.min(h - 1, gy * step);
    const y1 = Math.min(h, y0 + step);
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.min(w - 1, gx * step);
      const x1 = Math.min(w, x0 + step);
      let maxL = 0;
      // Sample stride inside cell for speed while capturing local bright paper
      const syStep = Math.max(1, ((y1 - y0) / 3) | 0);
      const sxStep = Math.max(1, ((x1 - x0) / 3) | 0);
      for (let y = y0; y < y1; y += syStep) {
        for (let x = x0; x < x1; x += sxStep) {
          const i = (y * w + x) * 4;
          const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          if (lum > maxL) maxL = lum;
        }
      }
      grid[gy * gw + gx] = maxL;
    }
  }

  // Compute global 75th percentile of grid to anchor dark-photo floor
  const sorted = Array.from(grid).sort((a, b) => a - b);
  const p75 = sorted[Math.floor(sorted.length * 0.75)] || 220;
  const floorVal = Math.max(115, p75 * 0.62);

  // Separable morphological max-dilation (radius 2) to jump over dark figures/photos
  const dilH = new Float32Array(gw * gh);
  const dil = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    const row = gy * gw;
    for (let gx = 0; gx < gw; gx++) {
      let m = 0;
      for (let k = -2; k <= 2; k++) {
        const xx = Math.max(0, Math.min(gw - 1, gx + k));
        if (grid[row + xx] > m) m = grid[row + xx];
      }
      dilH[row + gx] = m;
    }
  }
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      let m = 0;
      for (let k = -2; k <= 2; k++) {
        const yy = Math.max(0, Math.min(gh - 1, gy + k));
        if (dilH[yy * gw + gx] > m) m = dilH[yy * gw + gx];
      }
      dil[gy * gw + gx] = Math.max(floorVal, m);
    }
  }

  // Separable box blur (radius 3) for smooth lighting field without halos
  const blurH = new Float32Array(gw * gh);
  const bg = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    const row = gy * gw;
    for (let gx = 0; gx < gw; gx++) {
      let s = 0;
      for (let k = -3; k <= 3; k++) {
        s += dil[row + Math.max(0, Math.min(gw - 1, gx + k))];
      }
      blurH[row + gx] = s / 7;
    }
  }
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      let s = 0;
      for (let k = -3; k <= 3; k++) {
        s += blurH[Math.max(0, Math.min(gh - 1, gy + k)) * gw + gx];
      }
      bg[gy * gw + gx] = s / 7;
    }
  }

  return { bg, gw, gh, step };
}

function sampleGrid(bg, gw, gh, step, x, y) {
  const gx = Math.max(0, Math.min(gw - 1.0001, x / step));
  const gy = Math.max(0, Math.min(gh - 1.0001, y / step));
  const x0 = gx | 0;
  const y0 = gy | 0;
  const x1 = Math.min(gw - 1, x0 + 1);
  const y1 = Math.min(gh - 1, y0 + 1);
  const fx = gx - x0;
  const fy = gy - y0;
  const i00 = y0 * gw + x0;
  const i10 = y0 * gw + x1;
  const i01 = y1 * gw + x0;
  const i11 = y1 * gw + x1;
  return (
    bg[i00] * (1 - fx) * (1 - fy) +
    bg[i10] * fx * (1 - fy) +
    bg[i01] * (1 - fx) * fy +
    bg[i11] * fx * fy
  );
}

/**
 * Integral-image Bradley-Roth adaptive thresholding with smooth anti-aliased strokes.
 */
function applyBwPrintFilter(src, w, h, strength, exposure) {
  const out = new Uint8ClampedArray(w * h * 4);
  const gray = new Float32Array(w * h);
  const expShift = exposure * 0.7;

  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    const lum = 0.299 * src[p] + 0.587 * src[p + 1] + 0.114 * src[p + 2] + expShift;
    gray[i] = Math.max(0, Math.min(255, lum));
  }

  // Build 1-padded integral image (w+1) x (h+1)
  const iw = w + 1;
  const integral = new Float64Array(iw * (h + 1));
  for (let y = 1; y <= h; y++) {
    let rowSum = 0;
    const srcRow = (y - 1) * w;
    const intRow = y * iw;
    const prevRow = (y - 1) * iw;
    for (let x = 1; x <= w; x++) {
      rowSum += gray[srcRow + x - 1];
      integral[intRow + x] = integral[prevRow + x] + rowSum;
    }
  }

  const winRadius = Math.max(10, Math.round(Math.max(w, h) / 36));
  // Higher strength => slightly tighter whitening threshold (removes stubborn smudges)
  const tFactor = 0.07 + (strength / 100) * 0.08;
  const ramp = 10;

  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - winRadius);
    const y1 = Math.min(h - 1, y + winRadius);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - winRadius);
      const x1 = Math.min(w - 1, x + winRadius);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        integral[(y1 + 1) * iw + (x1 + 1)] -
        integral[y0 * iw + (x1 + 1)] -
        integral[(y1 + 1) * iw + x0] +
        integral[y0 * iw + x0];
      const localMean = sum / area;
      const thresh = localMean * (1 - tFactor);
      const v = gray[y * w + x];

      let pv;
      if (v >= thresh + ramp) {
        pv = 255;
      } else if (v <= thresh - ramp) {
        // Dark ink stays crisp deep charcoal/black
        pv = Math.max(0, Math.round(v * 0.35));
      } else {
        // Smooth anti-aliased edge ramp
        const t = (v - (thresh - ramp)) / (2 * ramp);
        pv = Math.round(v * 0.35 * (1 - t) + 255 * t);
      }
      const p = (y * w + x) * 4;
      out[p] = pv;
      out[p + 1] = pv;
      out[p + 2] = pv;
      out[p + 3] = 255;
    }
  }
  return out;
}

/**
 * Applies the selected enhancement filter to an ImageData.
 * @param {ImageData} srcImageData
 * @param {{ filter?: 'natural-color'|'original'|'grayscale'|'bw-print', strength?: number, exposure?: number }} options
 */
export function enhanceImageData(srcImageData, options = {}) {
  const filter = options.filter || 'natural-color';
  const strength = Math.max(0, Math.min(100, options.strength ?? 55));
  const exposure = Math.max(-30, Math.min(30, options.exposure ?? 0));

  const w = srcImageData.width;
  const h = srcImageData.height;
  const src = srcImageData.data;

  if (filter === 'original') {
    if (exposure === 0) {
      return createImageDataSafe(w, h, src);
    }
    const out = new Uint8ClampedArray(w * h * 4);
    const gain = Math.pow(2, exposure / 45);
    for (let i = 0; i < w * h * 4; i += 4) {
      out[i] = Math.min(254, Math.round(softKneeHighlight(src[i] * gain, 226, 254)));
      out[i + 1] = Math.min(254, Math.round(softKneeHighlight(src[i + 1] * gain, 226, 254)));
      out[i + 2] = Math.min(254, Math.round(softKneeHighlight(src[i + 2] * gain, 226, 254)));
      out[i + 3] = 255;
    }
    return createImageDataSafe(w, h, out);
  }

  if (filter === 'bw-print') {
    const out = applyBwPrintFilter(src, w, h, strength, exposure);
    return createImageDataSafe(w, h, out);
  }

  // 'natural-color' or 'grayscale': illumination division + highlight protection
  const { bg, gw, gh, step } = estimateBackgroundLuminance(src, w, h);
  const out = new Uint8ClampedArray(w * h * 4);
  const strFrac = strength / 100;
  const targetPaper = 242 + strFrac * 6; // Max ~248 so soft-knee never clips white
  const expGain = Math.pow(2, exposure / 50);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const r = src[idx];
      const g = src[idx + 1];
      const b = src[idx + 2];

      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const yLum = 0.299 * r + 0.587 * g + 0.114 * b;
      const localBg = sampleGrid(bg, gw, gh, step, x, y);

      // Compute neutral illumination normalization ratio
      const rawRatio = localBg > 10 ? targetPaper / localBg : 1;
      // Blend toward 1.0 based on strength slider
      const normGain = 1 + (rawRatio - 1) * (0.35 + strFrac * 0.65);

      if (filter === 'grayscale') {
        let yg = yLum * normGain * expGain;
        // Subtle text contrast boost in mid-dark inks without crushing halftones
        if (yg < 155) {
          yg = yg * (0.86 + 0.14 * (yg / 155));
        }
        const safeG = Math.min(253, Math.round(softKneeHighlight(yg, 222, 253)));
        out[idx] = safeG;
        out[idx + 1] = safeG;
        out[idx + 2] = safeG;
        out[idx + 3] = 255;
        continue;
      }

      // 'natural-color': Chroma Protection preserves pastel highlighters, charts, & ink
      const sat = (maxC - minC) / (maxC + 8);
      const colorProtect = smoothstep(0.05, 0.24, sat);

      // Colored pixels receive mild shadow-lifting only (<= 1.18x), NOT full paper whitening!
      const shadowLiftOnly = Math.min(1.18, Math.max(0.95, 1 + (rawRatio - 1) * 0.32));
      const effectiveGain =
        (normGain * (1 - colorProtect) + shadowLiftOnly * colorProtect) * expGain;

      // Apply gain via luminance ratio + soft-knee roll-off above 222
      const targetY = softKneeHighlight(yLum * effectiveGain, 222, 252);
      const yScale = yLum > 1 ? targetY / yLum : 1;

      let nr = r * yScale;
      let ng = g * yScale;
      let nb = b * yScale;

      // Ensure individual bright channels never hard-clip to 255 and destroy hue ratios
      const peak = Math.max(nr, ng, nb);
      if (peak > 224) {
        const softPeak = softKneeHighlight(peak, 224, 252);
        const capScale = softPeak / peak;
        nr *= capScale;
        ng *= capScale;
        nb *= capScale;
      }

      out[idx] = Math.min(252, Math.max(0, Math.round(nr)));
      out[idx + 1] = Math.min(252, Math.max(0, Math.round(ng)));
      out[idx + 2] = Math.min(252, Math.max(0, Math.round(nb)));
      out[idx + 3] = 255;
    }
  }

  return createImageDataSafe(w, h, out);
}
