import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ZipArchive } from "archiver";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createEncryptStream, encryptName } from "../src/crypto.ts";
import { encryptAndZipFolder, generateKey, unzipAndDecryptZip } from "../src/index.ts";

const run = promisify(execFile);
const fixtures = path.join(import.meta.dirname, "fixtures");
const mediasPath = path.join(fixtures, "medias");
const cliPath = path.join(import.meta.dirname, "../src/cli.ts");

const node = (...args: string[]) =>
  run(process.execPath, ["--experimental-strip-types", "--no-warnings", cliPath, ...args]);

let workDir: string;

beforeAll(async () => {
  workDir = await fs.mkdtemp(path.join(os.tmpdir(), "monozip-"));
});

afterAll(async () => {
  await fs.rm(workDir, { recursive: true, force: true });
});

async function listFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .toSorted();
}

describe("round trip", () => {
  it("encrypts then decrypts the media fixtures byte for byte", async () => {
    const key = generateKey();
    const zipPath = path.join(workDir, "medias.zip");
    expect(await encryptAndZipFolder(key, mediasPath, { outputPath: zipPath })).toBe(zipPath);

    const outputDir = path.join(workDir, "medias-out");
    expect(await unzipAndDecryptZip(key, zipPath, { outputPath: outputDir })).toBe(outputDir);

    expect(await listFiles(outputDir)).toEqual(["hello.txt", "seoul.mp4"]);
    expect(await fs.readFile(path.join(outputDir, "hello.txt"), "utf8")).toBe("hello");
    expect(await fs.readFile(path.join(outputDir, "seoul.mp4"))).toEqual(
      await fs.readFile(path.join(mediasPath, "seoul.mp4")),
    );
  });

  it("keeps nested folders, hidden files, empty files and unicode names", async () => {
    const key = generateKey();
    const source = path.join(workDir, "tree");
    await fs.mkdir(path.join(source, "a", "b"), { recursive: true });
    await fs.writeFile(path.join(source, ".hidden"), "secret");
    await fs.writeFile(path.join(source, "empty.txt"), "");
    await fs.writeFile(path.join(source, "a", "b", "été 日本.txt"), "unicode");

    const zipPath = await encryptAndZipFolder(key, `${source}/`);
    expect(zipPath).toBe(`${source}.zip`);

    const outputDir = await unzipAndDecryptZip(key, zipPath);
    expect(outputDir).toBe(`${source}-decrypted`);
    expect(await listFiles(outputDir)).toEqual([".hidden", "a/b/été 日本.txt", "empty.txt"]);
    expect(await fs.readFile(path.join(outputDir, ".hidden"), "utf8")).toBe("secret");
  });

  it("reports progress through the logger", async () => {
    const messages: string[] = [];
    const zipPath = path.join(workDir, "progress.zip");
    await encryptAndZipFolder(generateKey(), mediasPath, {
      outputPath: zipPath,
      logger: (message) => messages.push(message),
    });
    expect(messages.at(-1)).toBe("Encrypt progress: 100%");
  });

  it("handles more files than the open file limit", async () => {
    const key = generateKey();
    const source = path.join(workDir, "many");
    await fs.mkdir(source);
    await Promise.all(
      Array.from({ length: 2500 }, (_, index) =>
        fs.writeFile(path.join(source, `f${index}.txt`), `${index}`),
      ),
    );
    const zipPath = await encryptAndZipFolder(key, source);
    const outputDir = await unzipAndDecryptZip(key, zipPath);
    expect(await listFiles(outputDir)).toHaveLength(2500);
  }, 60_000);

  it("hides file and folder names in the archive", async () => {
    const zipPath = path.join(workDir, "medias.zip");
    const raw = await fs.readFile(zipPath, "latin1");
    expect(raw).not.toContain("seoul");
    expect(raw).not.toContain("hello.txt");
  });
});

describe("failures", () => {
  it("rejects a key that is not 64 hexadecimal characters", async () => {
    await expect(encryptAndZipFolder("nope", mediasPath)).rejects.toThrow(
      /64 hexadecimal characters/,
    );
    await expect(unzipAndDecryptZip("nope", "missing.zip")).rejects.toThrow(
      /64 hexadecimal characters/,
    );
  });

  it("rejects the wrong key and writes nothing", async () => {
    const zipPath = path.join(workDir, "wrong-key.zip");
    await encryptAndZipFolder(generateKey(), mediasPath, { outputPath: zipPath });
    const outputDir = path.join(workDir, "wrong-key-out");
    await expect(
      unzipAndDecryptZip(generateKey(), zipPath, { outputPath: outputDir }),
    ).rejects.toThrow("Wrong key or corrupted archive");
    expect(await listFiles(outputDir)).toEqual([]);
  });

  it("rejects a modified archive", async () => {
    const key = generateKey();
    const zipPath = path.join(workDir, "tampered.zip");
    await encryptAndZipFolder(key, path.join(mediasPath), { outputPath: zipPath });
    const bytes = await fs.readFile(zipPath);
    bytes[Math.floor(bytes.length / 2)]! ^= 0xff;
    await fs.writeFile(zipPath, bytes);
    const outputDir = path.join(workDir, "tampered-out");
    await expect(
      unzipAndDecryptZip(key, zipPath, { outputPath: outputDir }),
    ).rejects.toBeInstanceOf(Error);
    // No unverified plaintext stays on disk, not even a partial file.
    expect(await listFiles(outputDir)).toEqual([]);
  });

  it("never replaces an existing file", async () => {
    const key = generateKey();
    const zipPath = path.join(workDir, "existing.zip");
    await encryptAndZipFolder(key, mediasPath, { outputPath: zipPath });
    const outputDir = path.join(workDir, "existing-out");
    await fs.mkdir(outputDir);
    await fs.writeFile(path.join(outputDir, "hello.txt"), "USER DATA");

    await expect(unzipAndDecryptZip(key, zipPath, { outputPath: outputDir })).rejects.toThrow(
      /Refusing to overwrite/,
    );
    expect(await listFiles(outputDir)).toEqual(["hello.txt"]);
    expect(await fs.readFile(path.join(outputDir, "hello.txt"), "utf8")).toBe("USER DATA");
  });

  it("rejects and removes the partial zip when a file disappears", async () => {
    const source = path.join(workDir, "vanishing");
    await fs.mkdir(source);
    for (const name of ["a", "b", "c"]) {
      await fs.writeFile(path.join(source, name), name);
    }
    const zipPath = path.join(workDir, "vanishing.zip");
    await expect(
      encryptAndZipFolder(generateKey(), source, {
        outputPath: zipPath,
        logger: () => void fs.rm(path.join(source, "c"), { force: true }),
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.readdir(workDir)).filter((name) => name.startsWith("vanishing.zip"))).toEqual(
      [],
    );
  });

  it("refuses an entry that would leave the output folder", async () => {
    const key = generateKey();
    const keyBuffer = Buffer.from(key, "hex");
    const entryName = `${encryptName(keyBuffer, "..")}/${encryptName(keyBuffer, "evil.txt")}`;
    const zipPath = path.join(workDir, "slip.zip");

    const archive = new ZipArchive({ store: true, comment: "monozip:2" });
    const done = fs.open(zipPath, "w").then(async (handle) => {
      const output = handle.createWriteStream();
      archive.pipe(output);
      await new Promise((resolve) => output.on("close", resolve));
    });
    const content = createEncryptStream(keyBuffer, entryName);
    content.end("pwned");
    archive.append(content, { name: entryName });
    await archive.finalize();
    await done;

    const outputDir = path.join(workDir, "slip-out", "inner");
    await expect(unzipAndDecryptZip(key, zipPath, { outputPath: outputDir })).rejects.toThrow(
      /unsafe path/,
    );
    await expect(fs.access(path.join(workDir, "slip-out", "evil.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("archives from monozip 1.x", () => {
  it("still decrypts the AES-256-CBC format", async () => {
    const key = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    const outputDir = path.join(workDir, "legacy-out");
    await unzipAndDecryptZip(key, path.join(fixtures, "legacy-v1.zip"), { outputPath: outputDir });
    expect(await listFiles(outputDir)).toEqual(["hello.txt", "nested/deep.txt"]);
    expect(await fs.readFile(path.join(outputDir, "hello.txt"), "utf8")).toBe("hello legacy");
    expect(await fs.readFile(path.join(outputDir, "nested/deep.txt"), "utf8")).toBe("deep");
  });
});

describe("command line", () => {
  it("encrypts with the given key and output, then decrypts", async () => {
    const key = generateKey();
    const zipPath = path.join(workDir, "cli.zip");
    const encrypted = await node("encrypt", mediasPath, "-k", key, "-o", zipPath);
    expect(encrypted.stdout).toContain(`Encrypted with key: ${key}`);
    expect(encrypted.stdout).toContain(`Zipped folder: ${zipPath}`);

    const outputDir = path.join(workDir, "cli-out");
    await node("decrypt", key, zipPath, "-o", outputDir);
    expect(await fs.readFile(path.join(outputDir, "hello.txt"), "utf8")).toBe("hello");
  });

  it("works from the built package", async () => {
    const key = generateKey();
    const zipPath = path.join(workDir, "built.zip");
    const { stdout } = await run(process.execPath, [
      path.join(import.meta.dirname, "../dist/cli.js"),
      "encrypt",
      mediasPath,
      "-k",
      key,
      "-o",
      zipPath,
    ]);
    expect(stdout).toContain(`Zipped folder: ${zipPath}`);
  });

  it("exits with an error for a bad key", async () => {
    await expect(
      node("decrypt", "nope", path.join(fixtures, "legacy-v1.zip")),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("64 hexadecimal characters"),
    });
  });
});
