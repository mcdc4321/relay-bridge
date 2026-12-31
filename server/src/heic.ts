import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_CACHE_ENTRIES = 250;
const inFlightTranscodes = new Map<string, Promise<{ filePath: string; mimeType: string }>>();

export function isHeicAsset(filePath: string, mimeType: string): boolean {
  const lowerMime = mimeType.toLowerCase();
  const lowerPath = filePath.toLowerCase();
  return (
    lowerMime === 'image/heic' ||
    lowerMime === 'image/heif' ||
    lowerPath.endsWith('.heic') ||
    lowerPath.endsWith('.heif')
  );
}

function pruneHeicCache(cacheDir: string): void {
  try {
    const entries = fs
      .readdirSync(cacheDir)
      .filter((name) => name.endsWith('.jpg'))
      .map((name) => {
        const full = path.join(cacheDir, name);
        const stat = fs.statSync(full);
        return { full, mtimeMs: stat.mtimeMs };
      });
    if (entries.length <= MAX_CACHE_ENTRIES) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toRemove = entries.slice(0, entries.length - MAX_CACHE_ENTRIES);
    for (const item of toRemove) {
      try {
        fs.unlinkSync(item.full);
      } catch {
        // Ignore individual deletion failure
      }
    }
  } catch {
    // Best-effort cache pruning
  }
}

/**
 * On macOS, transcodes iPhone HEIC/HEIF photos to JPEG via the built-in `sips`
 * utility so Chrome/Android renders them seamlessly without native codecs.
 * Uses atomic temp files, deduplicates concurrent transcodes, and bounds cache size.
 */
export async function maybeTranscodeHeic(
  filePath: string,
  mimeType: string,
  cacheDir: string
): Promise<{ filePath: string; mimeType: string }> {
  if (process.platform !== 'darwin' || !isHeicAsset(filePath, mimeType)) {
    return { filePath, mimeType };
  }

  let cacheKey: string;
  let cachedJpg: string;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const stat = fs.statSync(filePath);
    cacheKey = crypto
      .createHash('sha256')
      .update(`${filePath}:${stat.size}:${stat.mtimeMs}`)
      .digest('hex')
      .slice(0, 32);
    cachedJpg = path.join(cacheDir, `${cacheKey}.jpg`);
  } catch {
    return { filePath, mimeType };
  }

  if (fs.existsSync(cachedJpg)) {
    return { filePath: cachedJpg, mimeType: 'image/jpeg' };
  }

  const existing = inFlightTranscodes.get(cacheKey);
  if (existing) return existing;

  const job = (async (): Promise<{ filePath: string; mimeType: string }> => {
    const tmpJpg = path.join(
      cacheDir,
      `${cacheKey}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp.jpg`
    );
    try {
      await execFileAsync('sips', ['-s', 'format', 'jpeg', filePath, '--out', tmpJpg], {
        timeout: 15_000,
      });
      if (fs.existsSync(tmpJpg)) {
        fs.renameSync(tmpJpg, cachedJpg);
        pruneHeicCache(cacheDir);
        return { filePath: cachedJpg, mimeType: 'image/jpeg' };
      }
    } catch {
      try {
        if (fs.existsSync(tmpJpg)) fs.unlinkSync(tmpJpg);
      } catch {
        // ignore
      }
    }
    return { filePath, mimeType };
  })().finally(() => {
    inFlightTranscodes.delete(cacheKey);
  });

  inFlightTranscodes.set(cacheKey, job);
  return job;
}
