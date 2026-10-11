import { ApiError } from './errors.js';

/** Public TBMOBJ01 framing only. The API never receives a payload decryption key. */
export function assertCiphertextEnvelope(
  bytes: Uint8Array,
  vaultId: string,
  objectId: string,
): void {
  const invalid = () =>
    new ApiError(
      400,
      'INVALID_CIPHERTEXT',
      '이 보관함의 암호화된 TBM 객체만 저장할 수 있습니다.',
    );
  if (
    bytes.length < 148 ||
    !Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from('TBMOBJ01')) ||
    bytes[8] !== 1 ||
    bytes[9] !== 1 ||
    ![0, 1].includes(bytes[10]!) ||
    bytes[11] !== 0
  )
    throw invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const plain = view.getUint32(12),
    stored = view.getUint32(16);
  const lengths = [20, 22, 24, 26].map((offset) => view.getUint16(offset));
  const [vaultLength, idLength] = lengths as [number, number, number, number];
  const headerLength = 28 + lengths.reduce((sum, length) => sum + length, 0);
  if (
    lengths.some((length) => length < 1 || length > 1024) ||
    plain > 20 * 1024 * 1024 ||
    stored > 20 * 1024 * 1024 ||
    (bytes[10] === 0 ? plain !== stored : stored >= plain) ||
    bytes.length !== headerLength + 120 + stored
  )
    throw invalid();
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    if (
      decoder.decode(bytes.subarray(28, 28 + vaultLength)) !== vaultId ||
      decoder.decode(
        bytes.subarray(28 + vaultLength, 28 + vaultLength + idLength),
      ) !== objectId
    )
      throw invalid();
  } catch {
    throw invalid();
  }
}
