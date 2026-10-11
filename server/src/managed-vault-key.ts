import {
  createDecipheriv,
  createHash,
  hkdfSync,
  timingSafeEqual,
} from 'node:crypto';
import { ApiError } from './errors.js';

/** Validate the existing browser key-bundle wire format before accepting custody. */
export function managedVaultRoot(
  bundle: Record<string, unknown>,
  recoveryCode: string,
): Buffer {
  const payload = Buffer.alloc(36);
  let root: Buffer | undefined;
  try {
    const code = recoveryCode.trim().toUpperCase().replace(/[\s-]/g, '');
    if (!/^TBM1[0-9A-HJKMNP-TV-Z]{58}$/.test(code)) throw new Error();
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    let accumulator = 0,
      bits = 0,
      offset = 0;
    for (const char of code.slice(4)) {
      accumulator = (accumulator << 5) | alphabet.indexOf(char);
      bits += 5;
      if (bits >= 8) {
        bits -= 8;
        payload[offset++] = (accumulator >>> bits) & 255;
        accumulator &= (1 << bits) - 1;
      }
    }
    const checksum = createHash('sha256')
      .update('TBM recovery key v1\0')
      .update(payload.subarray(0, 32))
      .digest()
      .subarray(0, 4);
    if (
      accumulator ||
      offset !== 36 ||
      !timingSafeEqual(payload.subarray(32), checksum)
    )
      throw new Error();
    const bytes = (key: string) =>
      Buffer.from((bundle[key] as { $bytes: string }).$bytes, 'base64');
    const vault = Buffer.from(bundle.vaultId as string);
    const size = Buffer.alloc(2);
    size.writeUInt16BE(vault.length);
    const salt = bytes('salt');
    root = Buffer.from(
      hkdfSync(
        'sha256',
        payload.subarray(0, 32),
        salt,
        'TBM HKDF v1/vault-key-bundle',
        32,
      ),
    );
    const decipher = createDecipheriv('aes-256-gcm', root, bytes('nonce'));
    decipher.setAAD(
      Buffer.concat([
        Buffer.from('TBMKYB01'),
        Buffer.from([1, 1]),
        size,
        vault,
        salt,
      ]),
    );
    const ciphertext = bytes('ciphertext');
    decipher.setAuthTag(ciphertext.subarray(32));
    const result = Buffer.concat([
      decipher.update(ciphertext.subarray(0, 32)),
      decipher.final(),
    ]);
    if (result.length !== 32) throw new Error();
    return result;
  } catch {
    throw new ApiError(
      400,
      'INVALID_MANAGED_KEY',
      'The vault key and encrypted bundle do not match.',
    );
  } finally {
    payload.fill(0);
    root?.fill(0);
  }
}
