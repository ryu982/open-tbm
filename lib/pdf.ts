import html2canvas from 'html2canvas';
import { jsPDF } from 'jspdf';
import type { TBMLog } from './storage';

/**
 * Render the visible report to an A4 PDF.
 *
 * The report is rasterised deliberately: html2canvas preserves Korean glyphs
 * without shipping a large embedded font, which is safer for an offline mobile
 * app. The resulting PDF is visually faithful but its text is not selectable.
 */
export async function exportReport(element: HTMLElement, log: TBMLog): Promise<string> {
  if (!element) throw new Error('보고서 미리보기를 찾을 수 없습니다.');

  const canvas = await html2canvas(element, {
    scale: Math.min(2, Math.max(1, window.devicePixelRatio || 1)),
    backgroundColor: '#fff',
    logging: false,
    useCORS: false,
  });
  if (!canvas.width || !canvas.height) throw new Error('보고서가 비어 있어 PDF를 만들 수 없습니다.');

  const pdf = new jsPDF('p', 'mm', 'a4');
  const margin = 10;
  const contentWidth = 190;
  const contentHeight = 277;
  const sliceHeight = (canvas.width * contentHeight) / contentWidth;
  let offset = 0;
  let page = 0;

  while (offset < canvas.height) {
    const height = Math.min(canvas.height - offset, sliceHeight);
    const slice = document.createElement('canvas');
    slice.width = canvas.width;
    slice.height = Math.max(1, Math.ceil(height));
    const context = slice.getContext('2d');
    if (!context) throw new Error('PDF 페이지를 준비하지 못했습니다.');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, slice.width, slice.height);
    context.drawImage(canvas, 0, offset, canvas.width, height, 0, 0, canvas.width, height);

    pdf.addImage(slice.toDataURL('image/jpeg', 0.92), 'JPEG', margin, margin, contentWidth, (height * contentWidth) / canvas.width);
    page += 1;
    // Keep the footer ASCII-only because jsPDF's built-in font has no Korean
    // glyphs. All Korean content remains in the rasterised report above.
    pdf.setFontSize(8);
    pdf.setTextColor(100, 116, 139);
    pdf.text(`TBM / ${page}`, 200, 291, { align: 'right' });
    offset += height;
    if (offset < canvas.height) pdf.addPage();
  }

  const safeSite = (log.site || '현장').trim().replace(/[^가-힣a-zA-Z0-9_-]/g, '_').slice(0, 40) || '현장';
  const date = (log.date || '날짜').replaceAll('-', '');
  const name = `TBM_${date}_${safeSite}_rev${Math.max(1, log.revision || 1)}.pdf`;
  const blob = pdf.output('blob');
  const file = new File([blob], name, { type: 'application/pdf' });

  if (navigator.share && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'TBM 안전기록' });
      return name;
    } catch {
      // A user cancellation should still fall through to the download option.
    }
  }

  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  return name;
}
