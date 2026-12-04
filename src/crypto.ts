import crypto from "node:crypto";
import { Transform } from "node:stream";

const GCM_ALGORITHM = "aes-256-gcm";
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const CBC_ALGORITHM = "aes-256-cbc";
const CBC_IV_BYTES = 16;

export const WRONG_KEY_MESSAGE = "Wrong key or corrupted archive";

export function generateKey(): string {
  return crypto.randomBytes(32).toString("hex");
}

export function parseKey(key: string): Buffer {
  if (typeof key !== "string" || !/^[0-9a-f]{64}$/i.test(key)) {
    throw new TypeError(
      "The key must be 64 hexadecimal characters. Use generateKey() to create one.",
    );
  }
  return Buffer.from(key, "hex");
}

export function encryptName(key: Buffer, name: string): string {
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv(GCM_ALGORITHM, key, iv);
  const body = Buffer.concat([cipher.update(name, "utf8"), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url");
}

export function decryptName(key: Buffer, encrypted: string): string {
  const data = Buffer.from(encrypted, "base64url");
  if (data.length < GCM_IV_BYTES + GCM_TAG_BYTES) {
    throw new Error(WRONG_KEY_MESSAGE);
  }
  const iv = data.subarray(0, GCM_IV_BYTES);
  const tag = data.subarray(data.length - GCM_TAG_BYTES);
  const body = data.subarray(GCM_IV_BYTES, data.length - GCM_TAG_BYTES);
  try {
    const decipher = crypto.createDecipheriv(GCM_ALGORITHM, key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(WRONG_KEY_MESSAGE);
  }
}

/** Format 1 (monozip 1.x): hex of IV (16 bytes) followed by the AES-256-CBC ciphertext. */
export function decryptLegacyName(key: Buffer, encrypted: string): string {
  const data = Buffer.from(encrypted, "hex");
  if (data.length <= CBC_IV_BYTES) {
    throw new Error(WRONG_KEY_MESSAGE);
  }
  try {
    const decipher = crypto.createDecipheriv(CBC_ALGORITHM, key, data.subarray(0, CBC_IV_BYTES));
    return Buffer.concat([decipher.update(data.subarray(CBC_IV_BYTES)), decipher.final()]).toString(
      "utf8",
    );
  } catch {
    throw new Error(WRONG_KEY_MESSAGE);
  }
}

/** Output layout: IV (12 bytes), ciphertext, authentication tag (16 bytes). */
export function createEncryptStream(key: Buffer, aad: string): Transform {
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv(GCM_ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  let headerSent = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (!headerSent) {
        headerSent = true;
        this.push(iv);
      }
      callback(null, cipher.update(chunk));
    },
    flush(callback) {
      if (!headerSent) {
        this.push(iv);
      }
      this.push(cipher.final());
      this.push(cipher.getAuthTag());
      callback();
    },
  });
}

export function createDecryptStream(key: Buffer, aad: string): Transform {
  let pending: Buffer = Buffer.alloc(0);
  let decipher: crypto.DecipherGCM | undefined;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      pending = Buffer.concat([pending, chunk]);
      if (!decipher) {
        if (pending.length < GCM_IV_BYTES) {
          callback();
          return;
        }
        decipher = crypto.createDecipheriv(GCM_ALGORITHM, key, pending.subarray(0, GCM_IV_BYTES));
        decipher.setAAD(Buffer.from(aad, "utf8"));
        pending = pending.subarray(GCM_IV_BYTES);
      }
      // Hold back the last bytes: they may be the authentication tag.
      const releasable = pending.length - GCM_TAG_BYTES;
      if (releasable > 0) {
        const ready = pending.subarray(0, releasable);
        pending = pending.subarray(releasable);
        callback(null, decipher.update(ready));
      } else {
        callback();
      }
    },
    flush(callback) {
      if (!decipher || pending.length !== GCM_TAG_BYTES) {
        callback(new Error(WRONG_KEY_MESSAGE));
        return;
      }
      try {
        decipher.setAuthTag(pending);
        this.push(decipher.final());
        callback();
      } catch {
        callback(new Error(WRONG_KEY_MESSAGE));
      }
    },
  });
}

/** Format 1 file content: IV (16 bytes) followed by the AES-256-CBC ciphertext. */
export function createLegacyDecryptStream(key: Buffer): Transform {
  let pending: Buffer = Buffer.alloc(0);
  let decipher: crypto.Decipheriv | undefined;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (decipher) {
        callback(null, decipher.update(chunk));
        return;
      }
      pending = Buffer.concat([pending, chunk]);
      if (pending.length < CBC_IV_BYTES) {
        callback();
        return;
      }
      decipher = crypto.createDecipheriv(CBC_ALGORITHM, key, pending.subarray(0, CBC_IV_BYTES));
      const rest = pending.subarray(CBC_IV_BYTES);
      pending = Buffer.alloc(0);
      callback(null, decipher.update(rest));
    },
    flush(callback) {
      if (!decipher) {
        callback(new Error(WRONG_KEY_MESSAGE));
        return;
      }
      try {
        this.push(decipher.final());
        callback();
      } catch {
        callback(new Error(WRONG_KEY_MESSAGE));
      }
    },
  });
}
