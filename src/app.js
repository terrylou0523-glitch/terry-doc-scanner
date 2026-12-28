/**
 * Terry Sir Document & Book Scanner PWA (`src/app.js`)
 * Orchestrates live WebKit camera + anti-jitter stabilizer + locked frame mode,
 * rapid non-blocking capture & batch photo import, IndexedDB persistence,
 * single-page corner/split/filter editor, and synchronous iOS Files PDF export.
 */

import {
  clampQuad,
  cloneQuad,
  defaultQuadForMode,
  detectDocumentQuad,
  orderQuadCorners,
  presetQuad,
} from './cv-quad.js';
import { QuadStabilizer } from './stabilizer.js';
import { AutoShutterController, computeFrameGridFingerprint } from './auto-shutter.js';
import { rotateImageData90, warpPerspectiveToImageData } from './cv-warp.js';
import { enhanceImageData } from './cv-enhance.js';
import { detectBookGutter, splitBookImageData } from './cv-book.js';
import { buildPdfFromJpegPages } from './pdf-writer.js';
import {
  clearAllPages,
  deletePage,
  getAllPages,
  loadSettings,
  putPage,
  putPagesBatch,
  saveSettings,
} from './store.js';
import { NamingManager } from './naming.js';

const FILTER_LABELS = {
  'natural-color': '自然護色',
  'bw-print': '黑白印卷',
  grayscale: '清晰灰階',
  original: '原圖直出',
};

// Preserve the best available scan. Only the exported copy is compressed.
const SCAN_EDGE = 2200;
const SCAN_JPEG_QUALITY = 0.88;

const state = {
  settings: loadSettings(),
  naming: new NamingManager(),
  stabilizer: new QuadStabilizer({ isBookMode: false }),
  autoShutter: new AutoShutterController({ holdDurationMs: 3000 }),
  pages: [],
  activeView: 'scan',
  stream: null,
  track: null,
  hasLiveCamera: false,
  isCapturingShot: false,
  lastFingerprint: null,
  detectTimer: null,
  queuePending: 0,
  queueErrors: 0,
  queueChain: Promise.resolve(),
  thumbUrls: [],
  latestThumbUrl: null,
  latestThumbId: null,
  editor: null,
  readyPdfBytes: null,
  exportBuildToken: 0,
  exportBuildTimer: null,
  sharing: false,
  lastDownloadToken: null,
  lastDownloadTime: 0,
};

state.stabilizer.setBookMode(state.settings.isBookMode);
if (state.settings.isFrameLocked && state.settings.lockedQuad) {
  state.stabilizer.lock(state.settings.lockedQuad);
}

const $ = (id) => document.getElementById(id);

const els = {
  viewScan: $('view-scan'),
  viewReview: $('view-review'),
  viewExport: $('view-export'),

  btnAutoShutter: $('btn-auto-shutter'),
  btnLockFrame: $('btn-lock-frame'),
  btnBookMode: $('btn-book-mode'),
  btnEvToggle: $('btn-ev-toggle'),
  btnTorch: $('btn-torch'),
  bookDirRow: $('book-dir-row'),
  btnDirLtr: $('btn-dir-ltr'),
  btnDirRtl: $('btn-dir-rtl'),
  scanSubBar: $('scan-sub-bar'),
  evPopover: $('ev-popover'),

  viewportWrap: $('viewport-wrap'),
  video: $('camera-video'),
  overlaySvg: $('camera-overlay'),
  liveHandles: $('live-handles'),
  liveQuadPoly: $('live-quad-poly'),
  liveGutterLine: $('live-gutter-line'),
  liveLoupe: $('live-loupe'),
  autoCountdownHud: $('auto-countdown-hud'),
  autoCountdownNum: $('auto-countdown-num'),
  shutterProgressRing: $('shutter-progress-ring'),
  shutterFlash: $('shutter-flash'),
  statusPill: $('status-pill'),
  queuePill: $('queue-pill'),
  cameraFallback: $('camera-fallback'),
  fallbackReason: $('fallback-reason'),

  liveFilterPills: $('live-filter-pills'),
  liveExposure: $('live-exposure'),
  liveExposureVal: $('live-exposure-val'),

  btnBatchImport: $('btn-batch-import'),
  btnNativeShot: $('btn-native-shot'),
  btnShutter: $('btn-shutter'),
  btnGoReview: $('btn-go-review'),
  latestThumbImg: $('latest-thumb-img'),
  latestThumbPlaceholder: $('latest-thumb-placeholder'),
  scanCount: $('scan-count'),
  btnFallbackImport: $('btn-fallback-import'),
  btnFallbackNative: $('btn-fallback-native'),
  btnLoadDemo: $('btn-load-demo'),
  inputBatchFiles: $('input-batch-files'),
  inputNativeCam: $('input-native-cam'),

  // Review view
  btnBackScan: $('btn-back-scan'),
  reviewCount: $('review-count'),
  btnGoExport: $('btn-go-export'),
  btnBatchFilter: $('btn-batch-filter'),
  btnBatchRecrop: $('btn-batch-recrop'),
  btnAddBlankEnd: $('btn-add-blank-end'),
  btnClearAll: $('btn-clear-all'),
  pagesGrid: $('pages-grid'),

  // Export view
  btnBackReview: $('btn-back-review'),
  btnOpenGuide: $('btn-open-guide'),
  tagCloud: $('tag-cloud'),
  btnClearTags: $('btn-clear-tags'),
  inputNewTag: $('input-new-tag'),
  btnAddTag: $('btn-add-tag'),
  inputCustomTitle: $('input-custom-title'),
  chkIncludeDate: $('chk-include-date'),
  filenamePreview: $('filename-preview'),
  chkPadEven: $('chk-pad-even'),
  evenPageHint: $('even-page-hint'),
  btnModeA4: $('btn-mode-a4'),
  btnModeNative: $('btn-mode-native'),
  btnQualHigh: $('btn-qual-high'),
  btnQualStd: $('btn-qual-std'),
  pdfReadyBox: $('pdf-ready-box'),
  btnAcceptPages: $('btn-accept-pages'),
  btnShareIos: $('btn-share-ios'),
  btnDownloadPdf: $('btn-download-pdf'),

  // Editor modal
  modalEditor: $('modal-editor'),
  btnEditorCancel: $('btn-editor-cancel'),
  btnEditorSave: $('btn-editor-save'),
  editorTitle: $('editor-title'),
  btnEditorRotate: $('btn-editor-rotate'),
  editorCanvas: $('editor-canvas'),
  editorSvg: $('editor-svg'),
  edHandles: $('ed-handles'),
  edQuadPoly: $('ed-quad-poly'),
  edGutterLine: $('ed-gutter-line'),
  edLoupe: $('ed-loupe'),
  edPanelCrop: $('ed-panel-crop'),
  edPanelSplit: $('ed-panel-split'),
  edPanelColor: $('ed-panel-color'),
  btnEdAutoQuad: $('btn-ed-autoquad'),
  btnEdSetLock: $('btn-ed-setlock'),
  edGutterSlider: $('ed-gutter-slider'),
  edGutterVal: $('ed-gutter-val'),
  btnEdSplitLtr: $('btn-ed-split-ltr'),
  btnEdSplitRtl: $('btn-ed-split-rtl'),
  btnEdExecSplit: $('btn-ed-exec-split'),
  edFilterPills: $('ed-filter-pills'),
  edStrength: $('ed-strength'),
  edStrengthVal: $('ed-strength-val'),
  edExposure: $('ed-exposure'),
  edExposureVal: $('ed-exposure-val'),

  // Guide modal
  modalGuide: $('modal-guide'),
  btnCloseGuide: $('btn-close-guide'),

  toast: $('toast'),
};

let toastTimer = null;
function showToast(msg, ms = 2400) {
  els.toast.textContent = msg;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), ms);
}

function uid() {
  if (crypto && crypto.randomUUID) return crypto.randomUUID();
  return `p_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// =========================================================================
// Canvas / Blob Memory-Safe Helpers (Strict iOS WebKit Cleanup)
// =========================================================================

async function blobToImageData(blob, maxLongEdge = 2200) {
  let bitmap = null;
  let imgUrl = null;
  const canvas = document.createElement('canvas');
  try {
    let w, h;
    let source;
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(blob);
      w = bitmap.width;
      h = bitmap.height;
      source = bitmap;
    } else {
      imgUrl = URL.createObjectURL(blob);
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = imgUrl;
      });
      w = img.naturalWidth;
      h = img.naturalHeight;
      source = img;
    }

    const scale = Math.min(1, maxLongEdge / Math.max(w, h));
    const dw = Math.max(16, Math.round(w * scale));
    const dh = Math.max(16, Math.round(h * scale));
    canvas.width = dw;
    canvas.height = dh;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, dw, dh);
    return ctx.getImageData(0, 0, dw, dh);
  } finally {
    if (bitmap && bitmap.close) bitmap.close();
    if (imgUrl) URL.revokeObjectURL(imgUrl);
    canvas.width = 1;
    canvas.height = 1;
  }
}

async function imageDataToJpegBlob(imageData, quality = 0.88, maxLongEdge = 2200) {
  const canvas = document.createElement('canvas');
  const tmpCanvas = document.createElement('canvas');
  try {
    const sw = imageData.width;
    const sh = imageData.height;
    const scale = Math.min(1, maxLongEdge / Math.max(sw, sh));
    const dw = Math.max(16, Math.round(sw * scale));
    const dh = Math.max(16, Math.round(sh * scale));

    if (scale < 0.999) {
      tmpCanvas.width = sw;
      tmpCanvas.height = sh;
      tmpCanvas.getContext('2d').putImageData(imageData, 0, 0);
      canvas.width = dw;
      canvas.height = dh;
      canvas.getContext('2d').drawImage(tmpCanvas, 0, 0, dw, dh);
    } else {
      canvas.width = sw;
      canvas.height = sh;
      canvas.getContext('2d').putImageData(imageData, 0, 0);
    }

    const blob = await new Promise((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/jpeg', quality)
    );
    return { blob, width: dw, height: dh };
  } finally {
    tmpCanvas.width = 1;
    tmpCanvas.height = 1;
    canvas.width = 1;
    canvas.height = 1;
  }
}

function getVisibleVideoCropRect() {
  const vw = els.video.videoWidth;
  const vh = els.video.videoHeight;
  const rect = els.viewportWrap.getBoundingClientRect();
  if (!vw || !vh || !rect.width || !rect.height) return null;

  const scale = Math.max(rect.width / vw, rect.height / vh);
  const sw = rect.width / scale;
  const sh = rect.height / scale;
  const sx = Math.max(0, (vw - sw) * 0.5);
  const sy = Math.max(0, (vh - sh) * 0.5);
  return { sx, sy, sw, sh, vw, vh };
}

async function captureVisibleVideoBlob(quality = 0.92) {
  const crop = getVisibleVideoCropRect();
  if (!crop) return null;
  const canvas = document.createElement('canvas');
  try {
    const scale = Math.min(1, SCAN_EDGE / Math.max(crop.sw, crop.sh));
    canvas.width = Math.max(64, Math.round(crop.sw * scale));
    canvas.height = Math.max(64, Math.round(crop.sh * scale));
    const ctx = canvas.getContext('2d');
    ctx.drawImage(
      els.video,
      crop.sx,
      crop.sy,
      crop.sw,
      crop.sh,
      0,
      0,
      canvas.width,
      canvas.height
    );
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
  } finally {
    canvas.width = 1;
    canvas.height = 1;
  }
}

// =========================================================================
// Core Document Processing Pipeline (Non-blocking Queue)
// =========================================================================

async function renderProcessedPageFromImageData(sourceImg, opts) {
  const {
    quad,
    rotation = 0,
    filter = 'natural-color',
    strength = 55,
    exposure = 0,
  } = opts;


  let warped = warpPerspectiveToImageData(sourceImg, quad, SCAN_EDGE);
  if (rotation) {
    warped = rotateImageData90(warped, rotation);
  }
  const enhanced = enhanceImageData(warped, { filter, strength, exposure });
  const { blob: processedBlob, width, height } = await imageDataToJpegBlob(
    enhanced,
    SCAN_JPEG_QUALITY,
    SCAN_EDGE
  );
  const { blob: thumbBlob } = await imageDataToJpegBlob(enhanced, 0.76, 480);
  return { processedBlob, thumbBlob, width, height, enhancedImageData: enhanced };
}

function nextPageOrder() {
  if (state.pages.length === 0) return 1000;
  return (state.pages[state.pages.length - 1].order ?? state.pages.length * 1000) + 1000;
}

function enqueueJob(fn) {
  state.queuePending++;
  updateQueueHud();
  state.queueChain = state.queueChain
    .then(fn)
    .catch((err) => {
      state.queueErrors++;
      console.error('Queue error:', err);
      showToast('處理圖片時發生錯誤');
    })
    .finally(() => {
      state.queuePending = Math.max(0, state.queuePending - 1);
      updateQueueHud();
    });
  return state.queueChain;
}

function updateQueueHud() {
  // The queue can grow after entering Export (for example from a pending camera shot).
  if (state.activeView === 'export') schedulePdfBuild();
  if (state.queuePending > 0) {
    els.queuePill.textContent = `處理中 ${state.queuePending}`;
    els.queuePill.classList.remove('hidden');
  } else {
    els.queuePill.classList.add('hidden');
  }
  const n = state.pages.length;
  els.scanCount.textContent = String(n);
  els.btnGoReview.disabled = n === 0;

  let latestPage = null;
  for (let i = state.pages.length - 1; i >= 0; i--) {
    const p = state.pages[i];
    if (!p.isBlank && (p.thumbBlob || p.processedBlob)) {
      latestPage = p;
      break;
    }
  }
  if (latestPage) {
    if (state.latestThumbId !== latestPage.id) {
      if (state.latestThumbUrl) URL.revokeObjectURL(state.latestThumbUrl);
      state.latestThumbUrl = URL.createObjectURL(latestPage.thumbBlob || latestPage.processedBlob);
      state.latestThumbId = latestPage.id;
      els.latestThumbImg.src = state.latestThumbUrl;
    }
    els.latestThumbImg.classList.remove('hidden');
    els.latestThumbPlaceholder.classList.add('hidden');
  } else {
    if (state.latestThumbUrl) {
      URL.revokeObjectURL(state.latestThumbUrl);
      state.latestThumbUrl = null;
      state.latestThumbId = null;
    }
    els.latestThumbImg.classList.add('hidden');
    els.latestThumbPlaceholder.classList.remove('hidden');
  }
}

async function processCapturedSourceBlob(sourceBlob, explicitQuad = null, extraOpts = {}) {
  const sourceImg = await blobToImageData(sourceBlob, SCAN_EDGE);

  const isBookMode = extraOpts.isBookMode ?? state.settings.isBookMode;
  const bookDirection = extraOpts.bookDirection ?? state.settings.bookDirection;
  const filter = extraOpts.filter ?? state.settings.filter;
  const strength = extraOpts.strength ?? state.settings.strength;
  const exposure = extraOpts.exposure ?? state.settings.exposure;

  let quad = explicitQuad;
  if (!quad) {
    if (state.settings.isFrameLocked && state.settings.lockedQuad) {
      quad = cloneQuad(state.settings.lockedQuad);
    } else {
      const det = detectDocumentQuad(sourceImg, { isBookMode, maxDim: 420 });
      quad = det.quad;
    }
  }

  // Normalize & re-compress sourceBlob if huge (e.g. 48MP iPhone photo) to keep IDB fast
  let storedSourceBlob = sourceBlob;
  if (sourceBlob.size > 3_500_000) {
    const compacted = await imageDataToJpegBlob(sourceImg, 0.9, SCAN_EDGE);
    storedSourceBlob = compacted.blob;
  }

  if (isBookMode) {
    const warpedSpread = warpPerspectiveToImageData(sourceImg, quad, SCAN_EDGE);
    const gutter = detectBookGutter(warpedSpread);
    const halves = splitBookImageData(warpedSpread, {
      gutterRatio: gutter,
      direction: bookDirection,
      trimSpineRatio: 0.012,
    });

    const newPages = [];
    let baseOrder = nextPageOrder();
    for (const halfImg of halves) {
      const enhanced = enhanceImageData(halfImg, { filter, strength, exposure });
      const { blob: processedBlob, width, height } = await imageDataToJpegBlob(
        enhanced,
        SCAN_JPEG_QUALITY,
        SCAN_EDGE
      );
      const { blob: thumbBlob } = await imageDataToJpegBlob(enhanced, 0.76, 480);
      const { blob: splitSourceBlob } = await imageDataToJpegBlob(halfImg, 0.9, SCAN_EDGE);

      newPages.push({
        id: uid(),
        order: baseOrder,
        isBlank: false,
        sourceBlob: splitSourceBlob,
        processedBlob,
        thumbBlob,
        width,
        height,
        quad: [
          { x: 0.005, y: 0.005 },
          { x: 0.995, y: 0.005 },
          { x: 0.995, y: 0.995 },
          { x: 0.005, y: 0.995 },
        ],
        rotation: 0,
        filter,
        strength,
        exposure,
        createdAt: Date.now(),
      });
      baseOrder += 1000;
    }

    await putPagesBatch(newPages);
    state.pages.push(...newPages);
  } else {
    const rendered = await renderProcessedPageFromImageData(sourceImg, {
      quad,
      rotation: 0,
      filter,
      strength,
      exposure,
    });

    const page = {
      id: uid(),
      order: nextPageOrder(),
      isBlank: false,
      sourceBlob: storedSourceBlob,
      processedBlob: rendered.processedBlob,
      thumbBlob: rendered.thumbBlob,
      width: rendered.width,
      height: rendered.height,
      quad: cloneQuad(quad),
      rotation: 0,
      filter,
      strength,
      exposure,
      createdAt: Date.now(),
    };
    await putPage(page);
    state.pages.push(page);
  }

  updateQueueHud();
  if (state.activeView === 'review') renderReviewGrid();
}

// =========================================================================
// View Switching
// =========================================================================

function switchView(name) {
  if (state.activeView === 'export' && name !== 'export') invalidatePdf();
  state.activeView = name;
  els.viewScan.classList.toggle('hidden', name !== 'scan');
  els.viewReview.classList.toggle('hidden', name !== 'review');
  els.viewExport.classList.toggle('hidden', name !== 'export');

  if (name === 'scan') {
    state.autoShutter.reset();
    renderAutoCountdownUI(null);
    if (state.hasLiveCamera) startDetectionLoop();
    updateQueueHud();
  } else {
    state.autoShutter.reset();
    renderAutoCountdownUI(null);
    stopDetectionLoop();
  }

  if (name === 'review') {
    renderReviewGrid();
  }

  if (name === 'export') {
    renderExportView();
  }
}

// =========================================================================
// Live Camera, Anti-Jitter Overlay & Interactive Loupe
// =========================================================================

function renderAutoCountdownUI(autoStep) {
  const ringCircumference = 226.2;
  if (!state.settings.autoShutter || !autoStep || autoStep.state !== 'counting') {
    els.autoCountdownHud.classList.add('hidden');
    els.shutterProgressRing.style.strokeDashoffset = String(ringCircumference);
    return;
  }
  els.autoCountdownNum.textContent = String(autoStep.remainingSec);
  els.autoCountdownHud.classList.remove('hidden');
  const offset = ringCircumference * (1 - Math.max(0, Math.min(1, autoStep.progress)));
  els.shutterProgressRing.style.strokeDashoffset = offset.toFixed(2);
}

function renderLiveOverlay(quad, status, autoStep = null) {
  const pts = quad.map((p) => `${(p.x * 1000).toFixed(1)},${(p.y * 1000).toFixed(1)}`).join(' ');
  els.liveQuadPoly.setAttribute('points', pts);
  const isCounting = Boolean(state.settings.autoShutter && autoStep?.state === 'counting');
  els.liveQuadPoly.classList.toggle('locked', status === 'locked' && !isCounting);
  els.liveQuadPoly.classList.toggle('counting', isCounting);
  els.liveQuadPoly.classList.toggle('fallback', status === 'fallback');

  const handles = els.liveHandles.querySelectorAll('.corner-dot');
  handles.forEach((h, idx) => {
    h.style.left = `${(quad[idx].x * 100).toFixed(2)}%`;
    h.style.top = `${(quad[idx].y * 100).toFixed(2)}%`;
    h.classList.toggle('locked', status === 'locked');
  });

  if (state.settings.isBookMode) {
    const topMidX = ((quad[0].x + quad[1].x) * 500).toFixed(1);
    const topMidY = ((quad[0].y + quad[1].y) * 500).toFixed(1);
    const botMidX = ((quad[3].x + quad[2].x) * 500).toFixed(1);
    const botMidY = ((quad[3].y + quad[2].y) * 500).toFixed(1);
    els.liveGutterLine.setAttribute('x1', topMidX);
    els.liveGutterLine.setAttribute('y1', topMidY);
    els.liveGutterLine.setAttribute('x2', botMidX);
    els.liveGutterLine.setAttribute('y2', botMidY);
    els.liveGutterLine.classList.remove('hidden');
  } else {
    els.liveGutterLine.classList.add('hidden');
  }

  renderAutoCountdownUI(autoStep);

  const bookSuffix = state.settings.isBookMode
    ? ` · 雙頁(${state.settings.bookDirection === 'rtl' ? '右→左' : '左→右'})`
    : '';
  let dotClass = 'status-dot';
  let statusText = `未偵測到紙邊（請露出紙張四邊）${bookSuffix}`;
  if (state.settings.autoShutter && autoStep?.state === 'counting') {
    dotClass = 'status-dot counting';
    statusText = `已認準紙邊 · ${autoStep.remainingSec} 秒自動拍${bookSuffix}`;
  } else if (state.settings.autoShutter && autoStep?.state === 'waiting-flip') {
    dotClass = 'status-dot stable';
    statusText = `已自動拍下 · 請翻下一頁${bookSuffix}`;
  } else if (status === 'locked') {
    dotClass = 'status-dot locked';
    statusText = `已鎖定固定框${bookSuffix}`;
  } else if (status === 'stable') {
    dotClass = 'status-dot stable';
    statusText = `邊緣已穩定${bookSuffix}`;
  } else if (status === 'holding' || status === 'tracking') {
    dotClass = 'status-dot tracking';
    statusText = `已認到紙邊 · 請保持穩定${bookSuffix}`;
  }
  els.statusPill.innerHTML = `<span class="${dotClass}"></span><span>${statusText}</span>`;
}

let detectCanvas = null;

async function triggerLiveCapture({ isAuto = false } = {}) {
  if (!state.hasLiveCamera || state.isCapturingShot) return;
  state.isCapturingShot = true;
  try {
    els.shutterFlash.classList.add('on');
    setTimeout(() => els.shutterFlash.classList.remove('on'), 120);

    const shotQuad = cloneQuad(state.stabilizer.currentQuad);
    const shotBookMode = state.settings.isBookMode;
    const shotBookDir = state.settings.bookDirection;
    const shotFilter = state.settings.filter;
    const shotStrength = state.settings.strength;
    const shotExposure = state.settings.exposure;

    if (!isAuto && state.settings.autoShutter) {
      state.autoShutter.notifyManualShot(state.lastFingerprint, shotQuad);
      renderAutoCountdownUI(null);
    }

    const blob = await captureVisibleVideoBlob(0.92);
    if (!blob) return;

    enqueueJob(() =>
      processCapturedSourceBlob(blob, shotQuad, {
        isBookMode: shotBookMode,
        bookDirection: shotBookDir,
        filter: shotFilter,
        strength: shotStrength,
        exposure: shotExposure,
      })
    );
  } finally {
    state.isCapturingShot = false;
    if (state.activeView === 'export') schedulePdfBuild();
  }
}

function runLiveDetectionStep() {
  if (!state.hasLiveCamera || state.activeView !== 'scan') return;
  if (state.settings.isFrameLocked && !state.settings.autoShutter) {
    renderLiveOverlay(state.stabilizer.currentQuad, 'locked', null);
    return;
  }
  if (els.video.readyState < 2) return;

  const crop = getVisibleVideoCropRect();
  if (!crop) return;

  if (!detectCanvas) detectCanvas = document.createElement('canvas');
  const scale = Math.min(1, 360 / Math.max(crop.sw, crop.sh));
  const dw = Math.max(48, Math.round(crop.sw * scale));
  const dh = Math.max(48, Math.round(crop.sh * scale));
  if (detectCanvas.width !== dw || detectCanvas.height !== dh) {
    detectCanvas.width = dw;
    detectCanvas.height = dh;
  }

  const ctx = detectCanvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(els.video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, dw, dh);
  const imgData = ctx.getImageData(0, 0, dw, dh);
  const detection = detectDocumentQuad(imgData, {
    isBookMode: state.settings.isBookMode,
    maxDim: 360,
    prevQuad: state.stabilizer.hasDetection ? state.stabilizer.currentQuad : null,
  });

  const stabRes = state.settings.isFrameLocked
    ? { quad: cloneQuad(state.stabilizer.currentQuad), status: 'locked', stableFrames: 99 }
    : state.stabilizer.update(detection);

  const fp = computeFrameGridFingerprint(imgData);
  state.lastFingerprint = fp;

  let autoStep = null;
  if (state.settings.autoShutter && !state.isCapturingShot) {
    autoStep = state.autoShutter.update({
      nowMs: performance.now(),
      detection,
      stabilizerResult: stabRes,
      fingerprint: fp,
      isFrameLocked: state.settings.isFrameLocked,
    });
  }

  renderLiveOverlay(stabRes.quad, stabRes.status, autoStep);

  if (autoStep?.state === 'fired') {
    triggerLiveCapture({ isAuto: true });
  }
}

function startDetectionLoop() {
  stopDetectionLoop();
  state.detectTimer = setInterval(runLiveDetectionStep, 120);
}

function stopDetectionLoop() {
  if (state.detectTimer) {
    clearInterval(state.detectTimer);
    state.detectTimer = null;
  }
}

async function initCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showCameraFallback('瀏覽器暫時唔支援實時鏡頭（需要 HTTPS 環境或 Safari），請用相簿批次匯入或原生相機！');
    return;
  }

  // Timeout fallback so if WebKit/Electron holds the permission call without rejecting,
  // the user immediately gets usable guidance instead of a silent wait.
  const timeoutId = setTimeout(() => {
    if (!state.hasLiveCamera) {
      showCameraFallback(
        '實時鏡頭未回應或未授權。你可隨時喺下面按「相簿批次匯入」一次處理多張相片，或「載入示範」測試！'
      );
    }
  }, 2500);

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 2560 },
        height: { ideal: 1920 },
      },
      audio: false,
    });

    state.stream = stream;
    state.track = stream.getVideoTracks()[0] || null;
    els.video.srcObject = stream;
    await els.video.play();

    // Wait briefly for actual video dimensions before hiding fallback card
    const waitStart = performance.now();
    while ((!els.video.videoWidth || !els.video.videoHeight) && performance.now() - waitStart < 1500) {
      await new Promise((r) => setTimeout(r, 80));
    }

    if (!els.video.videoWidth || !els.video.videoHeight) {
      clearTimeout(timeoutId);
      showCameraFallback(
        '偵測唔到有效鏡頭畫面。請用「相簿批次匯入」或「原相機」拍攝，或按「載入示範」試用！'
      );
      return;
    }

    clearTimeout(timeoutId);
    state.hasLiveCamera = true;
    els.cameraFallback.classList.add('hidden');
    els.btnShutter.disabled = false;

    const caps = state.track?.getCapabilities ? state.track.getCapabilities() : {};
    if (caps.torch) {
      els.btnTorch.classList.remove('hidden');
    }

    startDetectionLoop();
  } catch (err) {
    clearTimeout(timeoutId);
    console.warn('Camera fallback:', err);
    showCameraFallback(
      '未授權實時鏡頭或處於非 HTTPS 預覽環境。你可以用原生相機狂影完一輪，再按下面「相簿批次匯入」一次處理！'
    );
  }
}

function showCameraFallback(reason) {
  state.hasLiveCamera = false;
  els.fallbackReason.textContent = reason;
  els.cameraFallback.classList.remove('hidden');
  renderLiveOverlay(
    state.stabilizer.currentQuad,
    state.settings.isFrameLocked ? 'locked' : 'fallback'
  );
}

function drawLoupe(canvasEl, normPt, drawFn) {
  canvasEl.classList.remove('hidden');
  // Position loupe on opposite side of finger so it is never obscured
  canvasEl.style.left = normPt.x > 0.5 ? '14px' : 'auto';
  canvasEl.style.right = normPt.x <= 0.5 ? '14px' : 'auto';
  canvasEl.style.top = '14px';

  const ctx = canvasEl.getContext('2d');
  const w = canvasEl.width;
  const h = canvasEl.height;
  ctx.clearRect(0, 0, w, h);
  ctx.save();
  ctx.beginPath();
  ctx.arc(w / 2, h / 2, w / 2, 0, Math.PI * 2);
  ctx.clip();
  drawFn(ctx, w, h, normPt);

  // Crosshair
  ctx.strokeStyle = '#2dd4bf';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(w / 2 - 14, h / 2);
  ctx.lineTo(w / 2 + 14, h / 2);
  ctx.moveTo(w / 2, h / 2 - 14);
  ctx.lineTo(w / 2, h / 2 + 14);
  ctx.stroke();
  ctx.restore();
}

function bindLiveCornerDrag() {
  let activeCorner = -1;

  els.liveHandles.addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('.corner-dot');
    if (!handle) return;
    activeCorner = Number(handle.dataset.corner);
    els.liveHandles.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  els.liveHandles.addEventListener('pointermove', (e) => {
    if (activeCorner < 0) return;
    const rect = els.liveHandles.getBoundingClientRect();
    const nx = Math.min(0.99, Math.max(0.01, (e.clientX - rect.left) / rect.width));
    const ny = Math.min(0.99, Math.max(0.01, (e.clientY - rect.top) / rect.height));

    const next = cloneQuad(state.stabilizer.currentQuad);
    next[activeCorner] = { x: nx, y: ny };
    const ordered = orderQuadCorners(next);

    // Dragging a corner on live viewfinder automatically locks the frame!
    state.settings.isFrameLocked = true;
    state.settings.lockedQuad = ordered;
    saveSettings(state.settings);
    state.stabilizer.lock(ordered);
    state.autoShutter.rearm();
    syncScanControlUI();
    renderLiveOverlay(ordered, 'locked', null);

    if (state.hasLiveCamera && els.video.readyState >= 2) {
      const crop = getVisibleVideoCropRect();
      if (crop) {
        drawLoupe(els.liveLoupe, { x: nx, y: ny }, (ctx, lw, lh, pt) => {
          const cx = crop.sx + pt.x * crop.sw;
          const cy = crop.sy + pt.y * crop.sh;
          const sampleSize = Math.min(crop.sw, crop.sh) * 0.22;
          ctx.drawImage(
            els.video,
            cx - sampleSize * 0.5,
            cy - sampleSize * 0.5,
            sampleSize,
            sampleSize,
            0,
            0,
            lw,
            lh
          );
        });
      }
    }
  });

  const endDrag = () => {
    activeCorner = -1;
    els.liveLoupe.classList.add('hidden');
  };
  els.liveHandles.addEventListener('pointerup', endDrag);
  els.liveHandles.addEventListener('pointercancel', endDrag);
}

// =========================================================================
// Scan Controls Sync & Event Handlers
// =========================================================================

function syncScanControlUI() {
  const s = state.settings;
  els.btnAutoShutter.classList.toggle('active', s.autoShutter);
  els.btnLockFrame.classList.toggle('warn-active', s.isFrameLocked);
  els.btnShutter.classList.toggle('locked-ring', s.isFrameLocked);
  els.btnLockFrame.innerHTML = s.isFrameLocked
    ? `<svg class="svg-ico svg-ico-sm" viewBox="0 0 24 24"><rect x="4" y="11" width="16" height="9" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg><span>已鎖定框</span>`
    : `<svg class="svg-ico svg-ico-sm" viewBox="0 0 24 24"><rect x="4" y="11" width="16" height="9" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.4-2"/></svg><span>鎖定框</span>`;

  els.btnBookMode.classList.toggle('active', s.isBookMode);
  els.bookDirRow.classList.toggle('hidden', !s.isBookMode);
  els.btnDirLtr.classList.toggle('active', s.bookDirection === 'ltr');
  els.btnDirRtl.classList.toggle('active', s.bookDirection === 'rtl');

  els.liveFilterPills.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.filter === s.filter);
  });

  els.liveExposure.value = String(s.exposure);
  const expText = s.exposure > 0 ? `+${s.exposure}` : String(s.exposure);
  els.liveExposureVal.textContent = expText;
  els.btnEvToggle.classList.toggle('warn-active', s.exposure !== 0);
  els.btnEvToggle.textContent = s.exposure !== 0 ? `EV ${expText}` : '±EV';
}

function bindScanEvents() {
  els.btnAutoShutter.addEventListener('click', () => {
    state.settings.autoShutter = !state.settings.autoShutter;
    state.autoShutter.reset();
    renderAutoCountdownUI(null);
    saveSettings(state.settings);
    syncScanControlUI();
    showToast(
      state.settings.autoShutter
        ? '已開啟 3 秒自動拍：認準紙邊穩定即自動影'
        : '已改為手動點擊快門拍攝'
    );
  });

  els.btnLockFrame.addEventListener('click', () => {
    state.settings.isFrameLocked = !state.settings.isFrameLocked;
    if (state.settings.isFrameLocked) {
      const q = cloneQuad(state.stabilizer.currentQuad);
      state.settings.lockedQuad = q;
      state.stabilizer.lock(q);
      renderLiveOverlay(q, 'locked');
      showToast('已鎖定裁切框：連影多頁唔會亂跳');
    } else {
      state.stabilizer.unlock();
      renderLiveOverlay(state.stabilizer.currentQuad, 'tracking');
      showToast('已解鎖：恢復自動邊緣追蹤');
    }
    saveSettings(state.settings);
    syncScanControlUI();
  });

  els.scanSubBar.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.preset;
      const q = presetQuad(preset);
      if (preset === 'book' && !state.settings.isBookMode) {
        state.settings.isBookMode = true;
        state.stabilizer.setBookMode(true);
      }
      state.settings.isFrameLocked = true;
      state.settings.lockedQuad = q;
      state.stabilizer.lock(q);
      saveSettings(state.settings);
      syncScanControlUI();
      renderLiveOverlay(q, 'locked');
      showToast(`已套用「${btn.textContent}」鎖定框`);
    });
  });

  els.btnBookMode.addEventListener('click', () => {
    state.settings.isBookMode = !state.settings.isBookMode;
    state.stabilizer.setBookMode(state.settings.isBookMode);
    if (!state.settings.isFrameLocked) {
      state.stabilizer.reset(state.settings.isBookMode);
    }
    saveSettings(state.settings);
    syncScanControlUI();
    renderLiveOverlay(
      state.stabilizer.currentQuad,
      state.settings.isFrameLocked ? 'locked' : 'fallback'
    );
  });

  els.btnDirLtr.addEventListener('click', () => {
    state.settings.bookDirection = 'ltr';
    saveSettings(state.settings);
    syncScanControlUI();
  });

  els.btnDirRtl.addEventListener('click', () => {
    state.settings.bookDirection = 'rtl';
    saveSettings(state.settings);
    syncScanControlUI();
  });

  els.btnEvToggle.addEventListener('click', () => {
    const isOpen = !els.evPopover.classList.toggle('hidden');
    els.btnEvToggle.classList.toggle('active', isOpen);
  });

  let torchOn = false;
  els.btnTorch.addEventListener('click', async () => {
    if (!state.track) return;
    torchOn = !torchOn;
    try {
      await state.track.applyConstraints({ advanced: [{ torch: torchOn }] });
      els.btnTorch.classList.toggle('warn-active', torchOn);
    } catch {
      showToast('此鏡頭暫不支援網頁補光燈');
    }
  });

  els.liveFilterPills.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings.filter = btn.dataset.filter;
      saveSettings(state.settings);
      syncScanControlUI();
    });
  });

  els.liveExposure.addEventListener('input', () => {
    const val = Number(els.liveExposure.value);
    state.settings.exposure = val;
    saveSettings(state.settings);
    syncScanControlUI();

    if (state.track?.getCapabilities) {
      const caps = state.track.getCapabilities();
      if (caps.exposureCompensation) {
        const min = caps.exposureCompensation.min ?? -2;
        const max = caps.exposureCompensation.max ?? 2;
        const ev = Math.max(min, Math.min(max, (val / 30) * Math.min(2, max)));
        state.track.applyConstraints({ advanced: [{ exposureCompensation: ev }] }).catch(() => {});
      }
    }
  });

  // Shutter button (instant flash + background processing queue)
  els.btnShutter.addEventListener('click', () => {
    if (!state.hasLiveCamera) {
      els.inputNativeCam.click();
      return;
    }
    triggerLiveCapture({ isAuto: false });
  });

  // Batch & Native file import
  const openBatch = () => els.inputBatchFiles.click();
  const openNative = () => els.inputNativeCam.click();

  els.btnBatchImport.addEventListener('click', openBatch);
  els.btnFallbackImport.addEventListener('click', openBatch);
  els.btnNativeShot.addEventListener('click', openNative);
  els.btnFallbackNative.addEventListener('click', openNative);

  const handleFilesSelected = (fileList) => {
    const files = Array.from(fileList || []).filter((f) => f.type.startsWith('image/') || !f.type);
    if (files.length === 0) return;
    showToast(`已排入 ${files.length} 張相片，正在背景裁切優化...`);
    for (const file of files) {
      enqueueJob(() => processCapturedSourceBlob(file, null));
    }
  };

  els.inputBatchFiles.addEventListener('change', (e) => {
    handleFilesSelected(e.target.files);
    e.target.value = '';
  });

  els.inputNativeCam.addEventListener('change', (e) => {
    handleFilesSelected(e.target.files);
    e.target.value = '';
  });

  els.btnLoadDemo.addEventListener('click', loadDemoSamplePages);

  els.btnGoReview.addEventListener('click', () => switchView('review'));
}

// =========================================================================
// Built-in Demo Sample Generator (For Instant Testing Without Camera)
// =========================================================================

async function generateSyntheticDemoBlobs() {
  const makeBlob = (drawFn, w, h) =>
    new Promise((resolve) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      drawFn(ctx, w, h);
      c.toBlob(
        (b) => {
          c.width = 1;
          c.height = 1;
          resolve(b);
        },
        'image/jpeg',
        0.92
      );
    });

  // 1. Tilted Exam Worksheet with shadowed gradient, pastel highlighter & dark inner table
  const sheetBlob = await makeBlob((ctx, w, h) => {
    ctx.fillStyle = '#2c221b'; // dark wooden desk
    ctx.fillRect(0, 0, w, h);

    ctx.beginPath();
    ctx.moveTo(w * 0.11, h * 0.08);
    ctx.lineTo(w * 0.89, h * 0.11);
    ctx.lineTo(w * 0.92, h * 0.91);
    ctx.lineTo(w * 0.08, h * 0.89);
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, '#c2c6cc'); // left/top shadow
    grad.addColorStop(1, '#eceff3'); // bright side
    ctx.fillStyle = grad;
    ctx.fill();

    // Title + Pastel Highlighters + Inner Dark Table
    ctx.fillStyle = '#1e293b';
    ctx.font = 'bold 28px sans-serif';
    ctx.fillText('HKDSE Chemistry · Topic III Metals', w * 0.16, h * 0.18);

    // Yellow highlighter strip
    ctx.fillStyle = '#faf49b';
    ctx.fillRect(w * 0.16, h * 0.21, w * 0.56, 28);
    ctx.fillStyle = '#0f172a';
    ctx.font = '20px sans-serif';
    ctx.fillText('Key Point: Reactivity Series & Displacement', w * 0.17, h * 0.232);

    // Blue info box
    ctx.fillStyle = '#cde8fa';
    ctx.fillRect(w * 0.16, h * 0.27, w * 0.65, 58);
    ctx.fillStyle = '#1e3a8a';
    ctx.fillText('2Mg(s) + O2(g) -> 2MgO(s)', w * 0.19, h * 0.308);

    // Dark grid table inside worksheet (must NOT fool edge detector!)
    ctx.strokeStyle = '#111827';
    ctx.lineWidth = 4;
    ctx.strokeRect(w * 0.18, h * 0.38, w * 0.64, h * 0.42);
    for (let i = 1; i <= 3; i++) {
      ctx.beginPath();
      ctx.moveTo(w * 0.18, h * (0.38 + i * 0.105));
      ctx.lineTo(w * 0.82, h * (0.38 + i * 0.105));
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(w * 0.45, h * 0.38);
    ctx.lineTo(w * 0.45, h * 0.8);
    ctx.stroke();
  }, 900, 1200);

  // 2. Two-Page Open Book Spread with darkened center spine shadow
  const bookBlob = await makeBlob((ctx, w, h) => {
    ctx.fillStyle = '#1f2937';
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = '#ebedf0';
    ctx.fillRect(w * 0.05, h * 0.12, w * 0.9, h * 0.76);

    // Spine gutter shadow
    const spineGrad = ctx.createLinearGradient(w * 0.45, 0, w * 0.55, 0);
    spineGrad.addColorStop(0, 'rgba(0,0,0,0)');
    spineGrad.addColorStop(0.5, 'rgba(20,25,35,0.42)');
    spineGrad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = spineGrad;
    ctx.fillRect(w * 0.45, h * 0.12, w * 0.1, h * 0.76);

    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 26px sans-serif';
    ctx.fillText('Page 12 (Left)', w * 0.1, h * 0.22);
    ctx.fillText('Page 13 (Right)', w * 0.56, h * 0.22);

    ctx.fillStyle = '#334155';
    for (let row = 0; row < 8; row++) {
      ctx.fillRect(w * 0.1, h * (0.28 + row * 0.065), w * 0.33, 12);
      ctx.fillRect(w * 0.56, h * (0.28 + row * 0.065), w * 0.33, 12);
    }
  }, 1200, 900);

  return [
    { blob: sheetBlob, isBookMode: false },
    { blob: bookBlob, isBookMode: true },
  ];
}

async function loadDemoSamplePages() {
  showToast('正在產生示範試卷與跨頁書本...');
  const items = await generateSyntheticDemoBlobs();
  for (const item of items) {
    await enqueueJob(() =>
      processCapturedSourceBlob(item.blob, null, {
        isBookMode: item.isBookMode,
        bookDirection: state.settings.bookDirection,
      })
    );
  }
  showToast(`已載入示範頁面（共 ${state.pages.length} 頁），進入整理台！`);
  switchView('review');
}

// =========================================================================
// View 2: Review & Batch Organizer
// =========================================================================

function revokeThumbUrls() {
  for (const u of state.thumbUrls) URL.revokeObjectURL(u);
  state.thumbUrls = [];
}

function renderReviewGrid() {
  revokeThumbUrls();
  els.reviewCount.textContent = String(state.pages.length);
  els.pagesGrid.innerHTML = '';

  if (state.pages.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText =
      'grid-column:1/-1;text-align:center;padding:42px 16px;color:#94a3b8;font-size:14px;';
    empty.textContent = '暫時未有掃描頁面，請返回拍攝或從相簿匯入。';
    els.pagesGrid.appendChild(empty);
    return;
  }

  state.pages.forEach((page, idx) => {
    const card = document.createElement('div');
    card.className = 'page-card';

    const thumbBox = document.createElement('div');
    thumbBox.className = 'page-thumb-box';
    if (page.isBlank) {
      const blank = document.createElement('div');
      blank.className = 'blank-placeholder';
      blank.textContent = '空白頁\n（雙面打印補白）';
      thumbBox.appendChild(blank);
    } else {
      const img = document.createElement('img');
      const url = URL.createObjectURL(page.thumbBlob || page.processedBlob);
      state.thumbUrls.push(url);
      img.src = url;
      img.alt = `第 ${idx + 1} 頁`;
      thumbBox.appendChild(img);
      thumbBox.addEventListener('click', () => openPageEditor(idx));

      const fBadge = document.createElement('span');
      fBadge.className = 'page-filter-badge';
      fBadge.textContent = FILTER_LABELS[page.filter] || '自然護色';
      thumbBox.appendChild(fBadge);
    }

    const numBadge = document.createElement('span');
    numBadge.className = 'page-num-badge';
    numBadge.textContent = `第 ${idx + 1} 頁`;
    thumbBox.appendChild(numBadge);

    const actions = document.createElement('div');
    actions.className = 'page-card-actions';

    const btnLeft = document.createElement('button');
    btnLeft.className = 'icon-btn';
    btnLeft.innerHTML =
      '<svg class="svg-ico svg-ico-sm" viewBox="0 0 24 24"><path d="m15 18-6-6 6-6"/></svg>';
    btnLeft.disabled = idx === 0;
    btnLeft.title = '前移一頁';
    btnLeft.setAttribute('aria-label', '前移一頁');
    btnLeft.addEventListener('click', () => movePage(idx, -1));

    const btnRight = document.createElement('button');
    btnRight.className = 'icon-btn';
    btnRight.innerHTML =
      '<svg class="svg-ico svg-ico-sm" viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></svg>';
    btnRight.disabled = idx === state.pages.length - 1;
    btnRight.title = '後移一頁';
    btnRight.setAttribute('aria-label', '後移一頁');
    btnRight.addEventListener('click', () => movePage(idx, 1));

    const btnEdit = document.createElement('button');
    btnEdit.className = 'icon-btn';
    btnEdit.innerHTML =
      '<svg class="svg-ico svg-ico-sm" viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
    btnEdit.disabled = Boolean(page.isBlank);
    btnEdit.title = '精修裁切 / 一開二 / 調色';
    btnEdit.setAttribute('aria-label', '精修此頁');
    btnEdit.addEventListener('click', () => openPageEditor(idx));

    const btnBlank = document.createElement('button');
    btnBlank.className = 'icon-btn';
    btnBlank.innerHTML =
      '<svg class="svg-ico svg-ico-sm" viewBox="0 0 24 24"><path d="M12 5v14"/><path d="M5 12h14"/></svg>';
    btnBlank.title = '於後方加空白頁';
    btnBlank.setAttribute('aria-label', '於後方加空白頁');
    btnBlank.addEventListener('click', () => insertBlankPageAfter(idx));

    const btnDel = document.createElement('button');
    btnDel.className = 'icon-btn';
    btnDel.innerHTML =
      '<svg class="svg-ico svg-ico-sm" viewBox="0 0 24 24"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6v14a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V6"/></svg>';
    btnDel.title = '刪除此頁';
    btnDel.setAttribute('aria-label', '刪除此頁');
    btnDel.addEventListener('click', () => removePage(idx));

    actions.append(btnLeft, btnRight, btnEdit, btnBlank, btnDel);
    card.append(thumbBox, actions);
    els.pagesGrid.appendChild(card);
  });
}

async function normalizeAndPersistOrders() {
  state.pages.forEach((p, idx) => {
    p.order = (idx + 1) * 1000;
  });
  await putPagesBatch(state.pages);
}

async function movePage(idx, delta) {
  const target = idx + delta;
  if (target < 0 || target >= state.pages.length) return;
  const tmp = state.pages[idx];
  state.pages[idx] = state.pages[target];
  state.pages[target] = tmp;
  await normalizeAndPersistOrders();
  updateQueueHud();
  renderReviewGrid();
}

async function insertBlankPageAfter(idx) {
  const blank = {
    id: uid(),
    order: 0,
    isBlank: true,
    width: 595.28,
    height: 841.89,
    createdAt: Date.now(),
  };
  state.pages.splice(idx + 1, 0, blank);
  await normalizeAndPersistOrders();
  updateQueueHud();
  renderReviewGrid();
  showToast('已加入空白頁');
}

async function removePage(idx) {
  const page = state.pages[idx];
  if (!page) return;
  state.pages.splice(idx, 1);
  await deletePage(page.id);
  await normalizeAndPersistOrders();
  updateQueueHud();
  renderReviewGrid();
}

function bindReviewEvents() {
  els.btnBackScan.addEventListener('click', () => switchView('scan'));
  els.btnGoExport.addEventListener('click', () => {
    if (state.pages.length === 0) {
      showToast('請先掃描最少一頁');
      return;
    }
    switchView('export');
  });

  els.btnAddBlankEnd.addEventListener('click', () =>
    insertBlankPageAfter(state.pages.length - 1)
  );

  els.btnClearAll.addEventListener('click', async () => {
    if (state.pages.length === 0) return;
    state.pages = [];
    state.queueErrors = 0;
    await clearAllPages();
    updateQueueHud();
    renderReviewGrid();
    showToast('已清空所有頁面');
  });

  els.btnBatchFilter.addEventListener('click', async () => {
    const f = state.settings.filter;
    const s = state.settings.strength;
    const e = state.settings.exposure;
    showToast(`正在將全部頁面套用「${FILTER_LABELS[f]}」...`);
    for (const p of state.pages) {
      if (p.isBlank || !p.sourceBlob) continue;
      await enqueueJob(async () => {
        const srcImg = await blobToImageData(p.sourceBlob, 2200);
        const rendered = await renderProcessedPageFromImageData(srcImg, {
          quad: p.quad,
          rotation: p.rotation || 0,
          filter: f,
          strength: s,
          exposure: e,
        });
        p.filter = f;
        p.strength = s;
        p.exposure = e;
        p.processedBlob = rendered.processedBlob;
        p.thumbBlob = rendered.thumbBlob;
        p.width = rendered.width;
        p.height = rendered.height;
        await putPage(p);
      });
    }
    await state.queueChain;
    renderReviewGrid();
    showToast('全部頁面濾鏡已更新');
  });

  els.btnBatchRecrop.addEventListener('click', async () => {
    const q =
      state.settings.lockedQuad || state.stabilizer.currentQuad || defaultQuadForMode(false);
    showToast('正在用目前裁切框重裁全部頁面...');
    for (const p of state.pages) {
      if (p.isBlank || !p.sourceBlob) continue;
      await enqueueJob(async () => {
        const srcImg = await blobToImageData(p.sourceBlob, 2200);
        const rendered = await renderProcessedPageFromImageData(srcImg, {
          quad: q,
          rotation: p.rotation || 0,
          filter: p.filter || state.settings.filter,
          strength: p.strength ?? state.settings.strength,
          exposure: p.exposure ?? state.settings.exposure,
        });
        p.quad = cloneQuad(q);
        p.processedBlob = rendered.processedBlob;
        p.thumbBlob = rendered.thumbBlob;
        p.width = rendered.width;
        p.height = rendered.height;
        await putPage(p);
      });
    }
    await state.queueChain;
    renderReviewGrid();
    showToast('已全部套用固定框重裁');
  });
}

// =========================================================================
// Single-Page Precision Editor Modal (Crop + 2.5x Loupe + Book Split + Color)
// =========================================================================

async function openPageEditor(idx) {
  const page = state.pages[idx];
  if (!page || page.isBlank || !page.sourceBlob) return;

  const srcImg = await blobToImageData(page.sourceBlob, 1400);
  const fullSrcImg = await blobToImageData(page.sourceBlob, 2200);

  state.editor = {
    pageIndex: idx,
    tab: 'crop',
    srcPreviewImg: srcImg,
    fullSrcImg,
    quad: cloneQuad(page.quad || defaultQuadForMode(false)),
    rotation: page.rotation || 0,
    filter: page.filter || state.settings.filter,
    strength: page.strength ?? state.settings.strength,
    exposure: page.exposure ?? state.settings.exposure,
    gutterRatio: 0.5,
    splitDir: state.settings.bookDirection,
    warpedPreviewImg: null,
  };

  els.editorTitle.textContent = `精修第 ${idx + 1} 頁`;
  els.modalEditor.classList.remove('hidden');
  setEditorTab('crop');
}

function setEditorTab(tab) {
  if (!state.editor) return;
  state.editor.tab = tab;

  els.modalEditor.querySelectorAll('[data-edtab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.edtab === tab);
  });

  els.edPanelCrop.classList.toggle('hidden', tab !== 'crop');
  els.edPanelSplit.classList.toggle('hidden', tab !== 'split');
  els.edPanelColor.classList.toggle('hidden', tab !== 'color');

  if (tab === 'split') {
    let warped = warpPerspectiveToImageData(state.editor.srcPreviewImg, state.editor.quad, 1100);
    if (state.editor.rotation) warped = rotateImageData90(warped, state.editor.rotation);
    state.editor.warpedPreviewImg = warped;
    state.editor.gutterRatio = detectBookGutter(warped);
    els.edGutterSlider.value = String((state.editor.gutterRatio * 100).toFixed(1));
    els.edGutterVal.textContent = `${(state.editor.gutterRatio * 100).toFixed(1)}%`;
  } else if (tab === 'color') {
    let warped = warpPerspectiveToImageData(state.editor.srcPreviewImg, state.editor.quad, 1000);
    if (state.editor.rotation) warped = rotateImageData90(warped, state.editor.rotation);
    state.editor.warpedPreviewImg = warped;
  }

  syncEditorColorUI();
  renderEditorCanvas();
}

function syncEditorColorUI() {
  const ed = state.editor;
  if (!ed) return;
  els.edFilterPills.querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.edfilter === ed.filter);
  });
  els.edStrength.value = String(ed.strength);
  els.edStrengthVal.textContent = String(ed.strength);
  els.edExposure.value = String(ed.exposure);
  els.edExposureVal.textContent = ed.exposure > 0 ? `+${ed.exposure}` : String(ed.exposure);
  els.btnEdSplitLtr.classList.toggle('active', ed.splitDir === 'ltr');
  els.btnEdSplitRtl.classList.toggle('active', ed.splitDir === 'rtl');
}

function renderEditorCanvas() {
  const ed = state.editor;
  if (!ed) return;
  const ctx = els.editorCanvas.getContext('2d');

  if (ed.tab === 'crop') {
    els.editorCanvas.width = ed.srcPreviewImg.width;
    els.editorCanvas.height = ed.srcPreviewImg.height;
    ctx.putImageData(ed.srcPreviewImg, 0, 0);

    els.edQuadPoly.classList.remove('hidden');
    els.edGutterLine.classList.add('hidden');
    els.edHandles.classList.remove('hidden');
    els.edHandles.querySelectorAll('.corner-dot').forEach((h, i) => {
      h.style.left = `${(ed.quad[i].x * 100).toFixed(2)}%`;
      h.style.top = `${(ed.quad[i].y * 100).toFixed(2)}%`;
    });
    els.edQuadPoly.setAttribute(
      'points',
      ed.quad.map((p) => `${(p.x * 1000).toFixed(1)},${(p.y * 1000).toFixed(1)}`).join(' ')
    );
  } else if (ed.tab === 'split') {
    const img = ed.warpedPreviewImg;
    els.editorCanvas.width = img.width;
    els.editorCanvas.height = img.height;
    ctx.putImageData(img, 0, 0);

    els.edQuadPoly.classList.add('hidden');
    els.edHandles.classList.add('hidden');
    els.edGutterLine.classList.remove('hidden');
    const gx = (ed.gutterRatio * 1000).toFixed(1);
    els.edGutterLine.setAttribute('x1', gx);
    els.edGutterLine.setAttribute('x2', gx);
    els.edGutterLine.setAttribute('y1', '0');
    els.edGutterLine.setAttribute('y2', '1000');
  } else {
    const enhanced = enhanceImageData(ed.warpedPreviewImg, {
      filter: ed.filter,
      strength: ed.strength,
      exposure: ed.exposure,
    });
    els.editorCanvas.width = enhanced.width;
    els.editorCanvas.height = enhanced.height;
    ctx.putImageData(enhanced, 0, 0);

    els.edQuadPoly.classList.add('hidden');
    els.edGutterLine.classList.add('hidden');
    els.edHandles.classList.add('hidden');
  }
}

function bindEditorEvents() {
  els.modalEditor.querySelectorAll('[data-edtab]').forEach((btn) => {
    btn.addEventListener('click', () => setEditorTab(btn.dataset.edtab));
  });

  els.btnEditorCancel.addEventListener('click', () => {
    state.editor = null;
    els.modalEditor.classList.add('hidden');
  });

  els.btnEditorRotate.addEventListener('click', () => {
    if (!state.editor) return;
    state.editor.rotation = (state.editor.rotation + 90) % 360;
    if (state.editor.tab !== 'crop') {
      setEditorTab(state.editor.tab);
    } else {
      showToast(`已設定旋轉 ${state.editor.rotation}°（儲存時套用）`);
    }
  });

  els.btnEdAutoQuad.addEventListener('click', () => {
    if (!state.editor) return;
    const det = detectDocumentQuad(state.editor.srcPreviewImg, { maxDim: 420 });
    state.editor.quad = det.quad;
    renderEditorCanvas();
    showToast(det.isFallback ? '未見明顯對比邊，已重設標準框' : '已重新偵測紙張四角');
  });

  els.btnEdSetLock.addEventListener('click', () => {
    if (!state.editor) return;
    const q = cloneQuad(state.editor.quad);
    state.settings.isFrameLocked = true;
    state.settings.lockedQuad = q;
    state.stabilizer.lock(q);
    saveSettings(state.settings);
    syncScanControlUI();
    showToast('已將此框設為全局鎖定框！');
  });

  // Corner drag & gutter drag inside editor
  let dragCorner = -1;
  let draggingGutter = false;

  els.edHandles.addEventListener('pointerdown', (e) => {
    if (!state.editor || state.editor.tab !== 'crop') return;
    const h = e.target.closest('.corner-dot');
    if (h) {
      dragCorner = Number(h.dataset.edcorner);
      els.edHandles.setPointerCapture(e.pointerId);
      e.preventDefault();
    }
  });

  els.edHandles.addEventListener('pointermove', (e) => {
    if (!state.editor || dragCorner < 0 || state.editor.tab !== 'crop') return;
    const rect = els.edHandles.getBoundingClientRect();
    const nx = Math.min(0.99, Math.max(0.01, (e.clientX - rect.left) / rect.width));
    const ny = Math.min(0.99, Math.max(0.01, (e.clientY - rect.top) / rect.height));

    const next = cloneQuad(state.editor.quad);
    next[dragCorner] = { x: nx, y: ny };
    state.editor.quad = clampQuad(orderQuadCorners(next));
    renderEditorCanvas();

    drawLoupe(els.edLoupe, { x: nx, y: ny }, (ctx, lw, lh, pt) => {
      const sw = els.editorCanvas.width;
      const sh = els.editorCanvas.height;
      const cx = pt.x * sw;
      const cy = pt.y * sh;
      const sample = Math.min(sw, sh) * 0.22;
      ctx.drawImage(
        els.editorCanvas,
        cx - sample * 0.5,
        cy - sample * 0.5,
        sample,
        sample,
        0,
        0,
        lw,
        lh
      );
    });
  });

  const endEdCorner = () => {
    dragCorner = -1;
    els.edLoupe.classList.add('hidden');
  };
  els.edHandles.addEventListener('pointerup', endEdCorner);
  els.edHandles.addEventListener('pointercancel', endEdCorner);

  els.editorSvg.addEventListener('pointerdown', (e) => {
    if (!state.editor || state.editor.tab !== 'split') return;
    draggingGutter = true;
    els.editorSvg.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  els.editorSvg.addEventListener('pointermove', (e) => {
    if (!state.editor || !draggingGutter || state.editor.tab !== 'split') return;
    const rect = els.editorSvg.getBoundingClientRect();
    const nx = Math.min(0.99, Math.max(0.01, (e.clientX - rect.left) / rect.width));
    const g = Math.min(0.65, Math.max(0.35, nx));
    state.editor.gutterRatio = g;
    els.edGutterSlider.value = String((g * 100).toFixed(1));
    els.edGutterVal.textContent = `${(g * 100).toFixed(1)}%`;
    renderEditorCanvas();
  });

  const endEdDrag = () => {
    draggingGutter = false;
  };
  els.editorSvg.addEventListener('pointerup', endEdDrag);
  els.editorSvg.addEventListener('pointercancel', endEdDrag);

  els.edGutterSlider.addEventListener('input', () => {
    if (!state.editor) return;
    const pct = Number(els.edGutterSlider.value);
    state.editor.gutterRatio = pct / 100;
    els.edGutterVal.textContent = `${pct.toFixed(1)}%`;
    renderEditorCanvas();
  });

  els.btnEdSplitLtr.addEventListener('click', () => {
    if (!state.editor) return;
    state.editor.splitDir = 'ltr';
    syncEditorColorUI();
  });
  els.btnEdSplitRtl.addEventListener('click', () => {
    if (!state.editor) return;
    state.editor.splitDir = 'rtl';
    syncEditorColorUI();
  });

  els.btnEdExecSplit.addEventListener('click', async () => {
    const ed = state.editor;
    if (!ed) return;
    const page = state.pages[ed.pageIndex];
    if (!page) return;

    els.btnEdExecSplit.disabled = true;
    try {
      let fullWarped = warpPerspectiveToImageData(ed.fullSrcImg, ed.quad, SCAN_EDGE);
      if (ed.rotation) fullWarped = rotateImageData90(fullWarped, ed.rotation);

      const halves = splitBookImageData(fullWarped, {
        gutterRatio: ed.gutterRatio,
        direction: ed.splitDir,
        trimSpineRatio: 0.012,
      });

      const created = [];
      for (const halfImg of halves) {
        const enhanced = enhanceImageData(halfImg, {
          filter: ed.filter,
          strength: ed.strength,
          exposure: ed.exposure,
        });
        const { blob: processedBlob, width, height } = await imageDataToJpegBlob(
          enhanced,
          SCAN_JPEG_QUALITY,
          SCAN_EDGE
        );
        const { blob: thumbBlob } = await imageDataToJpegBlob(enhanced, 0.76, 480);
        const { blob: halfSrcBlob } = await imageDataToJpegBlob(halfImg, 0.9, SCAN_EDGE);

        created.push({
          id: uid(),
          order: 0,
          isBlank: false,
          sourceBlob: halfSrcBlob,
          processedBlob,
          thumbBlob,
          width,
          height,
          quad: [
            { x: 0.005, y: 0.005 },
            { x: 0.995, y: 0.005 },
            { x: 0.995, y: 0.995 },
            { x: 0.005, y: 0.995 },
          ],
          rotation: 0,
          filter: ed.filter,
          strength: ed.strength,
          exposure: ed.exposure,
          createdAt: Date.now(),
        });
      }

      await deletePage(page.id);
      state.pages.splice(ed.pageIndex, 1, ...created);
      await normalizeAndPersistOrders();

      state.editor = null;
      els.modalEditor.classList.add('hidden');
      updateQueueHud();
      renderReviewGrid();
      showToast('已將跨頁拆成兩頁！');
    } finally {
      els.btnEdExecSplit.disabled = false;
    }
  });

  // Color controls live preview
  els.edFilterPills.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.editor) return;
      state.editor.filter = btn.dataset.edfilter;
      syncEditorColorUI();
      renderEditorCanvas();
    });
  });

  els.edStrength.addEventListener('input', () => {
    if (!state.editor) return;
    state.editor.strength = Number(els.edStrength.value);
    syncEditorColorUI();
    renderEditorCanvas();
  });

  els.edExposure.addEventListener('input', () => {
    if (!state.editor) return;
    state.editor.exposure = Number(els.edExposure.value);
    syncEditorColorUI();
    renderEditorCanvas();
  });

  els.btnEditorSave.addEventListener('click', async () => {
    const ed = state.editor;
    if (!ed) return;
    const page = state.pages[ed.pageIndex];
    if (!page) return;

    els.btnEditorSave.disabled = true;
    try {
      const rendered = await renderProcessedPageFromImageData(ed.fullSrcImg, {
        quad: ed.quad,
        rotation: ed.rotation,
        filter: ed.filter,
        strength: ed.strength,
        exposure: ed.exposure,
      });

      page.quad = cloneQuad(ed.quad);
      page.rotation = ed.rotation;
      page.filter = ed.filter;
      page.strength = ed.strength;
      page.exposure = ed.exposure;
      page.processedBlob = rendered.processedBlob;
      page.thumbBlob = rendered.thumbBlob;
      page.width = rendered.width;
      page.height = rendered.height;

      await putPage(page);
      updateQueueHud();
      state.editor = null;
      els.modalEditor.classList.add('hidden');
      renderReviewGrid();
      showToast('已儲存此頁精修效果');
    } finally {
      els.btnEditorSave.disabled = false;
    }
  });
}

// =========================================================================
// View 3: Quick Naming, Even-Page Duplex Helper & Pre-Built PDF Share
// =========================================================================

const LEVEL_TAGS = new Set(['DSE', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'S3']);

function makeTagChip(tag) {
  const chip = document.createElement('button');
  chip.type = 'button';
  const isSel = state.naming.selectedTags.includes(tag);
  chip.className = `tag-chip${isSel ? ' selected' : ''}`;
  chip.append(document.createTextNode(tag));

  if (!state.naming.isPreset(tag)) {
    const del = document.createElement('span');
    del.className = 'tag-del';
    del.textContent = '×';
    del.title = '刪除自訂標籤';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      state.naming.removeCustomTag(tag);
      renderExportView();
    });
    chip.appendChild(del);
  }

  chip.addEventListener('click', () => {
    state.naming.toggleTag(tag);
    renderExportView();
  });
  return chip;
}

function renderTagCloud() {
  els.tagCloud.innerHTML = '';
  const all = state.naming.getAllTags();
  const levels = all.filter((t) => LEVEL_TAGS.has(t));
  const subjects = all.filter((t) => !LEVEL_TAGS.has(t) && state.naming.isPreset(t));
  const customs = all.filter((t) => !state.naming.isPreset(t));

  if (levels.length) {
    const lbl = document.createElement('div');
    lbl.className = 'tag-group-label';
    lbl.textContent = '年級';
    els.tagCloud.appendChild(lbl);
    levels.forEach((t) => els.tagCloud.appendChild(makeTagChip(t)));
  }

  if (subjects.length) {
    const lbl = document.createElement('div');
    lbl.className = 'tag-group-label';
    lbl.textContent = '科目與類型';
    els.tagCloud.appendChild(lbl);
    subjects.forEach((t) => els.tagCloud.appendChild(makeTagChip(t)));
  }

  if (customs.length) {
    const lbl = document.createElement('div');
    lbl.className = 'tag-group-label';
    lbl.textContent = '自訂標籤';
    els.tagCloud.appendChild(lbl);
    customs.forEach((t) => els.tagCloud.appendChild(makeTagChip(t)));
  }
}

function updateFilenamePreviewUI() {
  const fname = state.naming.buildFilename();
  els.filenamePreview.innerHTML =
    `<svg class="svg-ico svg-ico-sm" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><polyline points="14 2 14 8 20 8"/></svg>` +
    `<span></span>`;
  els.filenamePreview.querySelector('span').textContent = fname;
}

function renderExportView() {
  renderTagCloud();
  els.inputCustomTitle.value = state.naming.customTitle;
  els.chkIncludeDate.checked = state.naming.includeDate;
  updateFilenamePreviewUI();

  const s = state.settings;
  els.chkPadEven.checked = s.padToEven;
  els.btnModeA4.classList.toggle('active', s.pageMode === 'a4-fit');
  els.btnModeNative.classList.toggle('active', s.pageMode === 'native');
  els.btnQualHigh.classList.toggle('active', s.qualityMode === 'high');
  els.btnQualStd.classList.toggle('active', s.qualityMode === 'standard');

  schedulePdfBuild();
}

function updateExportPageHint() {
  const n = state.pages.length;
  const needPad = state.settings.padToEven && n > 0 && n % 2 === 1;
  els.evenPageHint.textContent = needPad
    ? `目前 ${n} 頁（單數）→ 將自動補 1 頁空白共 ${n + 1} 頁`
    : `目前 ${n} 頁（${n % 2 === 0 ? '雙面已齊偶數' : '單數頁不補白'}）`;
}

function syncExportButtons() {
  const disabled = !state.readyPdfBytes || state.sharing || state.activeView !== 'export';
  els.btnShareIos.disabled = disabled;
  els.btnDownloadPdf.disabled = disabled;
}

function invalidatePdf() {
  clearTimeout(state.exportBuildTimer);
  state.exportBuildToken++;
  state.readyPdfBytes = null;
  els.btnAcceptPages.classList.add('hidden');
  syncExportButtons();
}

function schedulePdfBuild(delayMs = 0) {
  invalidatePdf();
  if (state.activeView !== 'export') return;
  if (state.queuePending || state.isCapturingShot) {
    els.evenPageHint.textContent = '已處理 ' + state.pages.length + ' 頁，完成後再計算補白';
    els.pdfReadyBox.textContent = '正在處理餘下圖片，完成後會自動合成 PDF。';
    return;
  }

  updateExportPageHint();
  if (!state.pages.length) {
    els.pdfReadyBox.textContent = '未有掃描頁面';
    return;
  }
  if (state.queueErrors) {
    els.pdfReadyBox.textContent = '有 ' + state.queueErrors + ' 項處理失敗。請返回核對或重新匯入，再決定是否只匯出現有 ' + state.pages.length + ' 頁。';
    els.btnAcceptPages.classList.remove('hidden');
    return;
  }
  els.pdfReadyBox.textContent = '正在合成 PDF…';
  const token = state.exportBuildToken;
  // Coalesce successive jobs. A new queue item or a settings change invalidates
  // both this timer and any asynchronous reads started by an older build.
  state.exportBuildTimer = setTimeout(() => {
    buildPdf(token).catch(err => {
      if (token !== state.exportBuildToken) return;
      console.error('PDF build failed:', err);
      invalidatePdf();
      els.pdfReadyBox.textContent = '未能合成 PDF。請返回核對頁面，再試一次。';
    });
  }, delayMs);
}

async function buildPdf(token) {
  const { pageMode, padToEven, qualityMode } = state.settings;
  const pages = state.pages.slice();
  const inputPages = [];
  for (const p of pages) {
    if (p.isBlank) {
      inputPages.push({ isBlank: true, width: 595.28, height: 841.89 });
      continue;
    }
    let { processedBlob: blob, width, height } = p;
    if (qualityMode === 'standard') {
      const pixels = await blobToImageData(blob, 1600);
      if (token !== state.exportBuildToken) return;
      const compact = await imageDataToJpegBlob(pixels, 0.78, 1600);
      if (token !== state.exportBuildToken) return;
      ({ blob, width, height } = compact);
    }
    const buf = await blob.arrayBuffer();
    if (token !== state.exportBuildToken) return;
    inputPages.push({ isBlank: false, jpegBytes: new Uint8Array(buf), width, height });
  }

  const res = buildPdfFromJpegPages(inputPages, {
    pageMode,
    padToEven,
    title: state.naming.buildBaseTitle(),
  });
  if (token !== state.exportBuildToken) return;
  const mb = (res.pdfBytes.byteLength / (1024 * 1024)).toFixed(2);
  const kb = Math.round(res.pdfBytes.byteLength / 1024);
  const sizeLabel = res.pdfBytes.byteLength >= 1024 * 1024 ? mb + ' MB' : kb + ' KB';
  const padInfo = res.paddedBlankCount > 0 ? '（含補 1 空白頁）' : '';
  els.pdfReadyBox.innerHTML = '<span class="ready-dot"></span><span>PDF 已就緒 · 共 ' +
    res.finalPageCount + ' 頁' + padInfo + ' · ' + sizeLabel + '</span>';
  state.readyPdfBytes = res.pdfBytes;
  syncExportButtons();
}

function triggerDownloadPdf(filename, bytes) {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function bindExportEvents() {
  els.btnBackReview.addEventListener('click', () => switchView('review'));
  els.btnOpenGuide.addEventListener('click', () => els.modalGuide.classList.remove('hidden'));
  els.btnCloseGuide.addEventListener('click', () => els.modalGuide.classList.add('hidden'));

  els.btnClearTags.addEventListener('click', () => {
    state.naming.selectedTags = [];
    state.naming._save();
    renderExportView();
  });

  const addCustomTag = () => {
    const added = state.naming.addCustomTag(els.inputNewTag.value);
    if (added) {
      els.inputNewTag.value = '';
      renderExportView();
    }
  };
  els.btnAddTag.addEventListener('click', addCustomTag);
  els.inputNewTag.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addCustomTag();
  });

  els.inputCustomTitle.addEventListener('input', () => {
    state.naming.setCustomTitle(els.inputCustomTitle.value);
    updateFilenamePreviewUI();
    schedulePdfBuild(200);
  });

  els.chkIncludeDate.addEventListener('change', () => {
    state.naming.setIncludeDate(els.chkIncludeDate.checked);
    updateFilenamePreviewUI();
    schedulePdfBuild(200);
  });

  els.chkPadEven.addEventListener('change', () => {
    state.settings.padToEven = els.chkPadEven.checked;
    saveSettings(state.settings);
    renderExportView();
  });

  els.btnModeA4.addEventListener('click', () => {
    state.settings.pageMode = 'a4-fit';
    saveSettings(state.settings);
    renderExportView();
  });

  els.btnModeNative.addEventListener('click', () => {
    state.settings.pageMode = 'native';
    saveSettings(state.settings);
    renderExportView();
  });

  function setQuality(mode) {
    if (state.settings.qualityMode === mode) return;
    state.settings.qualityMode = mode;
    saveSettings(state.settings);
    renderExportView();
  }
  els.btnQualHigh.addEventListener('click', () => setQuality('high'));
  els.btnQualStd.addEventListener('click', () => setQuality('standard'));

  els.btnAcceptPages.addEventListener('click', () => {
    if (state.queuePending || state.isCapturingShot) return;
    state.queueErrors = 0;
    schedulePdfBuild();
  });

  els.btnShareIos.addEventListener('click', () => exportPdf(true));
  els.btnDownloadPdf.addEventListener('click', () => exportPdf(false));
}

async function exportPdf(share) {
  const bytes = state.readyPdfBytes;
  const token = state.exportBuildToken;
  if (!bytes || state.sharing || state.activeView !== 'export') return;
  if (state.lastDownloadToken === token && performance.now() - state.lastDownloadTime < 650) return;

  const filename = state.naming.buildFilename();
  if (share && navigator.share && navigator.canShare) {
    state.sharing = true;
    syncExportButtons();
    try {
      const pdfFile = new File([bytes], filename, { type: 'application/pdf' });
      if (navigator.canShare({ files: [pdfFile] })) {
        // Keep the native iOS share sheet inside the original user gesture.
        await navigator.share({ files: [pdfFile], title: filename });
        showToast('已傳送至系統存檔選單');
        return;
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
    } finally {
      state.sharing = false;
      syncExportButtons();
    }
  }
  // A failed share must never download a replaced or stale document.
  if (state.exportBuildToken !== token) return;
  state.lastDownloadToken = token;
  state.lastDownloadTime = performance.now();
  triggerDownloadPdf(filename, bytes);
  showToast(share ? '系統分享未能使用，已改為直接下載 PDF' : '已下載 ' + filename);
}

// =========================================================================
// App Boot
// =========================================================================

async function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    try {
      await navigator.serviceWorker.register('./sw.js', { scope: './' });
    } catch (err) {
      console.warn('SW registration skipped:', err);
    }
  }
}

async function boot() {
  syncScanControlUI();
  bindLiveCornerDrag();
  bindScanEvents();
  bindReviewEvents();
  bindEditorEvents();
  bindExportEvents();

  try {
    state.pages = await getAllPages();
  } catch (err) {
    console.warn('IndexedDB load warning:', err);
    state.pages = [];
  }
  updateQueueHud();
  renderLiveOverlay(
    state.stabilizer.currentQuad,
    state.settings.isFrameLocked ? 'locked' : 'fallback'
  );

  await initCamera();
  registerServiceWorker();
}

boot();
