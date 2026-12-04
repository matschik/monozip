#!/usr/bin/env node
import { Command } from "commander";

import { encryptAndZipFolder, generateKey, unzipAndDecryptZip } from "./index.ts";

const program = new Command().name("monozip").description("Compress, encrypt, and decrypt folders");

program
  .command("encrypt <dir>")
  .description("encrypt and zip a directory")
  .option("-k, --key <key>", "64 hexadecimal characters; generated when omitted")
  .option("-o, --output <path>", "path of the zip file")
  .action(async (dir: string, options: { key?: string; output?: string }) => {
    const key = options.key ?? generateKey();
    const outputPath = await encryptAndZipFolder(key, dir, {
      outputPath: options.output,
      logger: console.info,
    });
    console.info("Encrypted with key:", key);
    console.info("Zipped folder:", outputPath);
    console.info("Keep the secret key safe");
  });

program
  .command("decrypt <key> <zipPath>")
  .description("unzip and decrypt a zip file")
  .option("-o, --output <path>", "folder for the decrypted files")
  .action(async (key: string, zipPath: string, options: { output?: string }) => {
    const outputPath = await unzipAndDecryptZip(key, zipPath, {
      outputPath: options.output,
      logger: console.info,
    });
    console.info(`Unzipped and decrypted: ${outputPath}`);
  });

try {
  await program.parseAsync(process.argv);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
