import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Storage } from "@google-cloud/storage";
import type { BlobConfig } from "./config.js";

export interface BlobStore {
  put(storageKey: string, bytes: Uint8Array): Promise<void>;
  get(storageKey: string): Promise<Uint8Array | null>;
  delete(storageKey: string): Promise<void>;
}

function assertOpaqueStorageKey(storageKey: string): void {
  if (!/^cipher\/[0-9a-f-]{36}$/.test(storageKey)) {
    throw new Error("Invalid internal storage key.");
  }
}

export class GcsBlobStore implements BlobStore {
  private readonly storage = new Storage();

  constructor(private readonly bucketName: string) {}

  async put(storageKey: string, bytes: Uint8Array): Promise<void> {
    assertOpaqueStorageKey(storageKey);
    await this.storage.bucket(this.bucketName).file(storageKey).save(Buffer.from(bytes), {
      resumable: false,
      contentType: "application/octet-stream",
      metadata: {
        cacheControl: "private, no-store",
        contentType: "application/octet-stream"
      }
    });
  }

  async get(storageKey: string): Promise<Uint8Array | null> {
    assertOpaqueStorageKey(storageKey);
    const file = this.storage.bucket(this.bucketName).file(storageKey);
    try {
      const [bytes] = await file.download();
      return bytes;
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && (error as { code?: number }).code === 404) {
        return null;
      }
      throw error;
    }
  }

  async delete(storageKey: string): Promise<void> {
    assertOpaqueStorageKey(storageKey);
    try {
      await this.storage.bucket(this.bucketName).file(storageKey).delete();
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && (error as { code?: number }).code === 404) return;
      throw error;
    }
  }
}

/** Never construct this in production. It exists only for explicit dev/test configuration. */
export class FilesystemBlobStore implements BlobStore {
  private readonly absoluteRoot: string;

  constructor(root: string) {
    this.absoluteRoot = resolve(root);
  }

  private pathFor(storageKey: string): string {
    assertOpaqueStorageKey(storageKey);
    const candidate = resolve(this.absoluteRoot, storageKey);
    if (!candidate.startsWith(`${this.absoluteRoot}${sep}`)) throw new Error("Storage key escaped blob root.");
    return candidate;
  }

  async put(storageKey: string, bytes: Uint8Array): Promise<void> {
    const path = this.pathFor(storageKey);
    await mkdir(dirname(path), { recursive: true });
    const temporary = join(dirname(path), `.${storageKey.slice(-36)}.tmp`);
    await writeFile(temporary, bytes, { flag: "w", mode: 0o600 });
    await rename(temporary, path);
  }

  async get(storageKey: string): Promise<Uint8Array | null> {
    try {
      return await readFile(this.pathFor(storageKey));
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  async delete(storageKey: string): Promise<void> {
    await rm(this.pathFor(storageKey), { force: true });
  }
}

export function createBlobStore(config: BlobConfig): BlobStore {
  return config.kind === "gcs" ? new GcsBlobStore(config.bucket) : new FilesystemBlobStore(config.root);
}
