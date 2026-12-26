#!/usr/bin/env node
/**
 * Vendors the pinned Windows Node runtime for the bundled sidecar.
 *
 * Downloads the official archive, verifies its sha256 against the recorded
 * manifest (if one exists), extracts `node.exe` next to the sidecar resources,
 * and writes `vendor/node-runtime.json` with version, URL and digest.
 *
 * This is a development/CI step. Nothing is downloaded at app runtime, and the
 * installed app runs the extracted node.exe from its resource directory.
 *
 * Usage:
 *   node scripts/fetch-node.mjs            download, verify, extract
 *   node scripts/fetch-node.mjs --use-cache use an existing archive in vendor/
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';

const NODE_VERSION = process.env.MELDOVA_NODE_VERSION ?? '22.22.1';
const here = path.dirname(fileURLToPath(import.meta.url));
const vendor = path.resolve(here, '..', '..', 'desktop', 'src-tauri', 'vendor');
const nodeDir = path.join(vendor, 'node');
const archiveName = `node-v${NODE_VERSION}-win-x64.zip`;
const url = `https://nodejs.org/dist/v${NODE_VERSION}/${archiveName}`;
const manifestPath = path.join(vendor, 'node-runtime.json');

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function sha256(file) {
  const hash = createHash('sha256');
  hash.update(await readFile(file));
  return hash.digest('hex');
}

/** Extract a single member from a zip using PowerShell's built-in Expand-Archive. */
async function extractNodeExe(archivePath) {
  await rm(nodeDir, { recursive: true, force: true });
  await mkdir(nodeDir, { recursive: true });
  const inner = `node-v${NODE_VERSION}-win-x64/node.exe`;
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::OpenRead(${JSON.stringify(archivePath)})
    try {
      $entry = $zip.Entries | Where-Object { $_.FullName -eq ${JSON.stringify(inner)} }
      if (-not $entry) { throw "node.exe not found in archive" }
      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, ${JSON.stringify(path.join(nodeDir, 'node.exe'))}, $true)
    } finally { $zip.Dispose() }
  `;
  await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`extract failed (${code})`))));
  });
}

async function main() {
  await mkdir(vendor, { recursive: true });
  const archivePath = path.join(vendor, archiveName);
  const target = path.join(nodeDir, 'node.exe');

  // Already extracted at the right version: nothing to do.
  if (await exists(target)) {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8').catch(() => '{}'));
    if (manifest.nodeVersion === NODE_VERSION) {
      console.log(`node v${NODE_VERSION} already vendored at ${target}`);
      return;
    }
  }

  let digest;
  if (process.argv.includes('--use-cache') && (await exists(archivePath))) {
    digest = await sha256(archivePath);
    console.log(`using cached archive (sha256=${digest})`);
  } else {
    console.log(`downloading ${url}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download failed: ${res.status} ${res.statusText}`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(archivePath));
    digest = await sha256(archivePath);
    console.log(`downloaded sha256=${digest}`);
  }

  // Refuse a tampered or truncated archive if a digest was recorded before.
  try {
    const previous = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (previous?.nodeVersion === NODE_VERSION && previous.sha256 && previous.sha256 !== digest) {
      throw new Error(`checksum mismatch for ${archiveName}: expected ${previous.sha256}, got ${digest}`);
    }
  } catch (err) {
    if (String(err.message).startsWith('checksum mismatch')) throw err;
    // No readable manifest yet: first run.
  }

  await extractNodeExe(archivePath);
  const size = (await readFile(target)).length;
  console.log(`extracted node.exe (${Math.round(size / 1024)} KiB)`);

  await writeFile(
    manifestPath,
    JSON.stringify({ nodeVersion: NODE_VERSION, archive: archiveName, sha256: digest, url }, null, 2) + '\n',
  );
  console.log(`wrote ${manifestPath}`);
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exitCode = 1;
});
