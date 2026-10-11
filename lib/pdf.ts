import type { TBMLog } from './storage';

const REPORT_COLOR_PROPERTIES = [
  'color',
  'background-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'text-decoration-color',
  '-webkit-text-stroke-color',
] as const;

/** Normalize only the export clone: html2canvas 1.x cannot parse Tailwind 4's
 * oklch/color-mix values. Canvas resolves browser-supported colors to sRGB,
 * retaining alpha without changing the live editor or its theme. */
export function prepareReportClone(
  clonedDocument: Document,
  report: HTMLElement,
): void {
  const view = clonedDocument.defaultView;
  if (!view) throw new Error('PDF 미리보기를 준비하지 못했습니다.');
  const pixel = clonedDocument.createElement('canvas');
  pixel.width = pixel.height = 1;
  const context = pixel.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('PDF 색상을 준비하지 못했습니다.');
  const colors = new Map<string, string>();
  const asRGB = (color: string) => {
    const cached = colors.get(color);
    if (cached) return cached;
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
    const rgb = `rgba(${red}, ${green}, ${blue}, ${alpha / 255})`;
    colors.set(color, rgb);
    return rgb;
  };

  // html2canvas also parses the document/body background, even for a subtree.
  const nodes = [
    clonedDocument.documentElement,
    clonedDocument.body,
    report,
    ...report.querySelectorAll<HTMLElement>('*'),
  ];
  for (const node of nodes) {
    const computed = view.getComputedStyle(node);
    for (const property of REPORT_COLOR_PROPERTIES) {
      const color = computed.getPropertyValue(property);
      if (color) node.style.setProperty(property, asRGB(color), 'important');
    }
    // The report uses flat fills. Avoid inherited effects containing modern
    // color functions and transitions while rendering the cloned report.
    node.style.setProperty('box-shadow', 'none', 'important');
    node.style.setProperty('text-shadow', 'none', 'important');
    node.style.setProperty('background-image', 'none', 'important');
    node.style.setProperty('transition', 'none', 'important');
  }
}

export function canShareReport(file: File): boolean {
  try {
    return Boolean(
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function' &&
      navigator.canShare?.({ files: [file] }),
    );
  } catch {
    return false;
  }
}

/** Invoke directly from a click on the already generated file. Rendering a
 * PDF first can consume the transient user activation required by Web Share. */
export async function shareReport(file: File): Promise<boolean> {
  if (!canShareReport(file))
    throw new Error('이 기기에서는 파일 공유를 지원하지 않습니다.');
  try {
    await navigator.share({ files: [file], title: 'TBM 안전기록' });
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') return false;
    throw error;
  }
}

/** Render Korean text and included photos to an A4 PDF on the user's device.
 * The output deliberately uses images so no external Korean font is needed. */
export async function createReportFile(
  element: HTMLElement,
  log: Pick<TBMLog,'site'|'date'|'revision'>,
): Promise<File> {
  if (!element?.isConnected)
    throw new Error('보고서 미리보기를 찾을 수 없습니다.');
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([
    import('html2canvas'),
    import('jspdf'),
  ]).catch(() => {
    const error = new Error('PDF 도구를 불러오지 못했습니다. 연결을 확인하고 새로고침한 뒤 PDF를 다시 내보내 주세요.');
    error.name = 'PDFToolsLoadError';
    throw error;
  });
  await element.ownerDocument.fonts?.ready;
  try {
    await Promise.all(
      Array.from(element.querySelectorAll('img'), async (img) => {
        await img.decode();
        if (!img.naturalWidth) throw new Error('empty image');
      }),
    );
  } catch {
    throw new Error(
      '보고서 사진을 불러오지 못했습니다. 사진을 확인한 뒤 다시 내보내 주세요.',
    );
  }

  const { width, height, top } = element.getBoundingClientRect();
  if (!width || !height)
    throw new Error('보고서가 비어 있어 PDF를 만들 수 없습니다.');
  // Measured together with the report box before rendering: scrolling during
  // the render would shift viewport coordinates measured afterwards.
  // Page breaks move above any block that would be cut: paragraphs,
  // headings, photos and table rows, plus explicitly marked blocks.
  const blockBounds = Array.from(
    element.querySelectorAll('[data-pdf-keep], figure, p, h1, h2, h3, li, tr'),
    (block) => {
      const bounds = block.getBoundingClientRect();
      return { top: bounds.top - top, bottom: bounds.bottom - top };
    },
  );
  // Bound the canvas dimensions/memory for long reports on mobile devices.
  const scale = Math.min(
    2,
    Math.max(1, window.devicePixelRatio || 1),
    16384 / width,
    16384 / height,
    Math.sqrt(16_000_000 / (width * height)),
  );
  let canvas: HTMLCanvasElement;
  try {
    canvas = await html2canvas(element, {
      scale,
      backgroundColor: '#fff',
      logging: false,
      useCORS: false,
      onclone: prepareReportClone,
    });
  } catch {
    throw new Error(
      'PDF를 만들지 못했습니다. 미리보기의 사진과 내용을 확인한 뒤 다시 시도해 주세요.',
    );
  }
  if (!canvas.width || !canvas.height)
    throw new Error('보고서가 비어 있어 PDF를 만들 수 없습니다.');

  const slice = document.createElement('canvas');
  try {
    const pdf = new jsPDF('p', 'mm', 'a4');
    const margin = 10;
    const contentWidth = 190;
    const contentHeight = 277;
    const sliceHeight = Math.max(
      1,
      Math.floor((canvas.width * contentHeight) / contentWidth),
    );
    const keepBlocks = blockBounds.map(block => ({top:Math.max(0,Math.floor(block.top*canvas.height/height)),bottom:Math.ceil(block.bottom*canvas.height/height)})).filter(block=>block.bottom-block.top<=sliceHeight).sort((a,b)=>a.top-b.top);
    const pages: Array<{ offset: number; pageHeight: number }> = [];
    for (let offset = 0; offset < canvas.height; ) {
      let end = Math.min(canvas.height, offset+sliceHeight);
      for(const block of keepBlocks) {
        if(block.top>offset && block.top<end && block.bottom>end) end=block.top;
      }
      pages.push({ offset, pageHeight: end - offset });
      offset = end;
    }
    for (const [index, { offset, pageHeight }] of pages.entries()) {
      slice.width = canvas.width;
      slice.height = pageHeight;
      const context = slice.getContext('2d');
      if (!context) throw new Error('PDF 페이지를 준비하지 못했습니다.');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, slice.width, slice.height);
      context.drawImage(
        canvas,
        0,
        offset,
        canvas.width,
        pageHeight,
        0,
        0,
        canvas.width,
        pageHeight,
      );
      pdf.addImage(
        slice.toDataURL('image/jpeg', 0.92),
        'JPEG',
        margin,
        margin,
        contentWidth,
        (pageHeight * contentWidth) / canvas.width,
      );
      pdf.setFontSize(8);
      pdf.setTextColor(100, 116, 139);
      // Built-in PDF fonts have no Korean glyphs; keep the footer ASCII.
      pdf.text(
        `TBM ${log.date || ''}   ${index + 1} / ${pages.length}`,
        200,
        291,
        { align: 'right' },
      );
      if (index < pages.length - 1) pdf.addPage();
    }
    const safeSite =
      (log.site || '현장')
        .trim()
        .replace(/[^가-힣a-zA-Z0-9_-]/g, '_')
        .slice(0, 40) || '현장';
    const date = (log.date || '날짜').replaceAll('-', '');
    const name = `TBM_${date}_${safeSite}_rev${Math.max(1, log.revision || 1)}.pdf`;
    return new File([pdf.output('blob')], name, { type: 'application/pdf' });
  } finally {
    canvas.width = canvas.height = 0;
    slice.width = slice.height = 0;
  }
}

export async function exportReport(
  element: HTMLElement,
  log: Pick<TBMLog,'site'|'date'|'revision'>,
): Promise<File> {
  const file = await createReportFile(element, log);
  const url = URL.createObjectURL(file);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = file.name;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    // Leave time for mobile browsers and the native desktop Save dialog to
    // consume the Blob. Immediate revocation can abort the download.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  return file;
}
