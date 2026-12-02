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

/** The PDF draws a copy of the report laid out at this width (px), whatever
 * the screen width. It maps to the 190mm A4 content width, so 14px text
 * prints at about 10pt. */
export const REPORT_PAPER_WIDTH = 760;

/** Height (px) of the content kept with a heading or a table header row, so
 * neither is left alone at the foot of a page. */
const KEEP_WITH_NEXT = 48;

/** A block marked data-pdf-keep-previous (a closing note) is not left alone
 * at the top of a page: it claims this much (px) of the block above it, which
 * then moves along. Shorter than one line, so only that block moves. */
const KEEP_WITH_PREVIOUS = 12;

/** Mounts an offscreen copy with the paper width. A report exported on a
 * narrow phone then has the same layout as on a desktop: tables are not
 * clipped and the text is not oversized. */
function mountPaper(element: HTMLElement): HTMLElement {
  const paper = element.cloneNode(true) as HTMLElement;
  paper.setAttribute('data-pdf-paper', '');
  paper.setAttribute('aria-hidden', 'true');
  paper.setAttribute('inert', '');
  for (const [property, value] of [
    ['position', 'fixed'],
    ['left', '-10000px'],
    ['top', '0'],
    ['width', `${REPORT_PAPER_WIDTH}px`],
    ['max-width', 'none'],
    ['box-sizing', 'border-box'],
    ['margin', '0'],
    // The PDF page has its own margins; drop the on-screen card frame.
    ['padding', '0'],
    ['border', '0'],
    ['border-radius', '0'],
    ['pointer-events', 'none'],
  ])
    paper.style.setProperty(property, value, 'important');
  element.ownerDocument.body.appendChild(paper);
  return paper;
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
 * The output deliberately uses images so no external Korean font is needed.
 * The report is laid out again at a fixed paper width, so the PDF looks the
 * same whether it is made on a phone or a desktop. */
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
  const root = element.ownerDocument.documentElement;
  const paper = mountPaper(element);
  let canvas: HTMLCanvasElement;
  let height: number;
  let blockBounds: Array<{ top: number; bottom: number; joined: boolean }>;
  try {
    try {
      await Promise.all(
        Array.from(paper.querySelectorAll('img'), async (img) => {
          await img.decode();
          if (!img.naturalWidth) throw new Error('empty image');
        }),
      );
    } catch {
      throw new Error(
        '보고서 사진을 불러오지 못했습니다. 사진을 확인한 뒤 다시 내보내 주세요.',
      );
    }

    const box = paper.getBoundingClientRect();
    const { width, top } = box;
    height = box.height;
    if (!width || !height)
      throw new Error('보고서가 비어 있어 PDF를 만들 수 없습니다.');
    // Measured together with the report box before rendering.
    // Page breaks move above any block that would be cut: paragraphs,
    // headings, photos and table rows, plus explicitly marked blocks.
    // A heading or a table header row also keeps the content right below it,
    // and a closing note keeps the block right above it.
    blockBounds = Array.from(
      paper.querySelectorAll('[data-pdf-keep], figure, p, h1, h2, h3, li, tr'),
      (block) => {
        const bounds = block.getBoundingClientRect();
        const keepWithNext =
          /^H[1-3]$/.test(block.tagName) ||
          block.parentElement?.tagName === 'THEAD'
            ? KEEP_WITH_NEXT
            : 0;
        const keepWithPrevious = block.hasAttribute('data-pdf-keep-previous')
          ? KEEP_WITH_PREVIOUS
          : 0;
        return {
          top: bounds.top - top - keepWithPrevious,
          bottom: Math.min(height, bounds.bottom - top + keepWithNext),
          // A row below another row of its table shares a border with it.
          joined:
            block.tagName === 'TR' &&
            (block.closest('table') as HTMLTableElement | null)?.rows[0] !==
              block,
        };
      },
    );
    // Twice the paper width keeps small print sharp; bound the canvas
    // dimensions/memory for long reports on mobile devices.
    const scale = Math.min(
      2,
      16384 / width,
      16384 / height,
      Math.sqrt(16_000_000 / (width * height)),
    );
    // html2canvas measures text baselines with a probe image in <body>. The
    // [data-pdf-export] rule in globals.css keeps that probe inline; without
    // it all text is drawn a few pixels too low.
    root.setAttribute('data-pdf-export', '');
    try {
      canvas = await html2canvas(paper, {
        scale,
        backgroundColor: '#fff',
        logging: false,
        useCORS: false,
        onclone: prepareReportClone,
        // The on-screen report is not drawn; skip copying it and its photos.
        ignoreElements: (node) => node === element,
      });
    } catch {
      throw new Error(
        'PDF를 만들지 못했습니다. 미리보기의 사진과 내용을 확인한 뒤 다시 시도해 주세요.',
      );
    }
  } finally {
    root.removeAttribute('data-pdf-export');
    paper.remove();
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
    const ratio = canvas.height / height;
    // One CSS pixel on the canvas. A block counts as cut only when the break
    // is more than this far inside it: adjacent blocks share an edge, and
    // treating that edge as a cut would push a whole run of paragraphs to the
    // next page.
    const hairline = Math.ceil(ratio);
    // Lowest block first: when a break moves above a block, the blocks above
    // it are checked against the new break, so a heading follows its content
    // to the next page.
    const keepBlocks = blockBounds
      .map((block) => ({
        // Rounded up: a break at this block leaves the whole bottom border of
        // the block above it on the page before.
        top: Math.max(0, Math.ceil(block.top * ratio)),
        bottom: Math.round(block.bottom * ratio),
        joined: block.joined,
      }))
      .filter((block) => block.bottom - block.top <= sliceHeight)
      .sort((a, b) => b.top - a.top);
    const rowJoins = new Set(
      keepBlocks.filter((block) => block.joined).map((block) => block.top),
    );
    const pages: Array<{ offset: number; pageHeight: number }> = [];
    for (let offset = 0; offset < canvas.height; ) {
      // When a table is split between two rows, the continued page repeats
      // the border they share. Without it the table would continue with no
      // top border.
      const start = rowJoins.has(offset) ? Math.max(0, offset - hairline) : offset;
      let end = Math.min(canvas.height, start + sliceHeight);
      for (const block of keepBlocks) {
        if (
          block.top > offset &&
          block.top < end &&
          block.bottom > end + hairline
        )
          end = block.top;
      }
      pages.push({ offset: start, pageHeight: end - start });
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
