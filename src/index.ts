import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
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
  const zipPath = outputPath ?? defaultZipPath(folderPath, root);
  const resolvedZipPath = path.resolve(zipPath);
  const partPath = `${zipPath}.${crypto.randomUUID()}.part`;
  const resolvedPartPath = path.resolve(partPath);

  if (!(await fs.stat(root)).isDirectory()) {
    throw new Error(`Not a directory: ${folderPath}`);
  }

  const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
  const unsortedPaths: string[] = [];
  for (const entry of entries) {
    const filePath = path.join(entry.parentPath, entry.name);
    if (entry.isFile()) {
      if (filePath !== resolvedZipPath && filePath !== resolvedPartPath) {
        unsortedPaths.push(filePath);
      }
    } else if (!entry.isDirectory()) {
      logger(`Skipped, not a regular file: ${path.relative(root, filePath)}`);
    }
  }
  const filePaths = unsortedPaths.toSorted();

  const output = createWriteStream(partPath);
  // Encrypted data does not compress, so entries are stored as is.
  const archive = new ZipArchive({ store: true, comment: FORMAT_COMMENT });

  try {
    let processed = 0;

    // Rejects on the first failure of the archive or of the file. The catch below handles it.
    const failure = new Promise<never>((_resolve, reject) => {
      output.on("error", reject);
      archive.on("error", reject);
    });
    failure.catch(() => {});
    const closed = new Promise<void>((resolve) => output.on("close", resolve));
    archive.pipe(output);

    // One entry at a time: archiver reads a stream as soon as it gets it, so appending
    // every file at once would open every file at once.
    for (const filePath of filePaths) {
      const entryName = path
        .relative(root, filePath)
        .split(path.sep)
        .map((segment) => encryptName(key, segment))
        .join("/");
      const entryDone = new Promise<void>((resolve) => archive.once("entry", () => resolve()));
      const source = encryptedFileStream(key, filePath, entryName);
      const sourceFailure = new Promise<never>((_resolve, reject) => source.once("error", reject));
      sourceFailure.catch(() => {});
      archive.append(source, { name: entryName, date: ZIP_EPOCH });
      await Promise.race([entryDone, failure, sourceFailure]);
      processed++;
      logger(`Encrypt progress: ${Math.round((processed / filePaths.length) * 100)}%`);
    }

    const finalized = archive.finalize();
    finalized.catch(() => {});
    await Promise.race([Promise.all([finalized, closed]), failure]);
    await fs.rename(partPath, zipPath);
  } catch (error) {
    archive.abort();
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

    // Check every destination before writing: an existing file is never replaced.
    const plan = [];
    const plannedPaths = new Set<string>();
    for (const entry of files) {
      const destPath = path.join(root, ...decryptEntryName(key, entry.name, isFormat2));
      if (!destPath.startsWith(root + path.sep)) {
        throw new Error(`Unsafe path in archive: ${entry.name}`);
      }
      if (plannedPaths.has(destPath) || (await exists(destPath))) {
        throw new Error(`Refusing to overwrite an existing file: ${destPath}`);
      }
      plannedPaths.add(destPath);
      plan.push({ entry, destPath });
    }

    let processed = 0;
    for (const { entry, destPath } of plan) {
      await fs.mkdir(path.dirname(destPath), { recursive: true });
      const partPath = `${destPath}.${crypto.randomUUID()}.part`;
      try {
        await pipeline(
          await zip.stream(entry.name),
          isFormat2 ? createDecryptStream(key, entry.name) : createLegacyDecryptStream(key),
          createWriteStream(partPath),
        );
        await fs.rename(partPath, destPath);
      } catch (error) {
        await fs.rm(partPath, { force: true });
        throw error;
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

function encryptedFileStream(key: Buffer, filePath: string, entryName: string): Readable {
  return Readable.from(
    (async function* () {
      const encrypted = createEncryptStream(key, entryName);
      const source = createReadStream(filePath);
      source.on("error", (error) => encrypted.destroy(error));
      source.pipe(encrypted);
      yield* encrypted;
    })(),
    { objectMode: false },
  );
}

function defaultZipPath(folderPath: string, root: string): string {
  const trimmed = folderPath.replace(/[\\/]+$/, "");
  if (["", ".", ".."].includes(path.basename(trimmed))) {
    return path.join(path.dirname(root), `${path.basename(root)}.zip`);
  }
  return `${trimmed}.zip`;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return true;
  } catch {
    return false;
  }
}
