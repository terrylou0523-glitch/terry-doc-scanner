/**
 * Pure-JS Binary %PDF-1.4 Writer (`src/pdf-writer.js`)
 * Directly embeds JPEG streams (/Filter /DCTDecode) without UTF-8 corruption.
 * Supports A4-fit layout, native aspect-ratio pages, and duplex even-page blank padding.
 */

const encoder = new TextEncoder();

/**
 * Extracts exact pixel { width, height } from JPEG SOF0/SOF1/SOF2 markers.
 */
export function parseJpegDimensions(bytes) {
  if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }
  let pos = 2;
  while (pos + 4 < bytes.length) {
    if (bytes[pos] !== 0xff) {
      pos++;
      continue;
    }
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) break;
    const marker = bytes[pos++];
    // Standalone markers without length
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      continue;
    }
    if (pos + 1 >= bytes.length) break;
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > bytes.length) break;

    // SOF0 (0xC0), SOF1 (0xC1), SOF2 (0xC2)
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (pos + 7 <= bytes.length) {
        const height = (bytes[pos + 3] << 8) | bytes[pos + 4];
        const width = (bytes[pos + 5] << 8) | bytes[pos + 6];
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
      break;
    }
    pos += segLen;
  }
  return null;
}

function pdfStr(str) {
  const safe = String(str || 'Scan')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7e]/g, '_');
  return `(${safe})`;
}

/**
 * Builds a complete valid binary PDF-1.4 document from JPEG pages / blank pages.
 * @param {Array<{ isBlank?: boolean, jpegBytes?: Uint8Array, width?: number, height?: number }>} inputPages
 * @param {{ pageMode?: 'a4-fit'|'native', padToEven?: boolean, title?: string }} options
 * @returns {{ pdfBytes: Uint8Array, blob: Blob, finalPageCount: number, paddedBlankCount: number }}
 */
export function buildPdfFromJpegPages(inputPages, options = {}) {
  const pageMode = options.pageMode === 'native' ? 'native' : 'a4-fit';
  const padToEven = Boolean(options.padToEven);
  const title = options.title || 'Terry Sir Scan';

  const pages = inputPages.slice();
  let paddedBlankCount = 0;
  if (padToEven && pages.length > 0 && pages.length % 2 === 1) {
    pages.push({ isBlank: true, width: 595.28, height: 841.89 });
    paddedBlankCount = 1;
  }

  // Object numbering:
  // 1 = Catalog, 2 = Pages, 3 = Info, then per-page objects starting at 4
  const chunks = [];
  let offset = 0;
  const offsets = []; // 1-based object byte offsets

  const pushBytes = (u8) => {
    chunks.push(u8);
    offset += u8.length;
  };
  const pushText = (txt) => {
    pushBytes(encoder.encode(txt));
  };

  pushBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  // Pre-allocate object IDs for all pages
  const pageEntries = [];
  let nextId = 4;
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    if (p.isBlank) {
      pageEntries.push({
        isBlank: true,
        pageId: nextId++,
        contentId: nextId++,
      });
    } else {
      const dims = parseJpegDimensions(p.jpegBytes) || {
        width: p.width || 1240,
        height: p.height || 1754,
      };
      pageEntries.push({
        isBlank: false,
        jpegBytes: p.jpegBytes,
        imgW: dims.width,
        imgH: dims.height,
        pageId: nextId++,
        contentId: nextId++,
        imgId: nextId++,
      });
    }
  }

  // Object 1: Catalog
  offsets[1] = offset;
  pushText('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  // Object 2: Pages
  offsets[2] = offset;
  const kidsRef = pageEntries.map((e) => `${e.pageId} 0 R`).join(' ');
  pushText(`2 0 obj\n<< /Type /Pages /Count ${pageEntries.length} /Kids [ ${kidsRef} ] >>\nendobj\n`);

  // Object 3: Info
  offsets[3] = offset;
  pushText(
    `3 0 obj\n<< /Title ${pdfStr(title)} /Producer (Terry Sir Scanner PWA) /Creator (Terry Sir Scanner PWA) >>\nendobj\n`
  );

  // Write each page's objects
  for (let i = 0; i < pageEntries.length; i++) {
    const entry = pageEntries[i];
    if (entry.isBlank) {
      const pw = 595.28;
      const ph = 841.89;
      offsets[entry.pageId] = offset;
      pushText(
        `${entry.pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw.toFixed(2)} ${ph.toFixed(
          2
        )}] /Resources << >> /Contents ${entry.contentId} 0 R >>\nendobj\n`
      );
      const stream = 'q 1 1 1 rg 0 0 595.28 841.89 re f Q\n';
      offsets[entry.contentId] = offset;
      pushText(
        `${entry.contentId} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}endstream\nendobj\n`
      );
      continue;
    }

    const { imgW, imgH, jpegBytes, pageId, contentId, imgId } = entry;
    let pageW;
    let pageH;
    let drawW;
    let drawH;
    let drawX;
    let drawY;

    if (pageMode === 'a4-fit') {
      // Orientation matches image: portrait A4 or landscape A4 with clean 14pt margin
      const landscape = imgW > imgH * 1.05;
      pageW = landscape ? 841.89 : 595.28;
      pageH = landscape ? 595.28 : 841.89;
      const margin = 14;
      const availW = pageW - margin * 2;
      const availH = pageH - margin * 2;
      const scale = Math.min(availW / imgW, availH / imgH);
      drawW = imgW * scale;
      drawH = imgH * scale;
      drawX = (pageW - drawW) * 0.5;
      drawY = (pageH - drawH) * 0.5;
    } else {
      // Scale longest side cleanly to ~841.89pt so PDF readers open at natural viewing size
      const scale = 841.89 / Math.max(imgW, imgH);
      pageW = imgW * scale;
      pageH = imgH * scale;
      drawW = pageW;
      drawH = pageH;
      drawX = 0;
      drawY = 0;
    }

    offsets[pageId] = offset;
    pushText(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(
        2
      )}] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    );

    const contentStream = `q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${drawX.toFixed(2)} ${drawY.toFixed(
      2
    )} cm\n/Im0 Do\nQ\n`;
    offsets[contentId] = offset;
    pushText(
      `${contentId} 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}endstream\nendobj\n`
    );

    offsets[imgId] = offset;
    pushText(
      `${imgId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`
    );
    pushBytes(jpegBytes);
    pushText('\nendstream\nendobj\n');
  }

  // XRef table
  const xrefStart = offset;
  const totalObjs = nextId;
  pushText(`xref\n0 ${totalObjs}\n0000000000 65535 f \n`);
  for (let id = 1; id < totalObjs; id++) {
    const offStr = String(offsets[id] || 0).padStart(10, '0');
    pushText(`${offStr} 00000 n \n`);
  }

  pushText(
    `trailer\n<< /Size ${totalObjs} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  );

  // Merge Uint8Array chunks
  const pdfBytes = new Uint8Array(offset);
  let pos = 0;
  for (const c of chunks) {
    pdfBytes.set(c, pos);
    pos += c.length;
  }

  const blob = new Blob([pdfBytes], { type: 'application/pdf' });
  return {
    pdfBytes,
    blob,
    finalPageCount: pageEntries.length,
    paddedBlankCount,
  };
}
