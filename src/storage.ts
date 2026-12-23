// Private object storage. Keys are random and never public; every download goes through an authorised API route.
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import type { Env } from "./config";

export interface ObjectStore {
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<{ body: Uint8Array; contentType?: string } | null>;
  delete(key: string): Promise<void>;
}

export class LocalStore implements ObjectStore {
  constructor(private root: string) {}
  private p(key: string) {
    const full = path.resolve(this.root, key);
    if (!full.startsWith(path.resolve(this.root) + path.sep)) throw new Error("bad key");
    return full;
  }
  async put(key: string, body: Uint8Array) { const f = this.p(key); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, body); }
  async get(key: string) { try { return { body: new Uint8Array(await fs.readFile(this.p(key))) }; } catch (e: any) { if (e.code === "ENOENT") return null; throw e; } }
  async delete(key: string) { await fs.rm(this.p(key), { force: true }); }
}

export class S3Store implements ObjectStore {
  private c: S3Client;
  constructor(private bucket: string, o: { endpoint?: string; region?: string; accessKeyId: string; secretAccessKey: string }) {
    this.c = new S3Client({ region: o.region || "auto", endpoint: o.endpoint, forcePathStyle: !!o.endpoint, credentials: { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey }, requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED" });
  }
  async put(key: string, body: Uint8Array, contentType: string) { await this.c.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType })); }
  async get(key: string) {
    try { const o = await this.c.send(new GetObjectCommand({ Bucket: this.bucket, Key: key })); return o.Body ? { body: await o.Body.transformToByteArray(), contentType: o.ContentType } : null; }
    catch (e: any) { if (e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404) return null; throw e; }
  }
  async delete(key: string) { await this.c.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key })); }
}

export function storeFrom(env: Env): ObjectStore {
  if (env.STORAGE_DRIVER === "s3") return new S3Store(env.S3_BUCKET!, { endpoint: env.S3_ENDPOINT, region: env.S3_REGION, accessKeyId: env.S3_ACCESS_KEY_ID!, secretAccessKey: env.S3_SECRET_ACCESS_KEY! });
  return new LocalStore(env.LOCAL_STORAGE_DIR || path.resolve(process.cwd(), ".data/files"));
}

export const newKey = (prefix: string) => `${prefix}/${crypto.randomUUID()}`;

// ---- Upload validation (size, declared type, magic bytes) and scanning ----
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
export const ALLOWED_TYPES: Record<string, string> = {
  "application/pdf": "%PDF-", "image/jpeg": "\xFF\xD8\xFF", "image/png": "\x89PNG\r\n\x1a\n",
  "audio/mpeg": "ID3", "text/plain": "", "text/csv": "",
};
export function validateUpload(mime: string, bytes: Uint8Array): string | null {
  if (!(mime in ALLOWED_TYPES)) return "This file type is not allowed. Use PDF, JPEG, PNG, MP3, TXT or CSV.";
  if (bytes.length === 0) return "The file is empty.";
  if (bytes.length > MAX_UPLOAD_BYTES) return "The file is larger than 8 MB.";
  const sig = ALLOWED_TYPES[mime];
  if (sig && Buffer.from(bytes.slice(0, sig.length)).toString("latin1") !== sig && !(mime === "audio/mpeg" && bytes[0] === 0xff)) return "The file contents do not match its type.";
  if (mime.startsWith("text/") && Buffer.from(bytes.slice(0, 4096)).includes(0)) return "The text file contains binary data.";
  return null;
}
/** Built-in minimal scanner: signature check plus the EICAR test string. A real antivirus engine must replace this before real uploads (see docs). */
export function scanBytes(bytes: Uint8Array): "clean" | "rejected" {
  const s = Buffer.from(bytes).toString("latin1");
  if (s.includes("EICAR-STANDARD-ANTIVIRUS-TEST-FILE")) return "rejected";
  if (/<script[\s>]|<\?php|javascript:/i.test(s.slice(0, 200_000))) return "rejected";
  return "clean";
}
