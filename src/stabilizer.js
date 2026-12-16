/**
 * 3-Stage Temporal Quad Stabilizer (`src/stabilizer.js`)
 * Solves corner jitter and wild single-frame jumps during live scanning:
 * 1. Hysteresis deadzone (<1.8% diagonal): zero change when frame is steady.
 * 2. Persistence gate (>8% jump): requires 4 consistent consecutive frames before accepting.
 * 3. Smooth EMA glide (alpha = 0.28) for genuine camera pans.
 */

import { cloneQuad, defaultQuadForMode } from './cv-quad.js';

const DIAG = Math.SQRT2; // Normalized [0..1]x[0..1] diagonal length

export function maxCornerDrift(quadA, quadB) {
  let maxD = 0;
  for (let i = 0; i < 4; i++) {
    const dx = quadA[i].x - quadB[i].x;
    const dy = quadA[i].y - quadB[i].y;
    const d = Math.hypot(dx, dy) / DIAG;
    if (d > maxD) maxD = d;
  }
  return maxD;
}

export class QuadStabilizer {
  constructor(options = {}) {
    this.isBookMode = Boolean(options.isBookMode);
    this.deadzone = options.deadzone ?? 0.022;
    this.jumpThreshold = options.jumpThreshold ?? 0.08;
    this.candidateTolerance = options.candidateTolerance ?? 0.045;
    this.confirmFrames = options.confirmFrames ?? 3;
    this.alpha = options.alpha ?? 0.28;

    this.currentQuad = defaultQuadForMode(this.isBookMode);
    this.locked = false;
    this.hasDetection = false;
    this.candidateQuad = null;
    this.candidateCount = 0;
    this.stableFrames = 0;
    this.missedFrames = 0;
  }

  setBookMode(isBookMode) {
    this.isBookMode = Boolean(isBookMode);
    if (!this.locked && !this.hasDetection) {
      this.currentQuad = defaultQuadForMode(this.isBookMode);
    }
  }

  lock(customQuad = null) {
    if (customQuad) {
      this.currentQuad = cloneQuad(customQuad);
    }
    this.locked = true;
    this.candidateQuad = null;
    this.candidateCount = 0;
  }

  unlock() {
    this.locked = false;
    this.candidateQuad = null;
    this.candidateCount = 0;
    this.stableFrames = 0;
  }

  setQuad(quad) {
    this.currentQuad = cloneQuad(quad);
    this.hasDetection = true;
    this.candidateQuad = null;
    this.candidateCount = 0;
  }

  reset(isBookMode = this.isBookMode) {
    this.isBookMode = Boolean(isBookMode);
    this.currentQuad = defaultQuadForMode(this.isBookMode);
    this.hasDetection = false;
    this.candidateQuad = null;
    this.candidateCount = 0;
    this.stableFrames = 0;
    this.missedFrames = 0;
  }

  /**
   * Feeds a fresh detection frame into the 3-stage filter.
   * @param {{ quad: Array<{x:number,y:number}>, score: number, isFallback: boolean }} detection
   */
  update(detection) {
    if (this.locked) {
      return {
        quad: cloneQuad(this.currentQuad),
        status: 'locked',
        stableFrames: this.stableFrames,
      };
    }

    if (!detection || detection.isFallback) {
      this.missedFrames++;
      this.candidateQuad = null;
      this.candidateCount = 0;
      // Hold previous stable quad across brief misses (< 8 frames) so the box doesn't flicker!
      if (this.hasDetection && this.missedFrames < 8) {
        return {
          quad: cloneQuad(this.currentQuad),
          status: 'holding',
          stableFrames: this.stableFrames,
        };
      }
      this.hasDetection = false;
      this.stableFrames = 0;
      this.currentQuad = defaultQuadForMode(this.isBookMode);
      return {
        quad: cloneQuad(this.currentQuad),
        status: 'fallback',
        stableFrames: 0,
      };
    }

    this.missedFrames = 0;
    const incoming = detection.quad;

    // First valid frame initializes immediately
    if (!this.hasDetection) {
      this.currentQuad = cloneQuad(incoming);
      this.hasDetection = true;
      this.stableFrames = 1;
      this.candidateQuad = null;
      this.candidateCount = 0;
      return {
        quad: cloneQuad(this.currentQuad),
        status: 'tracking',
        stableFrames: 1,
      };
    }

    const drift = maxCornerDrift(this.currentQuad, incoming);

    // Stage 1: Hysteresis deadzone (completely freeze micro-jitter)
    if (drift < this.deadzone) {
      this.candidateQuad = null;
      this.candidateCount = 0;
      this.stableFrames = Math.min(999, this.stableFrames + 1);
      return {
        quad: cloneQuad(this.currentQuad),
        status: this.stableFrames >= 3 ? 'stable' : 'tracking',
        stableFrames: this.stableFrames,
      };
    }

    // Stage 2: Persistence gate against sudden wild jumps
    if (drift > this.jumpThreshold) {
      if (
        this.candidateQuad &&
        maxCornerDrift(this.candidateQuad, incoming) <= this.candidateTolerance
      ) {
        this.candidateCount++;
        // Average candidate toward latest consistent observation
        for (let i = 0; i < 4; i++) {
          this.candidateQuad[i].x = this.candidateQuad[i].x * 0.5 + incoming[i].x * 0.5;
          this.candidateQuad[i].y = this.candidateQuad[i].y * 0.5 + incoming[i].y * 0.5;
        }
      } else {
        this.candidateQuad = cloneQuad(incoming);
        this.candidateCount = 1;
      }

      if (this.candidateCount < this.confirmFrames) {
        // Reject unconfirmed jump; keep previous rock-steady quad
        return {
          quad: cloneQuad(this.currentQuad),
          status: this.stableFrames >= 3 ? 'stable' : 'tracking',
          stableFrames: this.stableFrames,
        };
      }

      // Jump remained consistent across confirmFrames: accept it smoothly
      this.currentQuad = cloneQuad(this.candidateQuad);
      this.candidateQuad = null;
      this.candidateCount = 0;
      this.stableFrames = 1;
      return {
        quad: cloneQuad(this.currentQuad),
        status: 'tracking',
        stableFrames: 1,
      };
    }

    // Stage 3: Smooth EMA glide for genuine gradual movement
    this.candidateQuad = null;
    this.candidateCount = 0;
    const prevQuad = cloneQuad(this.currentQuad);
    for (let i = 0; i < 4; i++) {
      this.currentQuad[i].x += (incoming[i].x - this.currentQuad[i].x) * this.alpha;
      this.currentQuad[i].y += (incoming[i].y - this.currentQuad[i].y) * this.alpha;
    }
    const outStep = maxCornerDrift(prevQuad, this.currentQuad);
    if (outStep < 0.012) {
      this.stableFrames = Math.min(999, this.stableFrames + 1);
      return {
        quad: cloneQuad(this.currentQuad),
        status: this.stableFrames >= 3 ? 'stable' : 'tracking',
        stableFrames: this.stableFrames,
      };
    }
    this.stableFrames = 1;
    return {
      quad: cloneQuad(this.currentQuad),
      status: 'tracking',
      stableFrames: this.stableFrames,
    };
  }
}
