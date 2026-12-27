/**
 * Pack `hana-plugin-team-workflow` into a distributable zip.
 *
 * Zero npm dependencies: builds a store-only ZIP with `node:zlib.crc32`. The
 * archive contains runtime code, skills, agents, README and test fixtures, and
 * excludes node_modules, test/results, dist, the local-only release record
 * (RELEASE.local.md) and any machine-specific state.
 *
 * Run:  node scripts/pack.mjs
 */

import { writeFileSync, readFileSync, mkdirSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(__dirname, '..');
const distDir = join(pluginDir, 'dist');
const manifest = JSON.parse(readFileSync(join(pluginDir, 'manifest.json'), 'utf8'));
const version = typeof manifest.version === 'string' ? manifest.version.trim() : '';
if (!/^[0-9A-Za-z._-]+$/.test(version)) {
  throw new Error(`pack.mjs: manifest.json version is missing or invalid: ${JSON.stringify(manifest.version)}`);
}
const outZip = join(distDir, `hana-plugin-team-workflow-${version}.zip`);

const EXCLUDE_DIRS = new Set(['node_modules', 'dist', 'results', '.git', '.smoke-data', '.smoke-ws']);
const EXCLUDE_FILES = new Set(['RELEASE.local.md']);

function listFiles(dir, base) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.') && name !== '.gitignore') continue;
    const full = join(dir, name);
    const rel = relative(base, full).split('\\').join('/');
    if (EXCLUDE_FILES.has(rel)) continue;
    if (statSync(full).isDirectory()) {
      if (EXCLUDE_DIRS.has(name)) continue;
      out.push(...listFiles(full, base));
    } else {
      out.push({ full, rel });
    }
  }
  return out;
}

function dosDateTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

function u16(v) { const b = Buffer.alloc(2); b.writeUInt16LE(v & 0xffff, 0); return b; }
function u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b; }

function buildZip(files) {
  const chunks = [];
  const central = [];
  for (const { full, rel } of files) {
    const data = readFileSync(full);
    const name = Buffer.from(rel, 'utf8');
    const crc = crc32(data);
    const { time, day } = dosDateTime(new Date());
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);       // version needed
    local.writeUInt16LE(0, 6);        // flags
    local.writeUInt16LE(0, 8);        // method: store
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const offset = Buffer.concat(chunks).length;
    chunks.push(local, name, data);

    const cent = Buffer.alloc(46);
    cent.writeUInt32LE(0x02014b50, 0);
    cent.writeUInt16LE(20, 4);        // version made by
    cent.writeUInt16LE(20, 6);        // version needed
    cent.writeUInt16LE(0, 8);
    cent.writeUInt16LE(0, 10);        // method
    cent.writeUInt16LE(time, 12);
    cent.writeUInt16LE(day, 14);
    cent.writeUInt32LE(crc >>> 0, 16);
    cent.writeUInt32LE(data.length, 20);
    cent.writeUInt32LE(data.length, 24);
    cent.writeUInt16LE(name.length, 28);
    cent.writeUInt16LE(0, 30);
    cent.writeUInt16LE(0, 32);
    cent.writeUInt16LE(0, 34);
    cent.writeUInt32LE(0, 38);        // external attrs
    cent.writeUInt32LE(offset, 42);
    central.push(cent, name);
  }
  const centralBuffer = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(Buffer.concat(chunks).length, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuffer, eocd]);
}

export function pack() {
  const files = listFiles(pluginDir, pluginDir);
  const buffer = buildZip(files);
  mkdirSync(distDir, { recursive: true });
  writeFileSync(outZip, buffer);
  return { outZip, fileCount: files.length, bytes: buffer.length };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = pack();
  process.stdout.write(`wrote ${result.outZip} (${result.fileCount} files, ${result.bytes} bytes)\n`);
}
