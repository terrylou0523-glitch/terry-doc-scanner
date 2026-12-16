/**
 * 3-Second Accurate Paper-Edge Auto-Shutter (`src/auto-shutter.js`)
 * Uses block-averaged 16x16 frame fingerprints (immune to dense-text aliasing)
 * and a pause-on-blip stopwatch so transient autofocus/glare blips pause rather
 * than wiping 2+ seconds of progress, while resetting on genuine motion or shift.
 */

import { cloneQuad } from './cv-quad.js';
import { maxCornerDrift } from './stabilizer.js';

/**
 * Integral-image overlapping-box 12x12 grayscale fingerprint across [0.06..0.94].
 * Computes exact O(1) averages over overlapping ~70x95px regions in <0.4ms so
 * 1-3px handheld tremor over dense text lines causes negligible MAD (<3.0).
 */
export function computeFrameGridFingerprint(imageData) {
  const w = imageData.width;
  const h = imageData.height;
  const data = imageData.data;
  const iw = w + 1;
  const integral = new Int32Array(iw * (h + 1));

  for (let y = 1; y <= h; y++) {
    let rowSum = 0;
    const srcRow = (y - 1) * w;
    const curRow = y * iw;
    const prevRow = (y - 1) * iw;
    for (let x = 1; x <= w; x++) {
      const p = (srcRow + x - 1) * 4;
      rowSum += (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2]) >> 8;
      integral[curRow + x] = integral[prevRow + x] + rowSum;
    }
  }

  const grid = 12;
  const fp = new Uint8Array(grid * grid);
  const xStart = Math.floor(w * 0.06);
  const yStart = Math.floor(h * 0.06);
  const spanW = Math.max(grid, Math.floor(w * 0.88));
  const spanH = Math.max(grid, Math.floor(h * 0.88));
  const stepX = spanW / grid;
  const stepY = spanH / grid;
  const halfW = Math.max(4, Math.round(stepX * 1.25));
  const halfH = Math.max(4, Math.round(stepY * 1.25));

  let idx = 0;
  for (let gy = 0; gy < grid; gy++) {
    const cy = Math.round(yStart + (gy + 0.5) * stepY);
    const y0 = Math.max(0, cy - halfH);
    const y1 = Math.min(h - 1, cy + halfH);
    for (let gx = 0; gx < grid; gx++) {
      const cx = Math.round(xStart + (gx + 0.5) * stepX);
      const x0 = Math.max(0, cx - halfW);
      const x1 = Math.min(w - 1, cx + halfW);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        integral[(y1 + 1) * iw + (x1 + 1)] -
        integral[y0 * iw + (x1 + 1)] -
        integral[(y1 + 1) * iw + x0] +
        integral[y0 * iw + x0];
      fp[idx++] = Math.round(sum / area);
    }
  }
  return fp;
}

/**
 * Computes a 3x3 smoothed 16x16 grayscale patch fingerprint inside the bilinear
 * interior [0.12..0.88] of the detected document quad.
 */
export function computeQuadPatchFingerprint(imageData, quad) {
  const w = imageData.width;
  const h = imageData.height;
  const data = imageData.data;
  const fp = new Uint8Array(256);
  const [tl, tr, br, bl] = quad;

  let idx = 0;
  for (let gy = 0; gy < 16; gy++) {
    const v = 0.12 + (gy / 15) * 0.76;
    const lx = tl.x + (bl.x - tl.x) * v;
    const ly = tl.y + (bl.y - tl.y) * v;
    const rx = tr.x + (br.x - tr.x) * v;
    const ry = tr.y + (br.y - tr.y) * v;

    for (let gx = 0; gx < 16; gx++) {
      const u = 0.12 + (gx / 15) * 0.76;
      const nx = lx + (rx - lx) * u;
      const ny = ly + (ry - ly) * u;
      const cx = Math.max(0, Math.min(w - 1, Math.round(nx * (w - 1))));
      const cy = Math.max(0, Math.min(h - 1, Math.round(ny * (h - 1))));

      let sum = 0;
      for (let ky = -1; ky <= 1; ky++) {
        const py = Math.max(0, Math.min(h - 1, cy + ky));
        for (let kx = -1; kx <= 1; kx++) {
          const px = Math.max(0, Math.min(w - 1, cx + kx));
          const p = (py * w + px) * 4;
          sum += (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2]) >> 8;
        }
      }
      fp[idx++] = Math.round(sum / 9);
    }
  }
  return fp;
}

/**
 * Mean Absolute Difference (0..255) between two 16x16 fingerprints.
 */
export function fingerprintMad(fpA, fpB) {
  if (!fpA || !fpB || fpA.length !== fpB.length) return 255;
  let sum = 0;
  for (let i = 0; i < fpA.length; i++) {
    sum += Math.abs(fpA[i] - fpB[i]);
  }
  return sum / fpA.length;
}

export class AutoShutterController {
  constructor(options = {}) {
    this.holdDurationMs = options.holdDurationMs ?? 3000;
    this.minConfidenceScore = options.minConfidenceScore ?? 0.28;
    this.maxSteadyDrift = options.maxSteadyDrift ?? 0.055;
    this.maxFrameMotionMad = options.maxFrameMotionMad ?? 8.5;
    this.rearmSceneDiffMad = options.rearmSceneDiffMad ?? 6.5;
    this.rearmQuadShift = options.rearmQuadShift ?? 0.048;
    this.maxBlipFrames = options.maxBlipFrames ?? 5;

    this.countdownStartMs = null;
    this.pausedDurationMs = 0;
    this.lastFrameMs = null;
    this.anchorQuad = null;
    this.blipFrames = 0;
    this.motionBurstFrames = 0;

    this.waitingForFlip = false;
    this.flipMissFrames = 0;
    this.lastShotFingerprint = null;
    this.lastShotQuad = null;
    this.prevFingerprint = null;
  }

  reset() {
    this.countdownStartMs = null;
    this.pausedDurationMs = 0;
    this.lastFrameMs = null;
    this.anchorQuad = null;
    this.blipFrames = 0;
    this.motionBurstFrames = 0;
    this.waitingForFlip = false;
    this.flipMissFrames = 0;
    this.lastShotFingerprint = null;
    this.lastShotQuad = null;
    this.prevFingerprint = null;
  }

  rearm() {
    this.countdownStartMs = null;
    this.pausedDurationMs = 0;
    this.anchorQuad = null;
    this.blipFrames = 0;
    this.motionBurstFrames = 0;
    this.waitingForFlip = false;
    this.flipMissFrames = 0;
    this.lastShotFingerprint = null;
    this.lastShotQuad = null;
  }

  notifyManualShot(fingerprint, quad) {
    this.countdownStartMs = null;
    this.pausedDurationMs = 0;
    this.anchorQuad = null;
    this.blipFrames = 0;
    this.motionBurstFrames = 0;
    this.waitingForFlip = true;
    this.flipMissFrames = 0;
    this.lastShotFingerprint = fingerprint ? new Uint8Array(fingerprint) : null;
    this.lastShotQuad = quad ? cloneQuad(quad) : null;
  }

  _clearCountdown() {
    this.countdownStartMs = null;
    this.pausedDurationMs = 0;
    this.anchorQuad = null;
    this.blipFrames = 0;
    this.motionBurstFrames = 0;
    return {
      state: 'searching',
      progress: 0,
      remainingSec: Math.ceil(this.holdDurationMs / 1000),
      remainingMs: this.holdDurationMs,
    };
  }

  /**
   * Evaluates one frame and returns countdown/fire state.
   * @param {{
   *   nowMs: number,
   *   detection: { quad: Array<{x:number,y:number}>, score: number, isFallback: boolean },
   *   stabilizerResult: { quad: Array<{x:number,y:number}>, status: string, stableFrames?: number },
   *   fingerprint: Uint8Array,
   *   isFrameLocked?: boolean
   * }} params
   */
  update({ nowMs, detection, stabilizerResult, fingerprint, isFrameLocked = false }) {
    const dt = this.lastFrameMs !== null ? Math.max(0, nowMs - this.lastFrameMs) : 0;
    this.lastFrameMs = nowMs;

    const interFrameMad = this.prevFingerprint
      ? fingerprintMad(fingerprint, this.prevFingerprint)
      : 0;
    this.prevFingerprint = fingerprint ? new Uint8Array(fingerprint) : null;

    const hasAccurateEdge =
      Boolean(detection) &&
      !detection.isFallback &&
      (detection.score ?? 0) >= this.minConfidenceScore;

    const stabStatus = stabilizerResult?.status || 'fallback';

    // Stage A: Waiting for user to flip page or swap paper after a shot
    if (this.waitingForFlip) {
      if (!hasAccurateEdge) {
        this.flipMissFrames++;
      } else {
        this.flipMissFrames = 0;
      }

      const contentChanged =
        this.lastShotFingerprint &&
        fingerprint &&
        fingerprintMad(fingerprint, this.lastShotFingerprint) >= this.rearmSceneDiffMad;

      const quadMoved =
        this.lastShotQuad &&
        stabilizerResult?.quad &&
        maxCornerDrift(stabilizerResult.quad, this.lastShotQuad) >= this.rearmQuadShift;

      if (contentChanged || quadMoved || this.flipMissFrames >= 2) {
        this.rearm();
      } else {
        return {
          state: 'waiting-flip',
          progress: 0,
          remainingSec: Math.ceil(this.holdDurationMs / 1000),
          remainingMs: this.holdDurationMs,
        };
      }
    }

    // Stage B: Hard-reset checks for sustained camera sweep or significant corner displacement
    if (this.countdownStartMs !== null) {
      if (interFrameMad > this.maxFrameMotionMad * 1.6) {
        this.motionBurstFrames++;
      } else {
        this.motionBurstFrames = 0;
      }
      const anchorDrift =
        this.anchorQuad && stabilizerResult?.quad
          ? maxCornerDrift(stabilizerResult.quad, this.anchorQuad)
          : 0;
      if (anchorDrift > this.maxSteadyDrift || this.motionBurstFrames >= 3) {
        return this._clearCountdown();
      }
    }

    const isMotionCalm = interFrameMad <= this.maxFrameMotionMad;
    const isSteadyStatus = isFrameLocked
      ? stabStatus === 'locked'
      : stabStatus === 'stable' || (this.countdownStartMs !== null && stabStatus === 'holding');

    const isQuadEligible = hasAccurateEdge && isSteadyStatus && isMotionCalm;

    if (!isQuadEligible) {
      // Pause stopwatch during brief autofocus/glare blips rather than wiping progress
      if (this.countdownStartMs !== null && this.blipFrames < this.maxBlipFrames) {
        this.blipFrames++;
        this.pausedDurationMs += dt;
        const pausedElapsed = Math.max(0, nowMs - this.countdownStartMs - this.pausedDurationMs);
        const remMs = Math.max(0, this.holdDurationMs - pausedElapsed);
        return {
          state: 'counting',
          progress: Math.min(1, pausedElapsed / this.holdDurationMs),
          remainingSec: Math.max(1, Math.ceil(remMs / 1000)),
          remainingMs: remMs,
        };
      }
      return this._clearCountdown();
    }

    // Eligible steady frame: resume/advance stopwatch
    this.blipFrames = 0;
    if (this.countdownStartMs === null) {
      this.countdownStartMs = nowMs;
      this.pausedDurationMs = 0;
      this.anchorQuad = cloneQuad(stabilizerResult.quad);
    }

    const elapsed = Math.max(0, nowMs - this.countdownStartMs - this.pausedDurationMs);
    if (elapsed >= this.holdDurationMs) {
      this.countdownStartMs = null;
      this.pausedDurationMs = 0;
      this.anchorQuad = null;
      this.blipFrames = 0;
      this.waitingForFlip = true;
      this.flipMissFrames = 0;
      this.lastShotFingerprint = fingerprint ? new Uint8Array(fingerprint) : null;
      this.lastShotQuad = stabilizerResult?.quad ? cloneQuad(stabilizerResult.quad) : null;

      return {
        state: 'fired',
        progress: 1,
        remainingSec: 0,
        remainingMs: 0,
      };
    }

    const remainingMs = Math.max(0, this.holdDurationMs - elapsed);
    const remainingSec = Math.max(1, Math.ceil(remainingMs / 1000));
    const progress = Math.min(1, elapsed / this.holdDurationMs);

    return {
      state: 'counting',
      progress,
      remainingSec,
      remainingMs,
    };
  }
}
