/**
 * Perspective Homography Warp & Rotation (`src/cv-warp.js`)
 * Maps arbitrary normalized quad [TL, TR, BR, BL] into a crisp rectified
 * rectangle with physical aspect-ratio preservation and bilinear sampling.
 */

export function computeTargetSize(pixelQuad, maxLongEdge = 2200) {
  const [tl, tr, br, bl] = pixelQuad;
  const topW = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const botW = Math.hypot(br.x - bl.x, br.y - bl.y);
  const leftH = Math.hypot(bl.x - tl.x, bl.y - tl.y);
  const rightH = Math.hypot(br.x - tr.x, br.y - tr.y);

  let w = Math.max(64, Math.round((topW + botW) * 0.5));
  let h = Math.max(64, Math.round((leftH + rightH) * 0.5));

  const longEdge = Math.max(w, h);
  if (longEdge > maxLongEdge) {
    const s = maxLongEdge / longEdge;
    w = Math.max(64, Math.round(w * s));
    h = Math.max(64, Math.round(h * s));
  }
  return { width: w, height: h };
}

/**
 * Solves 8x8 linear system mapping destination (u, v) -> source (x, y).
 * dstCorners = [(0,0), (dstW,0), (dstW,dstH), (0,dstH)]
 * srcCorners = [TL, TR, BR, BL]
 */
export function solveHomographyFromRect(srcPts, dstW, dstH) {
  const dstPts = [
    { x: 0, y: 0 },
    { x: dstW, y: 0 },
    { x: dstW, y: dstH },
    { x: 0, y: dstH },
  ];

  // Build 8x9 augmented matrix A * h = b
  const A = Array.from({ length: 8 }, () => new Float64Array(9));
  for (let i = 0; i < 4; i++) {
    const u = dstPts[i].x;
    const v = dstPts[i].y;
    const x = srcPts[i].x;
    const y = srcPts[i].y;

    const r1 = i * 2;
    A[r1][0] = u;
    A[r1][1] = v;
    A[r1][2] = 1;
    A[r1][6] = -u * x;
    A[r1][7] = -v * x;
    A[r1][8] = x;

    const r2 = r1 + 1;
    A[r2][3] = u;
    A[r2][4] = v;
    A[r2][5] = 1;
    A[r2][6] = -u * y;
    A[r2][7] = -v * y;
    A[r2][8] = y;
  }

  // Gaussian elimination with partial pivoting
  for (let col = 0; col < 8; col++) {
    let pivot = col;
    let maxVal = Math.abs(A[col][col]);
    for (let row = col + 1; row < 8; row++) {
      const val = Math.abs(A[row][col]);
      if (val > maxVal) {
        maxVal = val;
        pivot = row;
      }
    }
    if (pivot !== col) {
      const tmp = A[col];
      A[col] = A[pivot];
      A[pivot] = tmp;
    }
    const diag = A[col][col];
    if (Math.abs(diag) < 1e-12) continue;

    for (let j = col; j <= 8; j++) A[col][j] /= diag;
    for (let row = 0; row < 8; row++) {
      if (row === col) continue;
      const factor = A[row][col];
      if (factor === 0) continue;
      for (let j = col; j <= 8; j++) {
        A[row][j] -= factor * A[col][j];
      }
    }
  }

  const h = new Float64Array(9);
  for (let i = 0; i < 8; i++) h[i] = A[i][8];
  h[8] = 1;
  return h;
}

export function createImageDataSafe(width, height, data) {
  if (typeof ImageData !== 'undefined') {
    const img = new ImageData(width, height);
    if (data) img.data.set(data);
    return img;
  }
  return {
    width,
    height,
    data: data ? new Uint8ClampedArray(data) : new Uint8ClampedArray(width * height * 4),
  };
}

/**
 * Warps srcImageData using normalized quad [TL, TR, BR, BL] into rectified ImageData.
 */
export function warpPerspectiveToImageData(srcImageData, normQuad, maxLongEdge = 2200) {
  const sw = srcImageData.width;
  const sh = srcImageData.height;
  const srcPts = normQuad.map((p) => ({
    x: p.x * (sw - 1),
    y: p.y * (sh - 1),
  }));

  const { width: dw, height: dh } = computeTargetSize(srcPts, maxLongEdge);
  const H = solveHomographyFromRect(srcPts, dw - 1, dh - 1);

  const src = srcImageData.data;
  const out = new Uint8ClampedArray(dw * dh * 4);

  const h0 = H[0], h1 = H[1], h2 = H[2];
  const h3 = H[3], h4 = H[4], h5 = H[5];
  const h6 = H[6], h7 = H[7];

  const maxX = sw - 1;
  const maxY = sh - 1;

  for (let v = 0; v < dh; v++) {
    const rowBaseX = h1 * v + h2;
    const rowBaseY = h4 * v + h5;
    const rowBaseW = h7 * v + 1;
    let dstIdx = v * dw * 4;

    for (let u = 0; u < dw; u++) {
      const denom = h6 * u + rowBaseW;
      const sx = Math.max(0, Math.min(maxX, (h0 * u + rowBaseX) / denom));
      const sy = Math.max(0, Math.min(maxY, (h3 * u + rowBaseY) / denom));

      const x0 = sx | 0;
      const y0 = sy | 0;
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;

      out[dstIdx] = src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11 + 0.5;
      out[dstIdx + 1] =
        src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11 + 0.5;
      out[dstIdx + 2] =
        src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11 + 0.5;
      out[dstIdx + 3] = 255;
      dstIdx += 4;
    }
  }

  return createImageDataSafe(dw, dh, out);
}

/**
 * Rotates an ImageData cleanly by 0, 90, 180, or 270 degrees clockwise.
 */
export function rotateImageData90(srcImageData, deg = 0) {
  const norm = ((deg % 360) + 360) % 360;
  if (norm === 0) return srcImageData;

  const sw = srcImageData.width;
  const sh = srcImageData.height;
  const src = srcImageData.data;

  const dw = norm === 90 || norm === 270 ? sh : sw;
  const dh = norm === 90 || norm === 270 ? sw : sh;
  const out = new Uint8ClampedArray(dw * dh * 4);

  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      let dx = x;
      let dy = y;
      if (norm === 90) {
        dx = sh - 1 - y;
        dy = x;
      } else if (norm === 180) {
        dx = sw - 1 - x;
        dy = sh - 1 - y;
      } else if (norm === 270) {
        dx = y;
        dy = sw - 1 - x;
      }
      const si = (y * sw + x) * 4;
      const di = (dy * dw + dx) * 4;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
      out[di + 3] = src[si + 3];
    }
  }
  return createImageDataSafe(dw, dh, out);
}
