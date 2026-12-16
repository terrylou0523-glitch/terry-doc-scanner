/**
 * 3-Second Accurate Paper-Edge Auto-Shutter (`src/auto-shutter.js`)
 * Holds a 3.0s countdown only when paper edges are accurately detected and steady
 * (or locked with stable sheet content), guards against camera shake / hand motion,
 * and waits for a page turn / flip before re-arming to prevent duplicate shots.
 */

import { cloneQuad } from './cv-quad.js';
import { maxCornerDrift } from './stabilizer.js';

/**
 * Computes a 16x16 grayscale patch fingerprint inside the bilinear interior [0.12..0.88]
 * of the detected document quad, ignoring background desk area outside the paper.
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
      const px = Math.max(0, Math.min(w - 1, Math.round(nx * (w - 1))));
      const py = Math.max(0, Math.min(h - 1, Math.round(ny * (h - 1))));
      const p = (py * w + px) * 4;
      fp[idx++] = (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2]) >> 8;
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
    this.minConfidenceScore = options.minConfidenceScore ?? 0.30;
    this.maxSteadyDrift = options.maxSteadyDrift ?? 0.038;
    this.maxFrameMotionMad = options.maxFrameMotionMad ?? 8.5;
    this.rearmSceneDiffMad = options.rearmSceneDiffMad ?? 9.5;
    this.rearmQuadShift = options.rearmQuadShift ?? 0.048;

    this.countdownStartMs = null;
    this.anchorQuad = null;
    this.graceMisses = 0;

    this.waitingForFlip = false;
    this.flipMissFrames = 0;
    this.lastShotFingerprint = null;
    this.lastShotQuad = null;
    this.prevFingerprint = null;
  }

  reset() {
    this.countdownStartMs = null;
    this.anchorQuad = null;
    this.graceMisses = 0;
    this.waitingForFlip = false;
    this.flipMissFrames = 0;
    this.lastShotFingerprint = null;
    this.lastShotQuad = null;
    this.prevFingerprint = null;
  }

  rearm() {
    this.countdownStartMs = null;
    this.anchorQuad = null;
    this.graceMisses = 0;
    this.waitingForFlip = false;
    this.flipMissFrames = 0;
    this.lastShotFingerprint = null;
    this.lastShotQuad = null;
  }

  notifyManualShot(fingerprint, quad) {
    this.countdownStartMs = null;
    this.anchorQuad = null;
    this.graceMisses = 0;
    this.waitingForFlip = true;
    this.flipMissFrames = 0;
    this.lastShotFingerprint = fingerprint ? new Uint8Array(fingerprint) : null;
    this.lastShotQuad = quad ? cloneQuad(quad) : null;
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
    const interFrameMad = this.prevFingerprint
      ? fingerprintMad(fingerprint, this.prevFingerprint)
      : 0;
    this.prevFingerprint = fingerprint ? new Uint8Array(fingerprint) : null;

    const hasAccurateEdge =
      Boolean(detection) &&
      !detection.isFallback &&
      (detection.score ?? 0) >= this.minConfidenceScore;

    const stabStatus = stabilizerResult?.status || 'fallback';
    const isSteadyStatus = isFrameLocked
      ? stabStatus === 'locked'
      : stabStatus === 'stable';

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

    // Stage B: Active countdown tolerance & reset gates
    const isMotionCalm = interFrameMad <= this.maxFrameMotionMad;
    const isQuadEligible = hasAccurateEdge && isSteadyStatus && isMotionCalm;

    if (!isQuadEligible) {
      // Allow 2 transient missed detection frames (~300ms) during active countdown if image itself isn't moving
      if (this.countdownStartMs !== null && isMotionCalm && this.graceMisses < 2 && stabStatus !== 'tracking') {
        this.graceMisses++;
      } else {
        this.countdownStartMs = null;
        this.anchorQuad = null;
        this.graceMisses = 0;
        return {
          state: 'searching',
          progress: 0,
          remainingSec: Math.ceil(this.holdDurationMs / 1000),
          remainingMs: this.holdDurationMs,
        };
      }
    } else {
      this.graceMisses = 0;
    }

    // Check drift against countdown anchor
    if (
      this.countdownStartMs !== null &&
      this.anchorQuad &&
      stabilizerResult?.quad &&
      maxCornerDrift(stabilizerResult.quad, this.anchorQuad) > this.maxSteadyDrift
    ) {
      this.countdownStartMs = null;
      this.anchorQuad = null;
      this.graceMisses = 0;
      return {
        state: 'searching',
        progress: 0,
        remainingSec: Math.ceil(this.holdDurationMs / 1000),
        remainingMs: this.holdDurationMs,
      };
    }

    if (this.countdownStartMs === null) {
      this.countdownStartMs = nowMs;
      this.anchorQuad = cloneQuad(stabilizerResult.quad);
      this.graceMisses = 0;
    }

    const elapsed = Math.max(0, nowMs - this.countdownStartMs);
    if (elapsed >= this.holdDurationMs) {
      this.countdownStartMs = null;
      this.anchorQuad = null;
      this.graceMisses = 0;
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
