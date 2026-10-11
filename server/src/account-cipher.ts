import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { hmacBase64url, normalizeEmail } from './crypto.js';

export interface AccountEncryptionConfig {
  accountEncryptionKeys?: Readonly<Record<string, Buffer>>;
  accountActiveKeyId?: string;
  accountLookupKey?: Buffer;
}

/** Context-separated encryption for account metadata and managed vault access. */
export class AccountCipher {
  constructor(private readonly config: AccountEncryptionConfig) {
    if (
      !config.accountActiveKeyId ||
      !config.accountEncryptionKeys?.[config.accountActiveKeyId] ||
      config.accountLookupKey?.length !== 32 ||
      Object.entries(config.accountEncryptionKeys).some(
        ([id, key]) =>
          !/^[A-Za-z0-9_-]{1,32}$/.test(id) ||
          key.length !== 32 ||
          key.equals(config.accountLookupKey!),
      )
    ) {
      throw new Error('Account encryption configuration is required.');
    }
  }

  lookup(email: string): string {
    const normalized = normalizeEmail(email);
    if (!normalized) throw new Error('Invalid account email.');
    return hmacBase64url(
      this.config.accountLookupKey!,
      `tbm-account-email-v1:${normalized}`,
    );
  }

  private key(keyId: string, context: string): Buffer {
    const master = this.config.accountEncryptionKeys?.[keyId];
    if (!master) throw new Error('Account encryption key is unavailable.');
    return Buffer.from(
      hkdfSync(
        'sha256',
        master,
        Buffer.from(context),
        Buffer.from('tbm-account-field-v1'),
        32,
      ),
    );
  }

  seal(value: string, context: string): string {
    const keyId = this.config.accountActiveKeyId!;
    const nonce = randomBytes(12);
    const cipher = createCipheriv(
      'aes-256-gcm',
      this.key(keyId, context),
      nonce,
    );
    cipher.setAAD(Buffer.from(`acct1:${keyId}:${context}`));
    const ciphertext = Buffer.concat([
      cipher.update(value, 'utf8'),
      cipher.final(),
    ]);
    return [
      'acct1',
      keyId,
      nonce.toString('base64url'),
      ciphertext.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
    ].join('.');
  }

  open(value: string, context: string): string {
    const parts = value.split('.');
    if (
      parts.length !== 5 ||
      parts[0] !== 'acct1' ||
      parts.slice(1).some((part) => !/^[A-Za-z0-9_-]*$/.test(part))
    ) {
      throw new Error(
        'Account data is not encrypted or has an unsupported format.',
      );
    }
    const [, keyId, nonceText, ciphertextText, tagText] = parts as [
      string,
      string,
      string,
      string,
      string,
    ];
    const nonce = Buffer.from(nonceText, 'base64url');
    const tag = Buffer.from(tagText, 'base64url');
    if (nonce.length !== 12 || tag.length !== 16)
      throw new Error('Invalid account ciphertext.');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.key(keyId, context),
      nonce,
    );
    decipher.setAAD(Buffer.from(`acct1:${keyId}:${context}`));
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertextText, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  }
}

export function loadAccountEncryption(
  env: NodeJS.ProcessEnv,
  missing: string[],
): AccountEncryptionConfig {
  try {
    const decode = (value: unknown): Buffer => {
      if (typeof value !== 'string') throw new Error();
      const bytes = Buffer.from(value, 'base64url');
      if (bytes.length !== 32 || bytes.toString('base64url') !== value)
        throw new Error();
      return bytes;
    };
    const raw: unknown = JSON.parse(env.ACCOUNT_ENCRYPTION_KEYS ?? 'null');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error();
    const config: AccountEncryptionConfig = {
      accountEncryptionKeys: Object.fromEntries(
        Object.entries(raw).map(([id, value]) => [id, decode(value)]),
      ),
      accountActiveKeyId: env.ACCOUNT_ACTIVE_KEY_ID ?? '',
      accountLookupKey: decode(env.ACCOUNT_LOOKUP_KEY),
    };
    new AccountCipher(config);
    return config;
  } catch {
    missing.push(
      'ACCOUNT_ENCRYPTION_KEYS / ACCOUNT_ACTIVE_KEY_ID / ACCOUNT_LOOKUP_KEY (canonical 32-byte base64url keys required)',
    );
    return {};
  }
}
