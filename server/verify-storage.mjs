// Cloud Run check using the API service account; no business data is read.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { GcsBlobStore } from './dist/blob-store.js';

if (!process.env.GCS_BUCKET) throw new Error('GCS_BUCKET required.');
const store = new GcsBlobStore(process.env.GCS_BUCKET);
const storageKey = `cipher/${randomUUID()}`;
const key = randomBytes(32);
const nonce = randomBytes(12);
const plaintext = Buffer.from('TBM encrypted storage verification');
const cipher = createCipheriv('aes-256-gcm', key, nonce);
const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
const tag = cipher.getAuthTag();
try {
  await store.put(storageKey, ciphertext);
  const restored = await store.get(storageKey);
  assert.deepEqual(restored, ciphertext);
  assert.equal(restored.includes(plaintext), false);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  assert.deepEqual(Buffer.concat([decipher.update(restored), decipher.final()]), plaintext);
} finally {
  await store.delete(storageKey);
  key.fill(0);
}
assert.equal(await store.get(storageKey), null);
console.log(JSON.stringify({encryptedUpload: 'passed', downloadAndDecrypt: 'passed', testObjectDeleted: true, businessDataRead: false}));
