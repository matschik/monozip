import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { ZipArchive } from "archiver";
import StreamZip from "node-stream-zip";

import {
  createDecryptStream,
  createEncryptStream,
  createLegacyDecryptStream,
  decryptLegacyName,
  decryptName,
  encryptName,
  parseKey,
  WRONG_KEY_MESSAGE,
} from "./crypto.ts";

export { generateKey } from "./crypto.ts";

export interface MonozipOptions {
  /** Receives one progress line per processed file. */
  logger?: (message: string) => void;
  /** Where to write the result. */
  outputPath?: string;
}

/** Stored in the zip comment. Archives without it use format 1 (monozip 1.x, AES-256-CBC). */
const FORMAT_COMMENT = "monozip:2";
const ZIP_EPOCH = new Date(Date.UTC(1980, 0, 1));

export async function encryptAndZipFolder(
  cryptkey: string,
  folderPath: string,
  { logger = () => {}, outputPath }: MonozipOptions = {},
): Promise<string> {
  const key = parseKey(cryptkey);
  const root = path.resolve(folderPath);
  const zipPath = outputPath ?? `${folderPath.replace(/[\\/]+$/, "")}.zip`;
  const resolvedZipPath = path.resolve(zipPath);

  if (!(await fs.stat(root)).isDirectory()) {
    throw new Error(`Not a directory: ${folderPath}`);
  }

  const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
  const filePaths = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((filePath) => !filePath.startsWith(resolvedZipPath))
    .toSorted();

  const partPath = `${zipPath}.${crypto.randomUUID()}.part`;
  const output = createWriteStream(partPath);
  // Encrypted data does not compress, so entries are stored as is.
  const archive = new ZipArchive({ store: true, comment: FORMAT_COMMENT });

  try {
    let processed = 0;
    archive.on("entry", () => {
      processed++;
      logger(`Encrypt progress: ${Math.round((processed / filePaths.length) * 100)}%`);
    });

    const finished = new Promise<void>((resolve, reject) => {
      output.on("close", resolve);
      output.on("error", reject);
      archive.on("error", reject);
    });
    archive.pipe(output);

    for (const filePath of filePaths) {
      const entryName = path
        .relative(root, filePath)
        .split(path.sep)
        .map((segment) => encryptName(key, segment))
        .join("/");
      const encrypted = createEncryptStream(key, entryName);
      pipeline(createReadStream(filePath), encrypted).catch((error: Error) =>
        archive.destroy(error),
      );
      archive.append(encrypted, { name: entryName, date: ZIP_EPOCH });
    }

    await archive.finalize();
    await finished;
    await fs.rename(partPath, zipPath);
  } catch (error) {
    output.destroy();
    await fs.rm(partPath, { force: true });
    throw error;
  }

  return zipPath;
}

export async function unzipAndDecryptZip(
  cryptkey: string,
  zipPath: string,
  { logger = () => {}, outputPath }: MonozipOptions = {},
): Promise<string> {
  const key = parseKey(cryptkey);
  const outputDir = outputPath ?? `${removeExtension(zipPath)}-decrypted`;
  const root = path.resolve(outputDir);

  const zip = new StreamZip.async({ file: zipPath });
  const written: string[] = [];
  try {
    const isFormat2 = (await zip.comment) === FORMAT_COMMENT;
    const files = Object.values(await zip.entries()).filter((entry) => !entry.isDirectory);
    await fs.mkdir(root, { recursive: true });

    let processed = 0;
    for (const entry of files) {
      const segments = decryptEntryName(key, entry.name, isFormat2);
      const destPath = path.join(root, ...segments);
      if (!destPath.startsWith(root + path.sep)) {
        throw new Error(`Unsafe path in archive: ${entry.name}`);
      }

      await fs.mkdir(path.dirname(destPath), { recursive: true });
      const partPath = `${destPath}.${crypto.randomUUID()}.part`;
      written.push(partPath);
      try {
        await pipeline(
          await zip.stream(entry.name),
          isFormat2 ? createDecryptStream(key, entry.name) : createLegacyDecryptStream(key),
          createWriteStream(partPath),
        );
        await fs.rename(partPath, destPath);
      } finally {
        written.pop();
      }
      written.push(destPath);

      processed++;
      logger(`Decrypt progress: ${Math.round((processed / files.length) * 100)}%`);
    }
  } catch (error) {
    await Promise.all(written.map((filePath) => fs.rm(filePath, { force: true })));
    throw error;
  } finally {
    await zip.close();
  }

  return outputDir;
}

function decryptEntryName(key: Buffer, entryName: string, isFormat2: boolean): string[] {
  const parts = entryName.split("/");
  const segments = parts.map((part, index) => {
    if (isFormat2) {
      return decryptName(key, part);
    }
    // Format 1 encrypts only the file name; folder names stay in clear text.
    return index === parts.length - 1 ? decryptLegacyName(key, part) : part;
  });
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /[/\\\0]/.test(segment)) {
      throw new Error(`${WRONG_KEY_MESSAGE}: unsafe path in archive`);
    }
  }
  return segments;
}

function removeExtension(filename: string): string {
  const parsed = path.parse(filename);
  return path.format({ dir: parsed.dir, name: parsed.name });
}
