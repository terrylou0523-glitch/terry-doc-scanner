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
    this.latchDeadzone = options.latchDeadzone ?? 0.046;
    this.jumpThreshold = options.jumpThreshold ?? 0.08;
    this.candidateTolerance = options.candidateTolerance ?? 0.048;
    this.confirmFrames = options.confirmFrames ?? 3;
    this.alpha = options.alpha ?? 0.34;

    this.currentQuad = defaultQuadForMode(this.isBookMode);
    this.locked = false;
    this.latched = false;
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
    this.latched = false;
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
    this.latched = false;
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
        if (this.latched && this.missedFrames <= 3) {
          return {
            quad: cloneQuad(this.currentQuad),
            status: 'stable',
            stableFrames: this.stableFrames,
          };
        }
        return {
          quad: cloneQuad(this.currentQuad),
          status: 'holding',
          stableFrames: this.stableFrames,
        };
      }
      this.latched = false;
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
      this.latched = false;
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
    const activeDeadzone = this.latched ? this.latchDeadzone : this.deadzone;

    // Stage 1: Hysteresis deadzone (completely freeze micro-jitter; expands via magnetic latch)
    if (drift < activeDeadzone) {
      this.candidateQuad = null;
      this.candidateCount = 0;
      this.stableFrames = Math.min(999, this.stableFrames + 1);
      if (this.stableFrames >= 2) this.latched = true;
      return {
        quad: cloneQuad(this.currentQuad),
        status: this.stableFrames >= 2 ? 'stable' : 'tracking',
        stableFrames: this.stableFrames,
      };
    }

    // Stage 2: Persistence gate against jumps (protects magnetic latch against 1-2 frame wobbles)
    if ((this.latched && drift >= activeDeadzone) || drift > this.jumpThreshold) {
      if (
        this.candidateQuad &&
        maxCornerDrift(this.candidateQuad, incoming) <= this.candidateTolerance
      ) {
        this.candidateCount++;
        for (let i = 0; i < 4; i++) {
          this.candidateQuad[i].x = this.candidateQuad[i].x * 0.5 + incoming[i].x * 0.5;
          this.candidateQuad[i].y = this.candidateQuad[i].y * 0.5 + incoming[i].y * 0.5;
        }
      } else {
        this.candidateQuad = cloneQuad(incoming);
        this.candidateCount = 1;
      }

      if (this.candidateCount < this.confirmFrames) {
        return {
          quad: cloneQuad(this.currentQuad),
          status: this.latched || this.stableFrames >= 2 ? 'stable' : 'tracking',
          stableFrames: this.stableFrames,
        };
      }

      // Consistent shift confirmed across confirmFrames: move cleanly & re-latch
      this.currentQuad = cloneQuad(this.candidateQuad);
      this.candidateQuad = null;
      this.candidateCount = 0;
      this.latched = false;
      this.stableFrames = 1;
      return {
        quad: cloneQuad(this.currentQuad),
        status: 'tracking',
        stableFrames: 1,
      };
    }

    // Stage 3: Smooth EMA glide when unlatched in gradual transition zone
    this.candidateQuad = null;
    this.candidateCount = 0;
    const prevQuad = cloneQuad(this.currentQuad);
    for (let i = 0; i < 4; i++) {
      this.currentQuad[i].x += (incoming[i].x - this.currentQuad[i].x) * this.alpha;
      this.currentQuad[i].y += (incoming[i].y - this.currentQuad[i].y) * this.alpha;
    }
    const outStep = maxCornerDrift(prevQuad, this.currentQuad);
    if (outStep < 0.014) {
      this.stableFrames = Math.min(999, this.stableFrames + 1);
      if (this.stableFrames >= 2) this.latched = true;
      return {
        quad: cloneQuad(this.currentQuad),
        status: this.stableFrames >= 2 ? 'stable' : 'tracking',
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
