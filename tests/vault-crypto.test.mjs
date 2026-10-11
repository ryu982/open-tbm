import assert from "node:assert/strict";
import { test } from "node:test";
import { argon2id } from "hash-wasm";

import {
  DEVICE_KDF_PARAMETERS,
  VAULT_CRYPTO_LIMITS,
  VaultCryptoError,
  createVault,
  decodeObject,
  encodeObject,
  openObject,
  sealObject,
  unlockDeviceKey,
  unlockVault,
  wrapDeviceKey,
} from "../lib/vault/crypto.ts";

const utf8 = new TextEncoder();

function hasCode(code) {
  return (error) => error instanceof VaultCryptoError && error.code === code;
}

function cloneBundle(bundle) {
  return {
    ...bundle,
    salt: bundle.salt.slice(),
    nonce: bundle.nonce.slice(),
    ciphertext: bundle.ciphertext.slice(),
  };
}

function cloneEnvelope(envelope) {
  return {
    ...envelope,
    kdf: { ...envelope.kdf, salt: envelope.kdf.salt.slice() },
    wrapSalt: envelope.wrapSalt.slice(),
    nonce: envelope.nonce.slice(),
    ciphertext: envelope.ciphertext.slice(),
  };
}

function cloneSealed(sealed) {
  return {
    ...sealed,
    context: { ...sealed.context },
    dek: {
      salt: sealed.dek.salt.slice(),
      nonce: sealed.dek.nonce.slice(),
      ciphertext: sealed.dek.ciphertext.slice(),
    },
    payload: {
      nonce: sealed.payload.nonce.slice(),
      ciphertext: sealed.payload.ciphertext.slice(),
    },
  };
}

function typoRecoveryCode(code) {
  const characters = [...code];
  const index = characters.findIndex((character, position) => position > 5 && character !== "-");
  characters[index] = characters[index] === "0" ? "2" : "0";
  return characters.join("");
}

test(
  "hash-wasm matches an independent Argon2id v19 vector at the fixed profile",
  { timeout: 60_000 },
  async () => {
    // Cross-implementation vector from ranisalt/node-argon2 test.cjs.
    // password="password", salt="saltsaltsaltsalt", m=65536, t=3, p=4.
    const result = await argon2id({
      password: "password",
      salt: utf8.encode("saltsaltsaltsalt"),
      memorySize: 65_536,
      iterations: 3,
      parallelism: 4,
      hashLength: 32,
      outputType: "binary",
    });
    const hex = Array.from(result, (byte) => byte.toString(16).padStart(2, "0")).join("");
    assert.equal(hex, "ac15942c3e63386a50cb7dab2ef19c9af40c56a2153409ab0ad7a45af500f1bc");
  },
);

test("recovery bundle round-trips with a checksummed, versioned recovery code", async () => {
  const created = await createVault("vault-user-01");

  assert.match(created.recoveryCode, /^TBM1(?:-[0-9A-HJKMNP-TV-Z]{1,5})+$/);
  assert.equal(created.keys.rootKey.extractable, false);
  assert.equal(created.keys.rootKey.algorithm.name, "HKDF");
  assert.deepEqual(created.keys.rootKey.usages, ["deriveKey"]);
  assert.deepEqual(Object.keys(created.bundle).sort(), [
    "ciphertext",
    "format",
    "keyGeneration",
    "nonce",
    "salt",
    "suite",
    "vaultId",
    "version",
  ]);
  assert.equal(created.bundle.ciphertext.byteLength, 48);

  const recovered = await unlockVault(created.bundle, created.recoveryCode);
  const context = { id: "record-1", revision: "revision-1", kind: "tbm-record" };
  const sealed = await sealObject(recovered, context, utf8.encode("복구 성공"));
  assert.deepEqual(await openObject(created.keys, sealed, context), utf8.encode("복구 성공"));
});

test("a recovery-code typo is rejected by the checksum before bundle decryption", async () => {
  const { bundle, recoveryCode } = await createVault("vault-recovery-typo");
  await assert.rejects(
    unlockVault(bundle, typoRecoveryCode(recoveryCode)),
    hasCode("INVALID_RECOVERY_CODE"),
  );
});

test("recovery bundle tampering and an unrelated recovery key fail closed", async () => {
  const first = await createVault("vault-first");
  const second = await createVault("vault-second");
  const tampered = cloneBundle(first.bundle);
  tampered.ciphertext[0] ^= 0x80;

  await assert.rejects(unlockVault(tampered, first.recoveryCode), hasCode("AUTHENTICATION_FAILED"));
  await assert.rejects(
    unlockVault(first.bundle, second.recoveryCode),
    hasCode("AUTHENTICATION_FAILED"),
  );
});

test(
  "local Argon2id device envelope unlocks and rejects a wrong passphrase",
  { timeout: 60_000 },
  async () => {
    const { keys } = await createVault("vault-device");
    const passphrase = "correct horse battery staple 현장";
    const envelope = await wrapDeviceKey(keys, passphrase);

    assert.deepEqual(
      {
        name: envelope.kdf.name,
        version: envelope.kdf.version,
        memoryKiB: envelope.kdf.memoryKiB,
        iterations: envelope.kdf.iterations,
        parallelism: envelope.kdf.parallelism,
        hashLength: envelope.kdf.hashLength,
      },
      DEVICE_KDF_PARAMETERS,
    );
    assert.equal(envelope.kdf.salt.byteLength, 16);
    assert.equal(envelope.ciphertext.byteLength, 48);

    const unlocked = await unlockDeviceKey(envelope, passphrase);
    const context = { id: "device-record", revision: "r1", kind: "record" };
    const sealed = await sealObject(keys, context, utf8.encode("device unlock"));
    assert.deepEqual(await openObject(unlocked, sealed, context), utf8.encode("device unlock"));
    await assert.rejects(
      unlockDeviceKey(envelope, "wrong passphrase"),
      hasCode("AUTHENTICATION_FAILED"),
    );
  },
);

test("device KDF work is fixed and malformed cost parameters are rejected", async () => {
  const { keys } = await createVault("vault-device-limits");
  const envelope = await wrapDeviceKey(keys, "bounded local passphrase");
  const excessive = cloneEnvelope(envelope);
  excessive.kdf.memoryKiB = 1024 * 1024;

  await assert.rejects(
    unlockDeviceKey(excessive, "bounded local passphrase"),
    hasCode("UNSUPPORTED_VERSION"),
  );
  await assert.rejects(
    wrapDeviceKey(keys, "x".repeat(VAULT_CRYPTO_LIMITS.maxPassphraseBytes + 1)),
    hasCode("LIMIT_EXCEEDED"),
  );
});

test("object encryption round-trips compressible Unicode through the binary codec", async () => {
  const { keys } = await createVault("vault-codec");
  const context = { id: "log-2026-09-06", revision: "rev-0001", kind: "tbm-log" };
  const plaintext = utf8.encode("안전 점검 완료. ".repeat(2_000));
  const sealed = await sealObject(keys, context, plaintext, true);

  assert.equal(sealed.compression, "gzip");
  assert.ok(sealed.storedLength < sealed.plaintextLength);
  const encoded = encodeObject(sealed);
  const decoded = decodeObject(encoded);
  assert.deepEqual(encodeObject(decoded), encoded);
  assert.deepEqual(await openObject(keys, decoded, context), plaintext);
});

test("compression is omitted when it does not reduce the payload", async () => {
  const { keys } = await createVault("vault-incompressible");
  const context = { id: "photo-random", revision: "r1", kind: "binary" };
  const plaintext = crypto.getRandomValues(new Uint8Array(4096));
  const sealed = await sealObject(keys, context, plaintext, true);

  assert.equal(sealed.compression, "none");
  assert.equal(sealed.storedLength, plaintext.byteLength);
  assert.deepEqual(await openObject(keys, sealed, context), plaintext);
});

test("compression support degrades on write and fails closed on compressed read", async () => {
  const { keys } = await createVault("vault-compression-support");
  const context = { id: "compressed", revision: "r1", kind: "record" };
  const plaintext = utf8.encode("compress me ".repeat(1_000));
  const compressed = await sealObject(keys, context, plaintext, true);
  assert.equal(compressed.compression, "gzip");

  const savedDecompressionStream = globalThis.DecompressionStream;
  try {
    globalThis.DecompressionStream = undefined;
    await assert.rejects(openObject(keys, compressed, context), hasCode("UNSUPPORTED_ENVIRONMENT"));
  } finally {
    globalThis.DecompressionStream = savedDecompressionStream;
  }

  const savedCompressionStream = globalThis.CompressionStream;
  try {
    globalThis.CompressionStream = undefined;
    const uncompressed = await sealObject(keys, context, plaintext, true);
    assert.equal(uncompressed.compression, "none");
    assert.deepEqual(await openObject(keys, uncompressed, context), plaintext);
  } finally {
    globalThis.CompressionStream = savedCompressionStream;
  }
});

test("each immutable object sealing uses fresh DEK envelope and payload randomness", async () => {
  const { keys } = await createVault("vault-randomness");
  const context = { id: "same-id", revision: "same-revision", kind: "record" };
  const plaintext = utf8.encode("identical plaintext");
  const [first, second] = await Promise.all([
    sealObject(keys, context, plaintext),
    sealObject(keys, context, plaintext),
  ]);

  assert.notDeepEqual(encodeObject(first), encodeObject(second));
  assert.notDeepEqual(first.dek.salt, second.dek.salt);
  assert.notDeepEqual(first.dek.nonce, second.dek.nonce);
  assert.notDeepEqual(first.payload.nonce, second.payload.nonce);
});

test("payload, DEK envelope, and authenticated header tampering all fail closed", async () => {
  const { keys } = await createVault("vault-tamper");
  const context = { id: "record-tamper", revision: "r1", kind: "record" };
  const sealed = await sealObject(keys, context, utf8.encode("sensitive content"));

  const payloadTamper = cloneSealed(sealed);
  payloadTamper.payload.ciphertext[0] ^= 1;
  await assert.rejects(openObject(keys, payloadTamper, context), hasCode("AUTHENTICATION_FAILED"));

  const dekTamper = cloneSealed(sealed);
  dekTamper.dek.ciphertext[0] ^= 1;
  await assert.rejects(openObject(keys, dekTamper, context), hasCode("AUTHENTICATION_FAILED"));

  const headerTamper = cloneSealed(sealed);
  headerTamper.context.revision = "r2";
  await assert.rejects(
    openObject(keys, headerTamper, headerTamper.context),
    hasCode("AUTHENTICATION_FAILED"),
  );
});

test("expected context and vault identity are cryptographically bound", async () => {
  const first = await createVault("vault-context-first");
  const second = await createVault("vault-context-second");
  const context = { id: "record-bound", revision: "r7", kind: "record" };
  const sealed = await sealObject(first.keys, context, utf8.encode("bound data"));

  for (const expected of [
    { ...context, id: "another-record" },
    { ...context, revision: "r8" },
    { ...context, kind: "attachment" },
  ]) {
    await assert.rejects(
      openObject(first.keys, sealed, expected),
      hasCode("AUTHENTICATION_FAILED"),
    );
  }
  await assert.rejects(openObject(second.keys, sealed, context), hasCode("AUTHENTICATION_FAILED"));
  await assert.rejects(
    sealObject(
      { ...first.keys, vaultId: "forged-vault-id" },
      context,
      utf8.encode("forged context"),
    ),
    hasCode("INVALID_INPUT"),
  );
});

test("binary decoder rejects unknown versions, flags, malformed lengths, and trailing data", async () => {
  const { keys } = await createVault("vault-binary-invalid");
  const context = { id: "record", revision: "revision", kind: "kind" };
  const encoded = encodeObject(await sealObject(keys, context, utf8.encode("payload")));

  const unknownVersion = encoded.slice();
  unknownVersion[7] = "2".charCodeAt(0);
  assert.throws(() => decodeObject(unknownVersion), hasCode("UNSUPPORTED_VERSION"));

  const flags = encoded.slice();
  flags[11] = 1;
  assert.throws(() => decodeObject(flags), hasCode("UNSUPPORTED_VERSION"));

  const oversizedPlaintext = encoded.slice();
  new DataView(oversizedPlaintext.buffer).setUint32(
    12,
    VAULT_CRYPTO_LIMITS.maxPlaintextBytes + 1,
    false,
  );
  assert.throws(() => decodeObject(oversizedPlaintext), hasCode("LIMIT_EXCEEDED"));

  const trailing = new Uint8Array(encoded.byteLength + 1);
  trailing.set(encoded);
  assert.throws(() => decodeObject(trailing), hasCode("INVALID_INPUT"));
  assert.throws(
    () => decodeObject(encoded.subarray(0, encoded.byteLength - 1)),
    hasCode("INVALID_INPUT"),
  );
});

test("input limits and malformed typed fields are rejected before encryption", async () => {
  const { keys } = await createVault("vault-input-limits");
  const context = { id: "record", revision: "r1", kind: "record" };
  const tooLarge = new Uint8Array(VAULT_CRYPTO_LIMITS.maxPlaintextBytes + 1);
  await assert.rejects(sealObject(keys, context, tooLarge), hasCode("LIMIT_EXCEEDED"));

  const sealed = await sealObject(keys, context, new Uint8Array());
  const malformed = cloneSealed(sealed);
  malformed.dek.nonce = new Uint8Array(11);
  await assert.rejects(openObject(keys, malformed, context), hasCode("INVALID_INPUT"));
});

test("unknown object, bundle, and device versions are rejected", async () => {
  const created = await createVault("vault-version");
  const context = { id: "record", revision: "r1", kind: "record" };
  const sealed = cloneSealed(await sealObject(created.keys, context, utf8.encode("versioned")));
  sealed.version = 2;
  await assert.rejects(openObject(created.keys, sealed, context), hasCode("UNSUPPORTED_VERSION"));

  const bundle = cloneBundle(created.bundle);
  bundle.version = 2;
  await assert.rejects(unlockVault(bundle, created.recoveryCode), hasCode("UNSUPPORTED_VERSION"));

  const envelope = await wrapDeviceKey(created.keys, "version test passphrase");
  const futureEnvelope = cloneEnvelope(envelope);
  futureEnvelope.version = 2;
  await assert.rejects(
    unlockDeviceKey(futureEnvelope, "version test passphrase"),
    hasCode("UNSUPPORTED_VERSION"),
  );
});
