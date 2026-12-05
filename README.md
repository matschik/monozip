# Monozip 📦🔑

Utility library providing encrypt/compress and decompress/decrypt using **AES-256-GCM** 🔐.

With a simple API, you can easily zip and encrypt a directory and later unzip and decrypt it.

## Features 🚀

- Generate encryption keys 🔑
- Authenticated encryption: a wrong key or a modified file is rejected, and the partial output is removed
- File and folder names are encrypted too
- Archives made by monozip 1.x (AES-256-CBC) can still be decrypted
- Encrypt and zip folders 📁➡️🔒📦
- Unzip and decrypt an encrypted zip folder 📦➡️📂🔓

## CLI Usage 💻

Monozip can be used directly from the command line. The general structure of a command is:

```bash
monozip [command] [options]
```

### Installation 💾

To use the cli, install globally with npm:

```bash
npm install -g monozip
```

### Usage 📖

**To encrypt and zip a folder:**

You can specify an encryption key (64 hexadecimal characters) and an output path using the `-k, --key` and `-o, --output` options respectively. If not specified, a key will be generated automatically, and the output file will be saved in the current directory.

```bash
monozip encrypt ./path/to/folder
```

After running this command, it will print out the encryption key used (keep it safe, you will need it to decrypt 🔐), and the path to the zipped file.

**To unzip and decrypt an encrypted zip file:**

You need to provide the encryption key and the path to the zipped file. You can also specify an output path using the `-o` option. If not specified, the file will be unzipped in the current directory.

```bash
monozip decrypt your-key ./path/to/file.zip
```

After running this command, it will print out the path to the unzipped and decrypted files.

## Programmatic Usage 💡

### Installation 💾

Install the library using npm:

```bash
npm install monozip
```

### Encryption and Compression 🔐📦

To encrypt and zip a folder, you can use the `generateKey` and `encryptAndZipFolder` functions. Here is an example:

```javascript
import { generateKey, encryptAndZipFolder } from "monozip";

const folderPath = "downloads/myphotos";

// Generate a new encryption key
const secretKey = generateKey();

// Encrypt and zip the folder
await encryptAndZipFolder(secretKey, folderPath);

console.info(`Encrypted with key ${secretKey} and zipped folder ${folderPath}`);
// Encrypted with key e96c9074fa... and zipped folder downloads/myphotos.zip. Keep the key safe!
```

### Decompression and Decryption 📂🔓

To unzip and decrypt a previously encrypted and zipped file, you can use the `unzipAndDecryptZip` function. Here is an example:

```javascript
import { generateKey, unzipAndDecryptZip } from "monozip";

// Assume the encryption key is known
const secretKey = "my-secret-key";

// Unzip and decrypt the zipped file
const zipPath = "downloads/myphotos.zip";
const outputPath = await unzipAndDecryptZip(secretKey, zipPath, {
  outputPath: "downloads/myphotos-decrypted",
});

console.info(`Unzipped and decrypted ${outputPath}`);
// Unzipped and decrypted downloads/myphotos-decrypted
```

## Testing 🧪

The project uses [Vitest](https://github.com/vitest-dev/vitest) for testing.

```bash
pnpm install
pnpm test      # tests only
pnpm verify    # format, lint, types, knip, build and tests, as in CI
```

Node 22.12 or later is required. Development uses Node 26 (`.node-version`).

## Archive format 🧬

Version 2 archives carry the zip comment `monozip:2`. Each path segment is encrypted with AES-256-GCM and written as base64url. Each file is stored as `IV (12 bytes) + ciphertext + tag (16 bytes)`, and its encrypted path is authenticated with it, so a file cannot be moved to another name. Archives without the comment use the 1.x format (AES-256-CBC, hex file names), which is decrypt-only.

Not covered: the number of files, their sizes, the removal of a whole file from the archive and the `monozip:2` comment itself. Archives from 1.x are not authenticated: a wrong key or a modified file can go unnoticed.

Symbolic links and special files are skipped (the logger reports them). Decryption never replaces an existing file: it stops before writing anything. Encryption replaces an existing zip at the output path, as 1.x did. One key should stay under about 2^32 files and folder names.

## Upgrading from 1.x ⬆️

- Archives created by 2.x cannot be read by 1.x. Archives from 1.x are still read by 2.x.
- Keys must be 64 hexadecimal characters, as `generateKey()` returns.
- Hidden files (names starting with a dot) are now included.
- The package is ESM only and ships TypeScript types.

## Contributing 🤝

We welcome contributions! Please see [here](./CONTRIBUTING.md) for details on how to contribute.

## License 📄

This project is open source, licensed under the MIT License. See [LICENSE](./LICENSE) for details.
