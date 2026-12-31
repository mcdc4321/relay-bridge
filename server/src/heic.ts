import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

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

/**
 * On macOS, transcodes iPhone HEIC/HEIF photos to JPEG via the built-in `sips`
 * utility so Chrome on Pixel renders them seamlessly without native codecs.
 */
export async function maybeTranscodeHeic(
  filePath: string,
  mimeType: string,
  cacheDir: string
): Promise<{ filePath: string; mimeType: string }> {
  if (process.platform !== 'darwin' || !isHeicAsset(filePath, mimeType)) {
    return { filePath, mimeType };
  }

  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const stat = fs.statSync(filePath);
    const cacheKey = crypto
      .createHash('sha256')
      .update(`${filePath}:${stat.size}:${stat.mtimeMs}`)
      .digest('hex')
      .slice(0, 32);
    const cachedJpg = path.join(cacheDir, `${cacheKey}.jpg`);

    if (!fs.existsSync(cachedJpg)) {
      await execFileAsync('sips', ['-s', 'format', 'jpeg', filePath, '--out', cachedJpg], {
        timeout: 15_000,
      });
    }

    if (fs.existsSync(cachedJpg)) {
      return { filePath: cachedJpg, mimeType: 'image/jpeg' };
    }
  } catch {
    // Fall back to original file if sips is unavailable or fails
  }

  return { filePath, mimeType };
}
