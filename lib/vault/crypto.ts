import type { IDataType } from 'hash-wasm';

export const VAULT_CRYPTO_LIMITS = Object.freeze({
  maxPlaintextBytes: 20 * 1024 * 1024,
  maxPassphraseBytes: 1024,
  maxVaultIdBytes: 256,
  maxObjectIdBytes: 512,
  maxRevisionBytes: 256,
  maxKindBytes: 128,
});

export const DEVICE_KDF_PARAMETERS = Object.freeze({
  name: 'Argon2id' as const,
  version: 0x13 as const,
  memoryKiB: 64 * 1024,
  iterations: 3,
  parallelism: 4,
  hashLength: 32,
});

export type VaultCryptoErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_RECOVERY_CODE'
  | 'UNSUPPORTED_VERSION'
  | 'AUTHENTICATION_FAILED'
  | 'LIMIT_EXCEEDED'
  | 'UNSUPPORTED_ENVIRONMENT';

export class VaultCryptoError extends Error {
  readonly code: VaultCryptoErrorCode;

  constructor(code: VaultCryptoErrorCode, message: string) {
    super(message);
    this.name = 'VaultCryptoError';
    this.code = code;
  }
}

export const VAULT_SUITE = 'AES-256-GCM+HKDF-SHA-256' as const;
export const DEVICE_SUITE = 'ARGON2ID+AES-256-GCM+HKDF-SHA-256' as const;

export interface ObjectContext {
  readonly id: string;
  readonly revision: string;
  readonly kind: string;
}

export interface UnlockedVault {
  readonly vaultId: string;
  readonly keyGeneration: 1;
  /**
   * Opaque, non-extractable Web Crypto key. UnlockedVault values are
   * process-local handles; persist VaultKeyBundle or DeviceEnvelope instead.
   */
  readonly rootKey: CryptoKey;
}

export interface VaultKeyBundle {
  readonly format: 'tbm-vault-key-bundle';
  readonly version: 1;
  readonly suite: typeof VAULT_SUITE;
  readonly vaultId: string;
  readonly keyGeneration: 1;
  readonly salt: Uint8Array;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export interface DeviceKdfParameters {
  readonly name: 'Argon2id';
  readonly version: 19;
  readonly memoryKiB: number;
  readonly iterations: number;
  readonly parallelism: number;
  readonly hashLength: number;
  readonly salt: Uint8Array;
}

export interface DeviceEnvelope {
  readonly format: 'tbm-device-envelope';
  readonly version: 1;
  readonly suite: typeof DEVICE_SUITE;
  readonly vaultId: string;
  readonly keyGeneration: 1;
  readonly kdf: DeviceKdfParameters;
  readonly wrapSalt: Uint8Array;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export type ObjectCompression = 'none' | 'gzip';

export interface SealedObject {
  readonly format: 'tbm-object';
  readonly version: 1;
  readonly suite: typeof VAULT_SUITE;
  readonly vaultId: string;
  readonly keyGeneration: 1;
  readonly context: ObjectContext;
  readonly compression: ObjectCompression;
  readonly plaintextLength: number;
  readonly storedLength: number;
  readonly dek: {
    readonly salt: Uint8Array;
    readonly nonce: Uint8Array;
    readonly ciphertext: Uint8Array;
  };
  readonly payload: {
    readonly nonce: Uint8Array;
    readonly ciphertext: Uint8Array;
  };
}

const FORMAT_VERSION = 1 as const;
const KEY_GENERATION = 1 as const;
const AES_KEY_BYTES = 32;
const AES_NONCE_BYTES = 12;
const AES_TAG_BYTES = 16;
const HKDF_SALT_BYTES = 32;
const ARGON2_SALT_BYTES = 16;
const WRAPPED_KEY_BYTES = AES_KEY_BYTES + AES_TAG_BYTES;

const SUITE_ID = 1;
const COMPRESSION_NONE = 0;
const COMPRESSION_GZIP = 1;
const OBJECT_PREFIX_BYTES = 28;
const OBJECT_CRYPTO_FIELDS_BYTES =
  HKDF_SALT_BYTES + AES_NONCE_BYTES + AES_NONCE_BYTES + WRAPPED_KEY_BYTES;
const MAX_METADATA_BYTES =
  VAULT_CRYPTO_LIMITS.maxVaultIdBytes +
  VAULT_CRYPTO_LIMITS.maxObjectIdBytes +
  VAULT_CRYPTO_LIMITS.maxRevisionBytes +
  VAULT_CRYPTO_LIMITS.maxKindBytes;
const MAX_ENCODED_OBJECT_BYTES =
  OBJECT_PREFIX_BYTES +
  MAX_METADATA_BYTES +
  OBJECT_CRYPTO_FIELDS_BYTES +
  VAULT_CRYPTO_LIMITS.maxPlaintextBytes +
  AES_TAG_BYTES;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const OBJECT_MAGIC = ascii('TBMOBJ01');
const BUNDLE_MAGIC = ascii('TBMKYB01');
const DEVICE_MAGIC = ascii('TBMDEV01');
const MEMORY_MAGIC = ascii('TBMMEM01');
const AAD_MAGIC = ascii('TBMAAD01');
const RECOVERY_CHECKSUM_CONTEXT = ascii('TBM recovery key v1\0');
const BUNDLE_HKDF_INFO = ascii('TBM HKDF v1/vault-key-bundle');
const DEVICE_HKDF_INFO = ascii('TBM HKDF v1/device-uvk-wrap');
const OBJECT_HKDF_INFO = ascii('TBM HKDF v1/object-dek-wrap');

const AAD_PURPOSE_OBJECT_DEK = 1;
const AAD_PURPOSE_OBJECT_PAYLOAD = 2;

const RECOVERY_PREFIX = 'TBM1';
const RECOVERY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RECOVERY_PAYLOAD_BYTES = AES_KEY_BYTES + 4;
const RECOVERY_BODY_CHARS = Math.ceil((RECOVERY_PAYLOAD_BYTES * 8) / 5);

/*
 * Web Crypto deliberately makes rootKey non-extractable. wrapDeviceKey still
 * needs transient UVK bytes, so the module retains an in-memory ciphertext
 * under a second, non-extractable, process-only AES key. Keeping this WeakMap
 * private prevents accidental serialization; dropping every UnlockedVault /
 * rootKey reference lets the entry be collected. JavaScript cannot promise
 * deterministic physical memory erasure.
 */
const vaultKeyMaterial = new WeakMap<
  CryptoKey,
  {
    readonly vaultId: string;
    readonly key: CryptoKey;
    readonly nonce: Uint8Array;
    readonly ciphertext: Uint8Array;
  }
>();

type UnknownRecord = Record<string, unknown>;

function ascii(value: string): Uint8Array {
  const bytes = utf8Encoder.encode(value);
  for (const byte of bytes) {
    if (byte > 0x7f) {
      throw new Error('Internal ASCII constant contains a non-ASCII byte');
    }
  }
  return bytes;
}

function cryptoApi(): Crypto {
  const api = globalThis.crypto;
  if (!api?.subtle || typeof api.getRandomValues !== 'function') {
    throw new VaultCryptoError(
      'UNSUPPORTED_ENVIRONMENT',
      'Web Crypto is unavailable in this environment.',
    );
  }
  return api;
}

function asRecord(value: unknown, name: string): UnknownRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new VaultCryptoError('INVALID_INPUT', `${name} must be an object.`);
  }
  return value as UnknownRecord;
}

function copyBytes(
  value: unknown,
  name: string,
  expectedLength?: number,
  maximumLength?: number,
): Uint8Array<ArrayBuffer> {
  if (!(value instanceof Uint8Array)) {
    throw new VaultCryptoError(
      'INVALID_INPUT',
      `${name} must be a Uint8Array.`,
    );
  }
  if (expectedLength !== undefined && value.byteLength !== expectedLength) {
    throw new VaultCryptoError(
      'INVALID_INPUT',
      `${name} must be ${expectedLength} bytes.`,
    );
  }
  if (maximumLength !== undefined && value.byteLength > maximumLength) {
    throw new VaultCryptoError(
      'LIMIT_EXCEEDED',
      `${name} exceeds ${maximumLength} bytes.`,
    );
  }
  const output = new Uint8Array(value.byteLength);
  output.set(value);
  return output;
}

function cryptoBuffer(value: Uint8Array): Uint8Array<ArrayBuffer> {
  if (value.buffer instanceof ArrayBuffer) {
    return value as Uint8Array<ArrayBuffer>;
  }
  const output = new Uint8Array(value.byteLength);
  output.set(value);
  return output;
}

function checkedString(
  value: unknown,
  name: string,
  maxBytes: number,
): { value: string; bytes: Uint8Array } {
  if (typeof value !== 'string' || value.length === 0) {
    throw new VaultCryptoError(
      'INVALID_INPUT',
      `${name} must be a non-empty string.`,
    );
  }
  // Every UTF-16 code unit produces at least one UTF-8 byte. This inexpensive
  // check rejects oversized hostile input before TextEncoder allocates it.
  if (value.length > maxBytes) {
    throw new VaultCryptoError(
      'LIMIT_EXCEEDED',
      `${name} exceeds ${maxBytes} UTF-8 bytes.`,
    );
  }
  const bytes = utf8Encoder.encode(value);
  if (bytes.byteLength > maxBytes) {
    throw new VaultCryptoError(
      'LIMIT_EXCEEDED',
      `${name} exceeds ${maxBytes} UTF-8 bytes.`,
    );
  }
  // TextEncoder replaces unmatched UTF-16 surrogates. Refuse aliases that
  // would authenticate as a different string after a serialize/parse cycle.
  if (utf8Decoder.decode(bytes) !== value) {
    throw new VaultCryptoError(
      'INVALID_INPUT',
      `${name} is not a well-formed Unicode string.`,
    );
  }
  return { value, bytes };
}

function checkedInteger(
  value: unknown,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new VaultCryptoError(
      'INVALID_INPUT',
      `${name} must be an integer from ${minimum} through ${maximum}.`,
    );
  }
  return value;
}

function assertVersioned(
  record: UnknownRecord,
  format: string,
  suite: string,
): void {
  if (record.format !== format) {
    throw new VaultCryptoError('INVALID_INPUT', `Unexpected ${format} format.`);
  }
  if (record.version !== FORMAT_VERSION || record.suite !== suite) {
    throw new VaultCryptoError(
      'UNSUPPORTED_VERSION',
      `Unsupported ${format} version or cipher suite.`,
    );
  }
  if (record.keyGeneration !== KEY_GENERATION) {
    throw new VaultCryptoError(
      'UNSUPPORTED_VERSION',
      'Unsupported vault key generation.',
    );
  }
}

function randomBytes(length: number): Uint8Array {
  const output = new Uint8Array(length);
  cryptoApi().getRandomValues(output);
  return output;
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

function uint16(value: number): Uint8Array {
  const output = new Uint8Array(2);
  new DataView(output.buffer).setUint16(0, value, false);
  return output;
}

function uint32(value: number): Uint8Array {
  const output = new Uint8Array(4);
  new DataView(output.buffer).setUint32(0, value, false);
  return output;
}

function purposeAad(purpose: number, header: Uint8Array): Uint8Array {
  return concatBytes(
    AAD_MAGIC,
    new Uint8Array([purpose, 0, 0, 0]),
    uint32(header.byteLength),
    header,
  );
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

function authenticationError(): VaultCryptoError {
  return new VaultCryptoError(
    'AUTHENTICATION_FAILED',
    'Encrypted data authentication failed.',
  );
}

async function importHkdfKey(material: Uint8Array): Promise<CryptoKey> {
  return cryptoApi().subtle.importKey(
    'raw',
    cryptoBuffer(material),
    'HKDF',
    false,
    ['deriveKey'],
  );
}

async function importAesKey(
  material: Uint8Array,
  usages: readonly KeyUsage[],
): Promise<CryptoKey> {
  return cryptoApi().subtle.importKey(
    'raw',
    cryptoBuffer(material),
    { name: 'AES-GCM', length: 256 },
    false,
    [...usages],
  );
}

async function deriveWrappingKey(
  rootKey: CryptoKey,
  salt: Uint8Array,
  info: Uint8Array,
  usages: readonly KeyUsage[],
): Promise<CryptoKey> {
  return cryptoApi().subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: cryptoBuffer(salt),
      info: cryptoBuffer(info),
    },
    rootKey,
    { name: 'AES-GCM', length: 256 },
    false,
    [...usages],
  );
}

async function encryptAesGcm(
  key: CryptoKey,
  nonce: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  return new Uint8Array(
    await cryptoApi().subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: cryptoBuffer(nonce),
        additionalData: cryptoBuffer(aad),
        tagLength: AES_TAG_BYTES * 8,
      },
      key,
      cryptoBuffer(plaintext),
    ),
  );
}

async function decryptAesGcm(
  key: CryptoKey,
  nonce: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  try {
    return new Uint8Array(
      await cryptoApi().subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: cryptoBuffer(nonce),
          additionalData: cryptoBuffer(aad),
          tagLength: AES_TAG_BYTES * 8,
        },
        key,
        cryptoBuffer(ciphertext),
      ),
    );
  } catch {
    throw authenticationError();
  }
}

async function makeUnlockedVault(
  vaultId: string,
  uvk: Uint8Array,
): Promise<UnlockedVault> {
  if (uvk.byteLength !== AES_KEY_BYTES) {
    throw authenticationError();
  }
  const rootKey = await importHkdfKey(uvk);
  const memoryKey = (await cryptoApi().subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )) as CryptoKey;
  const nonce = randomBytes(AES_NONCE_BYTES);
  const ciphertext = await encryptAesGcm(
    memoryKey,
    nonce,
    memoryHeader(vaultId),
    uvk,
  );
  vaultKeyMaterial.set(rootKey, {
    vaultId,
    key: memoryKey,
    nonce,
    ciphertext,
  });
  return Object.freeze({
    vaultId,
    keyGeneration: KEY_GENERATION,
    rootKey,
  });
}

function memoryHeader(vaultId: string): Uint8Array {
  const vault = checkedString(
    vaultId,
    'vaultId',
    VAULT_CRYPTO_LIMITS.maxVaultIdBytes,
  );
  return concatBytes(MEMORY_MAGIC, uint16(vault.bytes.byteLength), vault.bytes);
}

function checkedUnlockedVault(value: unknown): UnlockedVault {
  const record = asRecord(value, 'keys');
  const vault = checkedString(
    record.vaultId,
    'keys.vaultId',
    VAULT_CRYPTO_LIMITS.maxVaultIdBytes,
  );
  if (record.keyGeneration !== KEY_GENERATION) {
    throw new VaultCryptoError(
      'UNSUPPORTED_VERSION',
      'Unsupported vault key generation.',
    );
  }
  const rootKey = record.rootKey;
  if (
    typeof rootKey !== 'object' ||
    rootKey === null ||
    !vaultKeyMaterial.has(rootKey as CryptoKey)
  ) {
    throw new VaultCryptoError(
      'INVALID_INPUT',
      'keys is not an active UnlockedVault handle from this module instance.',
    );
  }
  const key = rootKey as CryptoKey;
  const retained = vaultKeyMaterial.get(key);
  if (!retained || retained.vaultId !== vault.value) {
    throw new VaultCryptoError(
      'INVALID_INPUT',
      'Vault ID does not match the active root key handle.',
    );
  }
  if (
    key.type !== 'secret' ||
    key.extractable ||
    key.algorithm.name !== 'HKDF' ||
    !key.usages.includes('deriveKey')
  ) {
    throw new VaultCryptoError('INVALID_INPUT', 'Invalid vault root key.');
  }
  return {
    vaultId: vault.value,
    keyGeneration: KEY_GENERATION,
    rootKey: key,
  };
}

function bundleHeader(vaultId: string, salt: Uint8Array): Uint8Array {
  const vault = checkedString(
    vaultId,
    'vaultId',
    VAULT_CRYPTO_LIMITS.maxVaultIdBytes,
  );
  return concatBytes(
    BUNDLE_MAGIC,
    new Uint8Array([SUITE_ID, KEY_GENERATION]),
    uint16(vault.bytes.byteLength),
    vault.bytes,
    salt,
  );
}

function validateBundle(value: unknown): VaultKeyBundle {
  const record = asRecord(value, 'bundle');
  assertVersioned(record, 'tbm-vault-key-bundle', VAULT_SUITE);
  const vaultId = checkedString(
    record.vaultId,
    'bundle.vaultId',
    VAULT_CRYPTO_LIMITS.maxVaultIdBytes,
  ).value;
  return {
    format: 'tbm-vault-key-bundle',
    version: FORMAT_VERSION,
    suite: VAULT_SUITE,
    vaultId,
    keyGeneration: KEY_GENERATION,
    salt: copyBytes(record.salt, 'bundle.salt', HKDF_SALT_BYTES),
    nonce: copyBytes(record.nonce, 'bundle.nonce', AES_NONCE_BYTES),
    ciphertext: copyBytes(
      record.ciphertext,
      'bundle.ciphertext',
      WRAPPED_KEY_BYTES,
    ),
  };
}

function deviceHeader(envelope: DeviceEnvelope): Uint8Array {
  const vault = checkedString(
    envelope.vaultId,
    'deviceEnvelope.vaultId',
    VAULT_CRYPTO_LIMITS.maxVaultIdBytes,
  );
  return concatBytes(
    DEVICE_MAGIC,
    new Uint8Array([
      SUITE_ID,
      KEY_GENERATION,
      DEVICE_KDF_PARAMETERS.version,
      0,
    ]),
    uint32(DEVICE_KDF_PARAMETERS.memoryKiB),
    uint32(DEVICE_KDF_PARAMETERS.iterations),
    uint16(DEVICE_KDF_PARAMETERS.parallelism),
    uint16(DEVICE_KDF_PARAMETERS.hashLength),
    uint16(vault.bytes.byteLength),
    vault.bytes,
    envelope.kdf.salt,
    envelope.wrapSalt,
  );
}

function validateDeviceEnvelope(value: unknown): DeviceEnvelope {
  const record = asRecord(value, 'deviceEnvelope');
  assertVersioned(record, 'tbm-device-envelope', DEVICE_SUITE);
  const vaultId = checkedString(
    record.vaultId,
    'deviceEnvelope.vaultId',
    VAULT_CRYPTO_LIMITS.maxVaultIdBytes,
  ).value;
  const kdf = asRecord(record.kdf, 'deviceEnvelope.kdf');
  if (
    kdf.name !== DEVICE_KDF_PARAMETERS.name ||
    kdf.version !== DEVICE_KDF_PARAMETERS.version ||
    kdf.memoryKiB !== DEVICE_KDF_PARAMETERS.memoryKiB ||
    kdf.iterations !== DEVICE_KDF_PARAMETERS.iterations ||
    kdf.parallelism !== DEVICE_KDF_PARAMETERS.parallelism ||
    kdf.hashLength !== DEVICE_KDF_PARAMETERS.hashLength
  ) {
    // Reject before invoking the WASM KDF. An imported envelope cannot select
    // a larger (or silently weaker) resource profile under format version 1.
    throw new VaultCryptoError(
      'UNSUPPORTED_VERSION',
      'Unsupported device KDF parameters.',
    );
  }
  return {
    format: 'tbm-device-envelope',
    version: FORMAT_VERSION,
    suite: DEVICE_SUITE,
    vaultId,
    keyGeneration: KEY_GENERATION,
    kdf: {
      name: DEVICE_KDF_PARAMETERS.name,
      version: DEVICE_KDF_PARAMETERS.version,
      memoryKiB: DEVICE_KDF_PARAMETERS.memoryKiB,
      iterations: DEVICE_KDF_PARAMETERS.iterations,
      parallelism: DEVICE_KDF_PARAMETERS.parallelism,
      hashLength: DEVICE_KDF_PARAMETERS.hashLength,
      salt: copyBytes(kdf.salt, 'deviceEnvelope.kdf.salt', ARGON2_SALT_BYTES),
    },
    wrapSalt: copyBytes(
      record.wrapSalt,
      'deviceEnvelope.wrapSalt',
      HKDF_SALT_BYTES,
    ),
    nonce: copyBytes(record.nonce, 'deviceEnvelope.nonce', AES_NONCE_BYTES),
    ciphertext: copyBytes(
      record.ciphertext,
      'deviceEnvelope.ciphertext',
      WRAPPED_KEY_BYTES,
    ),
  };
}

function checkedPassphrase(passphrase: unknown): Uint8Array {
  if (typeof passphrase !== 'string') {
    throw new VaultCryptoError('INVALID_INPUT', 'passphrase must be a string.');
  }
  if (passphrase.length > VAULT_CRYPTO_LIMITS.maxPassphraseBytes) {
    throw new VaultCryptoError(
      'LIMIT_EXCEEDED',
      `passphrase exceeds ${VAULT_CRYPTO_LIMITS.maxPassphraseBytes} UTF-8 bytes.`,
    );
  }
  const bytes = utf8Encoder.encode(passphrase);
  if (bytes.byteLength === 0) {
    throw new VaultCryptoError(
      'INVALID_INPUT',
      'passphrase must not be empty.',
    );
  }
  if (bytes.byteLength > VAULT_CRYPTO_LIMITS.maxPassphraseBytes) {
    throw new VaultCryptoError(
      'LIMIT_EXCEEDED',
      `passphrase exceeds ${VAULT_CRYPTO_LIMITS.maxPassphraseBytes} UTF-8 bytes.`,
    );
  }
  return bytes;
}

async function deriveDeviceRoot(
  passphraseBytes: Uint8Array,
  salt: Uint8Array,
): Promise<Uint8Array> {
  try {
    const { argon2id } = await import('hash-wasm');
    const result = await argon2id({
      password: passphraseBytes as IDataType,
      salt,
      parallelism: DEVICE_KDF_PARAMETERS.parallelism,
      iterations: DEVICE_KDF_PARAMETERS.iterations,
      memorySize: DEVICE_KDF_PARAMETERS.memoryKiB,
      hashLength: DEVICE_KDF_PARAMETERS.hashLength,
      outputType: 'binary',
    });
    if (
      !(result instanceof Uint8Array) ||
      result.byteLength !== AES_KEY_BYTES
    ) {
      throw new Error('Unexpected Argon2id result');
    }
    return result;
  } catch (error) {
    if (error instanceof VaultCryptoError) throw error;
    throw new VaultCryptoError(
      'UNSUPPORTED_ENVIRONMENT',
      'Argon2id could not run in this environment.',
    );
  }
}

async function recoveryChecksum(rk: Uint8Array): Promise<Uint8Array> {
  const digest = new Uint8Array(
    await cryptoApi().subtle.digest(
      'SHA-256',
      cryptoBuffer(concatBytes(RECOVERY_CHECKSUM_CONTEXT, rk)),
    ),
  );
  return digest.slice(0, 4);
}

function base32Encode(bytes: Uint8Array): string {
  let accumulator = 0;
  let bits = 0;
  let output = '';
  for (const byte of bytes) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += RECOVERY_ALPHABET[(accumulator >>> bits) & 31];
      accumulator &= bits === 0 ? 0 : (1 << bits) - 1;
    }
  }
  if (bits > 0) {
    output += RECOVERY_ALPHABET[(accumulator << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(value: string): Uint8Array {
  let accumulator = 0;
  let bits = 0;
  const output: number[] = [];
  for (const character of value) {
    const decoded = RECOVERY_ALPHABET.indexOf(character);
    if (decoded < 0) {
      throw new VaultCryptoError(
        'INVALID_RECOVERY_CODE',
        'Recovery code contains an invalid character.',
      );
    }
    accumulator = (accumulator << 5) | decoded;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      output.push((accumulator >>> bits) & 0xff);
      accumulator &= bits === 0 ? 0 : (1 << bits) - 1;
    }
  }
  if (bits > 0 && accumulator !== 0) {
    throw new VaultCryptoError(
      'INVALID_RECOVERY_CODE',
      'Recovery code has non-canonical trailing bits.',
    );
  }
  return new Uint8Array(output);
}

async function encodeRecoveryCode(rk: Uint8Array): Promise<string> {
  const payload = concatBytes(rk, await recoveryChecksum(rk));
  const body = base32Encode(payload);
  const groups = body.match(/.{1,5}/g);
  if (!groups) throw new Error('Internal recovery-code encoding failure');
  return `${RECOVERY_PREFIX}-${groups.join('-')}`;
}

async function decodeRecoveryCode(recoveryCode: unknown): Promise<Uint8Array> {
  if (typeof recoveryCode !== 'string') {
    throw new VaultCryptoError(
      'INVALID_RECOVERY_CODE',
      'Recovery code must be a string.',
    );
  }
  if (recoveryCode.length > 256) {
    throw new VaultCryptoError(
      'INVALID_RECOVERY_CODE',
      'Recovery code length is invalid.',
    );
  }
  const compact = recoveryCode.trim().toUpperCase().replace(/[\s-]/g, '');
  if (!compact.startsWith('TBM')) {
    throw new VaultCryptoError(
      'INVALID_RECOVERY_CODE',
      'Recovery code prefix is invalid.',
    );
  }
  if (!compact.startsWith(RECOVERY_PREFIX)) {
    throw new VaultCryptoError(
      'UNSUPPORTED_VERSION',
      'Recovery code version is unsupported.',
    );
  }
  const body = compact.slice(RECOVERY_PREFIX.length);
  if (body.length !== RECOVERY_BODY_CHARS) {
    throw new VaultCryptoError(
      'INVALID_RECOVERY_CODE',
      'Recovery code length is invalid.',
    );
  }
  const payload = base32Decode(body);
  if (
    payload.byteLength !== RECOVERY_PAYLOAD_BYTES ||
    base32Encode(payload) !== body
  ) {
    throw new VaultCryptoError(
      'INVALID_RECOVERY_CODE',
      'Recovery code encoding is invalid.',
    );
  }
  const rk = payload.slice(0, AES_KEY_BYTES);
  const checksum = payload.slice(AES_KEY_BYTES);
  const expected = await recoveryChecksum(rk);
  if (!bytesEqual(checksum, expected)) {
    rk.fill(0);
    throw new VaultCryptoError(
      'INVALID_RECOVERY_CODE',
      'Recovery code checksum does not match.',
    );
  }
  return rk;
}

function checkedContext(value: unknown, name: string): ObjectContext {
  const record = asRecord(value, name);
  return {
    id: checkedString(
      record.id,
      `${name}.id`,
      VAULT_CRYPTO_LIMITS.maxObjectIdBytes,
    ).value,
    revision: checkedString(
      record.revision,
      `${name}.revision`,
      VAULT_CRYPTO_LIMITS.maxRevisionBytes,
    ).value,
    kind: checkedString(
      record.kind,
      `${name}.kind`,
      VAULT_CRYPTO_LIMITS.maxKindBytes,
    ).value,
  };
}

interface ObjectHeaderFields {
  readonly vaultId: string;
  readonly context: ObjectContext;
  readonly compression: ObjectCompression;
  readonly plaintextLength: number;
  readonly storedLength: number;
}

function objectHeader(fields: ObjectHeaderFields): Uint8Array {
  const vault = checkedString(
    fields.vaultId,
    'sealed.vaultId',
    VAULT_CRYPTO_LIMITS.maxVaultIdBytes,
  );
  const id = checkedString(
    fields.context.id,
    'sealed.context.id',
    VAULT_CRYPTO_LIMITS.maxObjectIdBytes,
  );
  const revision = checkedString(
    fields.context.revision,
    'sealed.context.revision',
    VAULT_CRYPTO_LIMITS.maxRevisionBytes,
  );
  const kind = checkedString(
    fields.context.kind,
    'sealed.context.kind',
    VAULT_CRYPTO_LIMITS.maxKindBytes,
  );
  const compressionId =
    fields.compression === 'none' ? COMPRESSION_NONE : COMPRESSION_GZIP;
  const prefix = new Uint8Array(OBJECT_PREFIX_BYTES);
  prefix.set(OBJECT_MAGIC, 0);
  prefix[8] = SUITE_ID;
  prefix[9] = KEY_GENERATION;
  prefix[10] = compressionId;
  prefix[11] = 0;
  const view = new DataView(prefix.buffer);
  view.setUint32(12, fields.plaintextLength, false);
  view.setUint32(16, fields.storedLength, false);
  view.setUint16(20, vault.bytes.byteLength, false);
  view.setUint16(22, id.bytes.byteLength, false);
  view.setUint16(24, revision.bytes.byteLength, false);
  view.setUint16(26, kind.bytes.byteLength, false);
  return concatBytes(prefix, vault.bytes, id.bytes, revision.bytes, kind.bytes);
}

function validateSealedObject(value: unknown): SealedObject {
  const record = asRecord(value, 'sealed');
  assertVersioned(record, 'tbm-object', VAULT_SUITE);
  const vaultId = checkedString(
    record.vaultId,
    'sealed.vaultId',
    VAULT_CRYPTO_LIMITS.maxVaultIdBytes,
  ).value;
  const context = checkedContext(record.context, 'sealed.context');
  if (record.compression !== 'none' && record.compression !== 'gzip') {
    throw new VaultCryptoError(
      'UNSUPPORTED_VERSION',
      'Unsupported object compression method.',
    );
  }
  const compression = record.compression;
  const plaintextLength = checkedInteger(
    record.plaintextLength,
    'sealed.plaintextLength',
    0,
    VAULT_CRYPTO_LIMITS.maxPlaintextBytes,
  );
  const storedLength = checkedInteger(
    record.storedLength,
    'sealed.storedLength',
    0,
    VAULT_CRYPTO_LIMITS.maxPlaintextBytes,
  );
  if (
    (compression === 'none' && storedLength !== plaintextLength) ||
    (compression === 'gzip' && storedLength >= plaintextLength)
  ) {
    throw new VaultCryptoError(
      'INVALID_INPUT',
      'Object lengths do not match the compression method.',
    );
  }
  const dek = asRecord(record.dek, 'sealed.dek');
  const payload = asRecord(record.payload, 'sealed.payload');
  return {
    format: 'tbm-object',
    version: FORMAT_VERSION,
    suite: VAULT_SUITE,
    vaultId,
    keyGeneration: KEY_GENERATION,
    context,
    compression,
    plaintextLength,
    storedLength,
    dek: {
      salt: copyBytes(dek.salt, 'sealed.dek.salt', HKDF_SALT_BYTES),
      nonce: copyBytes(dek.nonce, 'sealed.dek.nonce', AES_NONCE_BYTES),
      ciphertext: copyBytes(
        dek.ciphertext,
        'sealed.dek.ciphertext',
        WRAPPED_KEY_BYTES,
      ),
    },
    payload: {
      nonce: copyBytes(payload.nonce, 'sealed.payload.nonce', AES_NONCE_BYTES),
      ciphertext: copyBytes(
        payload.ciphertext,
        'sealed.payload.ciphertext',
        storedLength + AES_TAG_BYTES,
      ),
    },
  };
}

function inputStream(bytes: Uint8Array): ReadableStream<BufferSource> {
  return new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(cryptoBuffer(bytes));
      controller.close();
    },
  });
}

async function compressIfBeneficial(
  plaintext: Uint8Array,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (plaintext.byteLength === 0 || typeof CompressionStream === 'undefined') {
    return null;
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = inputStream(plaintext)
      .pipeThrough(new CompressionStream('gzip'))
      .getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length >= plaintext.byteLength) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const output = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output;
  } catch {
    if (reader) await reader.cancel().catch(() => undefined);
    // Compression is an optimization. Encryption without compression remains
    // the compatible path on engines with missing or broken stream support.
    return null;
  }
}

async function decompressStrict(
  compressed: Uint8Array,
  expectedLength: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof DecompressionStream === 'undefined') {
    throw new VaultCryptoError(
      'UNSUPPORTED_ENVIRONMENT',
      'This object requires gzip decompression support.',
    );
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = inputStream(compressed)
      .pipeThrough(new DecompressionStream('gzip'))
      .getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (
        length > expectedLength ||
        length > VAULT_CRYPTO_LIMITS.maxPlaintextBytes
      ) {
        await reader.cancel();
        throw new VaultCryptoError(
          'LIMIT_EXCEEDED',
          'Decompressed object exceeds its authenticated size limit.',
        );
      }
      chunks.push(value);
    }
    if (length !== expectedLength) {
      throw new VaultCryptoError(
        'INVALID_INPUT',
        'Decompressed object length does not match its authenticated header.',
      );
    }
    const output = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output;
  } catch (error) {
    if (error instanceof VaultCryptoError) throw error;
    if (reader) await reader.cancel().catch(() => undefined);
    throw new VaultCryptoError(
      'INVALID_INPUT',
      'Authenticated gzip payload is malformed.',
    );
  }
}

export async function createVault(vaultId: string): Promise<{
  keys: UnlockedVault;
  recoveryCode: string;
  bundle: VaultKeyBundle;
}> {
  const checkedVaultId = checkedString(
    vaultId,
    'vaultId',
    VAULT_CRYPTO_LIMITS.maxVaultIdBytes,
  ).value;
  const uvk = randomBytes(AES_KEY_BYTES);
  try {
    return await bundleVaultKey(checkedVaultId, uvk);
  } finally {
    uvk.fill(0);
  }
}

/** Change key custody without changing any existing record or attachment key. */
export async function rewrapVault(keysValue: UnlockedVault) {
  const keys = checkedUnlockedVault(keysValue);
  const retained = vaultKeyMaterial.get(keys.rootKey);
  if (!retained)
    throw new VaultCryptoError(
      'INVALID_INPUT',
      'Vault key handle has expired.',
    );
  const uvk = await decryptAesGcm(
    retained.key,
    retained.nonce,
    memoryHeader(retained.vaultId),
    retained.ciphertext,
  );
  try {
    return await bundleVaultKey(keys.vaultId, uvk);
  } finally {
    uvk.fill(0);
  }
}

async function bundleVaultKey(checkedVaultId: string, uvk: Uint8Array) {
  const rk = randomBytes(AES_KEY_BYTES);
  try {
    const salt = randomBytes(HKDF_SALT_BYTES);
    const nonce = randomBytes(AES_NONCE_BYTES);
    const rkRoot = await importHkdfKey(rk);
    const wrappingKey = await deriveWrappingKey(
      rkRoot,
      salt,
      BUNDLE_HKDF_INFO,
      ['encrypt'],
    );
    const ciphertext = await encryptAesGcm(
      wrappingKey,
      nonce,
      bundleHeader(checkedVaultId, salt),
      uvk,
    );
    const bundle: VaultKeyBundle = {
      format: 'tbm-vault-key-bundle',
      version: FORMAT_VERSION,
      suite: VAULT_SUITE,
      vaultId: checkedVaultId,
      keyGeneration: KEY_GENERATION,
      salt,
      nonce,
      ciphertext,
    };
    const [keys, recoveryCode] = await Promise.all([
      makeUnlockedVault(checkedVaultId, uvk),
      encodeRecoveryCode(rk),
    ]);
    return { keys, recoveryCode, bundle };
  } finally {
    rk.fill(0);
  }
}

export async function unlockVault(
  bundleValue: VaultKeyBundle,
  recoveryCode: string,
): Promise<UnlockedVault> {
  const bundle = validateBundle(bundleValue);
  const rk = await decodeRecoveryCode(recoveryCode);
  let uvk: Uint8Array | undefined;
  try {
    const rkRoot = await importHkdfKey(rk);
    const wrappingKey = await deriveWrappingKey(
      rkRoot,
      bundle.salt,
      BUNDLE_HKDF_INFO,
      ['decrypt'],
    );
    uvk = await decryptAesGcm(
      wrappingKey,
      bundle.nonce,
      bundleHeader(bundle.vaultId, bundle.salt),
      bundle.ciphertext,
    );
    return await makeUnlockedVault(bundle.vaultId, uvk);
  } finally {
    rk.fill(0);
    uvk?.fill(0);
  }
}

export async function wrapDeviceKey(
  keysValue: UnlockedVault,
  passphrase: string,
): Promise<DeviceEnvelope> {
  const keys = checkedUnlockedVault(keysValue);
  const passphraseBytes = checkedPassphrase(passphrase);
  const retained = vaultKeyMaterial.get(keys.rootKey);
  if (!retained) {
    passphraseBytes.fill(0);
    throw new VaultCryptoError(
      'INVALID_INPUT',
      'Vault key handle has expired.',
    );
  }
  const kdfSalt = randomBytes(ARGON2_SALT_BYTES);
  const wrapSalt = randomBytes(HKDF_SALT_BYTES);
  const nonce = randomBytes(AES_NONCE_BYTES);
  let deviceRootBytes: Uint8Array | undefined;
  let uvk: Uint8Array | undefined;
  try {
    deviceRootBytes = await deriveDeviceRoot(passphraseBytes, kdfSalt);
    uvk = await decryptAesGcm(
      retained.key,
      retained.nonce,
      memoryHeader(retained.vaultId),
      retained.ciphertext,
    );
    const deviceRoot = await importHkdfKey(deviceRootBytes);
    const wrappingKey = await deriveWrappingKey(
      deviceRoot,
      wrapSalt,
      DEVICE_HKDF_INFO,
      ['encrypt'],
    );
    const envelope: DeviceEnvelope = {
      format: 'tbm-device-envelope',
      version: FORMAT_VERSION,
      suite: DEVICE_SUITE,
      vaultId: keys.vaultId,
      keyGeneration: KEY_GENERATION,
      kdf: {
        name: DEVICE_KDF_PARAMETERS.name,
        version: DEVICE_KDF_PARAMETERS.version,
        memoryKiB: DEVICE_KDF_PARAMETERS.memoryKiB,
        iterations: DEVICE_KDF_PARAMETERS.iterations,
        parallelism: DEVICE_KDF_PARAMETERS.parallelism,
        hashLength: DEVICE_KDF_PARAMETERS.hashLength,
        salt: kdfSalt,
      },
      wrapSalt,
      nonce,
      ciphertext: new Uint8Array(),
    };
    const ciphertext = await encryptAesGcm(
      wrappingKey,
      nonce,
      deviceHeader(envelope),
      uvk,
    );
    return { ...envelope, ciphertext };
  } finally {
    passphraseBytes.fill(0);
    deviceRootBytes?.fill(0);
    uvk?.fill(0);
  }
}

export async function unlockDeviceKey(
  envelopeValue: DeviceEnvelope,
  passphrase: string,
): Promise<UnlockedVault> {
  // Envelope/KDF validation intentionally precedes passphrase encoding and
  // dynamic WASM loading, bounding attacker-controlled work.
  const envelope = validateDeviceEnvelope(envelopeValue);
  const passphraseBytes = checkedPassphrase(passphrase);
  let deviceRootBytes: Uint8Array | undefined;
  let uvk: Uint8Array | undefined;
  try {
    deviceRootBytes = await deriveDeviceRoot(
      passphraseBytes,
      envelope.kdf.salt,
    );
    const deviceRoot = await importHkdfKey(deviceRootBytes);
    const wrappingKey = await deriveWrappingKey(
      deviceRoot,
      envelope.wrapSalt,
      DEVICE_HKDF_INFO,
      ['decrypt'],
    );
    uvk = await decryptAesGcm(
      wrappingKey,
      envelope.nonce,
      deviceHeader(envelope),
      envelope.ciphertext,
    );
    return await makeUnlockedVault(envelope.vaultId, uvk);
  } finally {
    passphraseBytes.fill(0);
    deviceRootBytes?.fill(0);
    uvk?.fill(0);
  }
}

export async function sealObject(
  keysValue: UnlockedVault,
  contextValue: ObjectContext,
  plaintextValue: Uint8Array,
  compress = false,
): Promise<SealedObject> {
  const keys = checkedUnlockedVault(keysValue);
  const context = checkedContext(contextValue, 'context');
  const plaintext = copyBytes(
    plaintextValue,
    'plaintext',
    undefined,
    VAULT_CRYPTO_LIMITS.maxPlaintextBytes,
  );
  if (typeof compress !== 'boolean') {
    plaintext.fill(0);
    throw new VaultCryptoError('INVALID_INPUT', 'compress must be a boolean.');
  }

  let compressed: Uint8Array<ArrayBuffer> | null = null;
  let stored = plaintext;
  const dek = randomBytes(AES_KEY_BYTES);
  try {
    if (compress) {
      compressed = await compressIfBeneficial(plaintext);
      if (compressed) stored = compressed;
    }
    const compression: ObjectCompression = compressed ? 'gzip' : 'none';
    const fields: ObjectHeaderFields = {
      vaultId: keys.vaultId,
      context,
      compression,
      plaintextLength: plaintext.byteLength,
      storedLength: stored.byteLength,
    };
    const header = objectHeader(fields);
    const payloadNonce = randomBytes(AES_NONCE_BYTES);
    const dekSalt = randomBytes(HKDF_SALT_BYTES);
    const dekNonce = randomBytes(AES_NONCE_BYTES);
    const dataKey = await importAesKey(dek, ['encrypt']);
    const payloadCiphertext = await encryptAesGcm(
      dataKey,
      payloadNonce,
      purposeAad(AAD_PURPOSE_OBJECT_PAYLOAD, header),
      stored,
    );
    const wrappingKey = await deriveWrappingKey(
      keys.rootKey,
      dekSalt,
      OBJECT_HKDF_INFO,
      ['encrypt'],
    );
    const wrappedDek = await encryptAesGcm(
      wrappingKey,
      dekNonce,
      purposeAad(AAD_PURPOSE_OBJECT_DEK, header),
      dek,
    );
    return {
      format: 'tbm-object',
      version: FORMAT_VERSION,
      suite: VAULT_SUITE,
      vaultId: keys.vaultId,
      keyGeneration: KEY_GENERATION,
      context,
      compression,
      plaintextLength: plaintext.byteLength,
      storedLength: stored.byteLength,
      dek: { salt: dekSalt, nonce: dekNonce, ciphertext: wrappedDek },
      payload: { nonce: payloadNonce, ciphertext: payloadCiphertext },
    };
  } finally {
    dek.fill(0);
    plaintext.fill(0);
    compressed?.fill(0);
  }
}

export async function openObject(
  keysValue: UnlockedVault,
  sealedValue: SealedObject,
  expectedContextValue: ObjectContext,
): Promise<Uint8Array> {
  const keys = checkedUnlockedVault(keysValue);
  const sealed = validateSealedObject(sealedValue);
  const expectedContext = checkedContext(
    expectedContextValue,
    'expectedContext',
  );
  if (
    sealed.vaultId !== keys.vaultId ||
    sealed.context.id !== expectedContext.id ||
    sealed.context.revision !== expectedContext.revision ||
    sealed.context.kind !== expectedContext.kind
  ) {
    throw authenticationError();
  }
  const header = objectHeader(sealed);
  const wrappingKey = await deriveWrappingKey(
    keys.rootKey,
    sealed.dek.salt,
    OBJECT_HKDF_INFO,
    ['decrypt'],
  );
  const dek = await decryptAesGcm(
    wrappingKey,
    sealed.dek.nonce,
    purposeAad(AAD_PURPOSE_OBJECT_DEK, header),
    sealed.dek.ciphertext,
  );
  let stored: Uint8Array | undefined;
  try {
    if (dek.byteLength !== AES_KEY_BYTES) throw authenticationError();
    const dataKey = await importAesKey(dek, ['decrypt']);
    stored = await decryptAesGcm(
      dataKey,
      sealed.payload.nonce,
      purposeAad(AAD_PURPOSE_OBJECT_PAYLOAD, header),
      sealed.payload.ciphertext,
    );
    if (stored.byteLength !== sealed.storedLength) throw authenticationError();
    if (sealed.compression === 'gzip') {
      return await decompressStrict(stored, sealed.plaintextLength);
    }
    const output = stored;
    stored = undefined;
    return output;
  } finally {
    dek.fill(0);
    stored?.fill(0);
  }
}

/**
 * Stable v1 binary layout:
 *   authenticated header || DEK HKDF salt || DEK nonce || payload nonce ||
 *   wrapped DEK (tag appended) || payload ciphertext (tag appended)
 */
export function encodeObject(sealedValue: SealedObject): Uint8Array {
  const sealed = validateSealedObject(sealedValue);
  return concatBytes(
    objectHeader(sealed),
    sealed.dek.salt,
    sealed.dek.nonce,
    sealed.payload.nonce,
    sealed.dek.ciphertext,
    sealed.payload.ciphertext,
  );
}

export function decodeObject(bytesValue: Uint8Array): SealedObject {
  const bytes = copyBytes(
    bytesValue,
    'bytes',
    undefined,
    MAX_ENCODED_OBJECT_BYTES,
  );
  if (bytes.byteLength < OBJECT_PREFIX_BYTES + OBJECT_CRYPTO_FIELDS_BYTES) {
    throw new VaultCryptoError('INVALID_INPUT', 'Encoded object is truncated.');
  }
  if (!bytesEqual(bytes.subarray(0, OBJECT_MAGIC.byteLength), OBJECT_MAGIC)) {
    const possibleMagic = bytes.subarray(0, OBJECT_MAGIC.byteLength - 1);
    if (bytesEqual(possibleMagic, OBJECT_MAGIC.subarray(0, -1))) {
      throw new VaultCryptoError(
        'UNSUPPORTED_VERSION',
        'Encoded object version is unsupported.',
      );
    }
    throw new VaultCryptoError(
      'INVALID_INPUT',
      'Encoded object magic is invalid.',
    );
  }
  if (bytes[8] !== SUITE_ID || bytes[9] !== KEY_GENERATION) {
    throw new VaultCryptoError(
      'UNSUPPORTED_VERSION',
      'Encoded object suite or key generation is unsupported.',
    );
  }
  const compression: ObjectCompression =
    bytes[10] === COMPRESSION_NONE
      ? 'none'
      : bytes[10] === COMPRESSION_GZIP
        ? 'gzip'
        : (() => {
            throw new VaultCryptoError(
              'UNSUPPORTED_VERSION',
              'Encoded object compression method is unsupported.',
            );
          })();
  if (bytes[11] !== 0) {
    throw new VaultCryptoError(
      'UNSUPPORTED_VERSION',
      'Encoded object reserved flags are not supported.',
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const plaintextLength = view.getUint32(12, false);
  const storedLength = view.getUint32(16, false);
  const vaultLength = view.getUint16(20, false);
  const idLength = view.getUint16(22, false);
  const revisionLength = view.getUint16(24, false);
  const kindLength = view.getUint16(26, false);
  if (
    vaultLength === 0 ||
    vaultLength > VAULT_CRYPTO_LIMITS.maxVaultIdBytes ||
    idLength === 0 ||
    idLength > VAULT_CRYPTO_LIMITS.maxObjectIdBytes ||
    revisionLength === 0 ||
    revisionLength > VAULT_CRYPTO_LIMITS.maxRevisionBytes ||
    kindLength === 0 ||
    kindLength > VAULT_CRYPTO_LIMITS.maxKindBytes
  ) {
    throw new VaultCryptoError(
      'INVALID_INPUT',
      'Encoded object metadata lengths are invalid.',
    );
  }
  if (
    plaintextLength > VAULT_CRYPTO_LIMITS.maxPlaintextBytes ||
    storedLength > VAULT_CRYPTO_LIMITS.maxPlaintextBytes ||
    (compression === 'none' && storedLength !== plaintextLength) ||
    (compression === 'gzip' && storedLength >= plaintextLength)
  ) {
    throw new VaultCryptoError(
      'LIMIT_EXCEEDED',
      'Encoded object content lengths are invalid.',
    );
  }
  const headerLength =
    OBJECT_PREFIX_BYTES + vaultLength + idLength + revisionLength + kindLength;
  const expectedLength =
    headerLength + OBJECT_CRYPTO_FIELDS_BYTES + storedLength + AES_TAG_BYTES;
  if (bytes.byteLength !== expectedLength) {
    throw new VaultCryptoError(
      'INVALID_INPUT',
      'Encoded object length does not match its header.',
    );
  }

  let offset = OBJECT_PREFIX_BYTES;
  const readText = (length: number, name: string): string => {
    const part = bytes.subarray(offset, offset + length);
    offset += length;
    try {
      return utf8Decoder.decode(part);
    } catch {
      throw new VaultCryptoError(
        'INVALID_INPUT',
        `Encoded object ${name} is not valid UTF-8.`,
      );
    }
  };
  const vaultId = readText(vaultLength, 'vaultId');
  const id = readText(idLength, 'id');
  const revision = readText(revisionLength, 'revision');
  const kind = readText(kindLength, 'kind');
  const dekSalt = bytes.slice(offset, (offset += HKDF_SALT_BYTES));
  const dekNonce = bytes.slice(offset, (offset += AES_NONCE_BYTES));
  const payloadNonce = bytes.slice(offset, (offset += AES_NONCE_BYTES));
  const wrappedDek = bytes.slice(offset, (offset += WRAPPED_KEY_BYTES));
  const payloadCiphertext = bytes.slice(offset);

  return validateSealedObject({
    format: 'tbm-object',
    version: FORMAT_VERSION,
    suite: VAULT_SUITE,
    vaultId,
    keyGeneration: KEY_GENERATION,
    context: { id, revision, kind },
    compression,
    plaintextLength,
    storedLength,
    dek: { salt: dekSalt, nonce: dekNonce, ciphertext: wrappedDek },
    payload: { nonce: payloadNonce, ciphertext: payloadCiphertext },
  });
}
