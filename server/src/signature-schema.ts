import { z } from 'zod';
import { deflateSync } from 'node:zlib';

const text = z.string().max(20000);
export const snapshotSchema = z
  .object({
    version: z.literal(1),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    time: z.string().max(20),
    site: z.string().max(500),
    place: z.string().max(500),
    work: text,
    leader: z.string().max(500),
    description: text,
    sections: z
      .array(
        z
          .object({ title: z.string().max(500), lines: z.array(text).max(300) })
          .strict(),
      )
      .max(100),
    photos: z
      .array(
        z
          .object({
            dataUrl: z
              .string()
              .max(3_000_000)
              .regex(/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/),
            caption: z.string().max(2000),
          })
          .strict(),
      )
      .max(30),
  })
  .strict();
export type BriefingSnapshot = z.infer<typeof snapshotSchema>;
// Email is optional: workers without one sign face to face on the workplace device.
const employeeEmail = z.union([z.literal(''), z.email().max(254)]).default('');
export const employeeSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    email: employeeEmail,
    active: z.boolean().default(true),
    version: z.number().int().positive().optional(),
  })
  .strict();
export const employeeImportSchema = z
  .object({
    employees: z
      .array(
        z
          .object({ name: z.string().max(500), email: z.string().max(500).default('') })
          .strict(),
      )
      .min(1)
      .max(500),
  })
  .strict();
export const batchSchema = z
  .object({
    recordId: z.uuid(),
    revisionId: z.uuid(),
    employeeIds: z.array(z.uuid()).min(1).max(500),
    snapshot: snapshotSchema,
    actionId: z.uuid(),
  })
  .strict();
export const strokesSchema = z
  .array(
    z
      .array(z.tuple([z.number().min(0).max(600), z.number().min(0).max(200)]))
      .min(2)
      .max(300),
  )
  .min(1)
  .max(40);
export const SIGNATURE_STATEMENT =
  '위 내용을 확인하였으며 해당 TBM에 참여했습니다.';
export const STATEMENT_VERSION = 'tbm-participation-v1';

// Generate a bounded PNG from validated numerical strokes. No user-supplied
// image decoder, HTML or SVG is accepted by the signature endpoint.
export function signaturePng(strokes: z.infer<typeof strokesSchema>): string {
  let distance = 0;
  for (const stroke of strokes)
    for (let i = 1; i < stroke.length; i++)
      distance += Math.hypot(
        stroke[i]![0] - stroke[i - 1]![0],
        stroke[i]![1] - stroke[i - 1]![1],
      );
  if (distance < 30 || distance > 60000) throw new Error('INVALID_SIGNATURE');
  const w = 600,
    h = 200;
  const raw = Buffer.alloc((w + 1) * h, 255);
  for (let y = 0; y < h; y++) raw[y * (w + 1)] = 0;
  const dot = (x: number, y: number) => {
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const px = Math.round(x) + dx,
          py = Math.round(y) + dy;
        if (px >= 0 && px < w && py >= 0 && py < h)
          raw[py * (w + 1) + px + 1] = 25;
      }
  };
  for (const stroke of strokes)
    for (let i = 1; i < stroke.length; i++) {
      const a = stroke[i - 1]!,
        b = stroke[i]!;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const steps = Math.max(1, Math.ceil(length));
      for (let j = 0; j <= steps; j++)
        dot(
          a[0] + ((b[0] - a[0]) * j) / steps,
          a[1] + ((b[1] - a[1]) * j) / steps,
        );
    }
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) {
      c ^= byte;
      for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const name = Buffer.from(type);
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length);
    name.copy(out, 4);
    data.copy(out, 8);
    out.writeUInt32BE(crc(Buffer.concat([name, data])), out.length - 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  return (
    'data:image/png;base64,' +
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ]).toString('base64')
  );
}
