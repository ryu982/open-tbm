import type { Photo } from './storage';

export function processImage(
  file: File,
  source: '카메라' | '갤러리' | '파일' = '파일',
): Promise<Photo> {
  return new Promise((resolve, reject) => {
    if (!/^image\/(jpeg|png|webp|gif|avif|heic|heif)$/.test(file.type))
      return reject(new Error('지원되는 사진 파일만 등록할 수 있습니다.'));
    if (file.size > 20 * 1024 * 1024)
      return reject(new Error('사진은 한 장에 20MB 이하로 등록해 주세요.'));
    const sourceUrl = URL.createObjectURL(file);
    const fail = (message: string) => {
      URL.revokeObjectURL(sourceUrl);
      reject(new Error(message));
    };
    {
      const image = new Image();
      image.onerror = () =>
        fail(
          '이미지를 처리할 수 없습니다. 다른 형식으로 저장한 뒤 등록해 주세요.',
        );
      image.onload = async () => {
        try {
          // Normalize dimensions before drawing so tiny/huge images remain usable on mobile.
          const maxDimension = 1920;
          const sourceW = Math.max(1, image.naturalWidth || image.width);
          const sourceH = Math.max(1, image.naturalHeight || image.height);
          if (sourceW * sourceH > 24_000_000) {
            fail('사진 해상도는 2,400만 화소 이하로 등록해 주세요.');
            return;
          }
          const scale = Math.min(1, maxDimension / Math.max(sourceW, sourceH));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(sourceW * scale));
          canvas.height = Math.max(1, Math.round(sourceH * scale));
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            fail('사진 처리에 실패했습니다.');
            return;
          }
          ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
          const registered = new Date();
          // A camera input represents a capture event. For gallery/file imports the
          // file timestamp is the best available fallback (EXIF parsing is not
          // available in this offline-only MVP), and the source is recorded so the
          // report remains honest about the timestamp's provenance.
          const hasFileTimestamp =
            source !== '카메라' &&
            Number.isFinite(file.lastModified) &&
            file.lastModified > 0;
          const captured =
            source === '카메라'
              ? registered
              : new Date(
                  hasFileTimestamp ? file.lastModified : registered.getTime(),
                );
          const weekdays = ['일', '월', '화', '수', '목', '금', '토'];
          const fmt = (d: Date) =>
            `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}(${weekdays[d.getDay()]}) ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
          const smallestSide = Math.min(canvas.width, canvas.height);
          // Keep the watermark rectangle inside even for a malformed 1×1 image.
          const pad = Math.max(
            1,
            Math.min(
              8,
              Math.round(smallestSide * 0.025) || 1,
              Math.floor(smallestSide / 2) || 1,
            ),
          );
          const fontSize = Math.max(
            8,
            Math.min(24, Math.round(canvas.width * 0.035)),
          );
          const lineGap = Math.round(fontSize * 1.25);
          const boxHeight = Math.max(
            1,
            Math.min(canvas.height, lineGap * 2 + pad * 1.5),
          );
          const availableWidth = Math.max(1, canvas.width - pad * 2);
          const boxWidth = Math.max(
            1,
            Math.min(
              availableWidth,
              Math.max(
                Math.min(190, availableWidth),
                Math.round(availableWidth * 0.72),
              ),
            ),
          );
          const boxX = Math.max(0, Math.min(pad, canvas.width - boxWidth));
          const boxTop = Math.max(0, canvas.height - boxHeight - pad);
          ctx.fillStyle = 'rgba(8,26,35,.78)';
          ctx.fillRect(boxX, boxTop, boxWidth, boxHeight);
          ctx.fillStyle = '#fff';
          ctx.font = `600 ${fontSize}px sans-serif`;
          ctx.textBaseline = 'middle';
          const textX = Math.max(
            0,
            Math.min(
              canvas.width - 1,
              boxX + Math.min(pad, Math.max(0, boxWidth - 1)),
            ),
          );
          ctx.fillText(
            `촬영 ${fmt(captured)}`,
            textX,
            boxTop + Math.min(boxHeight - 1, lineGap * 0.65),
          );
          ctx.fillText(
            `등록 ${fmt(registered)}`,
            textX,
            boxTop + Math.min(boxHeight - 1, lineGap * 1.65),
          );
          const encode = (type: string, quality: number) =>
            new Promise<Blob>((done, failed) =>
              canvas.toBlob(
                (blob) =>
                  blob ? done(blob) : failed(new Error('사진 변환 실패')),
                type,
                quality,
              ),
            );
          let blob = await encode('image/webp', 0.84);
          if (blob.type !== 'image/webp')
            blob = await encode('image/jpeg', 0.84);
          if (blob.size > 500 * 1024) blob = await encode(blob.type, 0.75);
          URL.revokeObjectURL(sourceUrl);
          const dataUrl = URL.createObjectURL(blob);
          canvas.width = 1;
          canvas.height = 1;
          resolve({
            id: crypto.randomUUID(),
            dataUrl,
            caption: file.name,
            include: true,
            source,
            capturedAt: captured.toISOString(),
            registeredAt: registered.toISOString(),
            captureTimeSource:
              source === '카메라'
                ? '카메라 촬영 시각'
                : hasFileTimestamp
                  ? '파일 수정시각(대체)'
                  : '등록시각(대체)',
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            watermarkVersion: '1.0',
          });
        } catch {
          fail(
            '사진을 최적화하지 못했습니다. 더 작은 사진으로 다시 시도해 주세요.',
          );
        }
      };
      image.src = sourceUrl;
    }
  });
}
