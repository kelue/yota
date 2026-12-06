// Builds the Lambda artifact: the Lambda Host and everything it imports bundled into one ES
// module, `index.mjs`, zipped as `build/yota-lambda.zip`. Lambda runs it with the handler
// `index.handler`. The zip is reproducible: the same source gives the same bytes.
//
//   node scripts/build.ts [--out-dir <dir>]

import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { crc32, deflateRawSync } from "node:zlib";
import { build } from "esbuild";

const { values } = parseArgs({ options: { "out-dir": { type: "string" } } });
const packageDir = resolve(import.meta.dirname, "..");
const outDir = resolve(values["out-dir"] ?? join(packageDir, "build"));

const result = await build({
  entryPoints: [join(packageDir, "src/index.ts")],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  write: false,
  logLevel: "warning",
});
const [bundle] = result.outputFiles;
if (!bundle) throw new Error("esbuild produced no output");

await mkdir(outDir, { recursive: true });
const zipPath = join(outDir, "yota-lambda.zip");
await writeFile(zipPath, zip([{ name: "index.mjs", data: bundle.contents }]));
process.stdout.write(`Built ${zipPath} (index.mjs, ${bundle.contents.length} bytes)\n`);

/**
 * A zip of regular files, deflated, each readable by everyone (Lambda can't load a file it
 * can't read), all dated 1980-01-01 so builds are byte-for-byte reproducible.
 */
function zip(files: Array<{ name: string; data: Uint8Array }>): Buffer {
  const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
  const UTF8_NAMES = 0x0800;
  const DEFLATE = 8;
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const compressed = deflateRawSync(file.data, { level: 9 });
    const crc = crc32(file.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed: 2.0
    local.writeUInt16LE(UTF8_NAMES, 6);
    local.writeUInt16LE(DEFLATE, 8);
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra field length
    parts.push(local, name, compressed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, 2.0
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(UTF8_NAMES, 8);
    entry.writeUInt16LE(DEFLATE, 10);
    entry.writeUInt16LE(0, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(file.data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    // Extra field, comment, disk number and internal attributes stay 0.
    entry.writeUInt32LE((0o100644 << 16) >>> 0, 38); // a regular file, rw-r--r--
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);

    offset += local.length + name.length + compressed.length;
  }
  const centralSize = central.reduce((size, part) => size + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}
