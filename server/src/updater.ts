import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { ConfigStore } from './config.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_UPDATE_REPO = 'mcdc4321/relay-bridge';

export interface ReleaseManifest {
  schemaVersion: number;
  tag: string;
  bridgeVersion: string;
  bridgeTarballName: string;
  bridgeTarballSha256: string;
  apkVersionCode: number;
  apkVersionName: string;
  apkFilename: string;
  apkSha256: string;
  releaseNotes: string;
  publishedAt: string;
}

export interface AppUpdateStatus {
  bridgeVersion: string;
  latestBridgeVersion: string;
  bridgeUpdateAvailable: boolean;
  bridgeUpdating: boolean;
  autoUpdateEnabled: boolean;
  updateRepo: string;
  lastCheckedAt: number | null;
  lastError: string | null;
  apk: {
    versionCode: number;
    versionName: string;
    sha256: string;
    sizeBytes: number;
    releaseNotes: string;
    downloadUrl: string;
    ready: boolean;
  } | null;
}

export interface AutoUpdaterOptions {
  projectRoot: string;
  configDir: string;
  currentBridgeVersion: string;
  configStore: ConfigStore;
  mode: 'macos-live' | 'demo';
  releaseApiUrlOverride?: string;
  allowBridgeSelfUpdate?: boolean;
  checkIntervalMs?: number;
  onAppUpdateAvailable?: (manifest: ReleaseManifest) => void;
  onBeforeRestart?: () => Promise<void> | void;
}

interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

interface GitHubReleasePayload {
  tag_name?: string;
  body?: string;
  published_at?: string;
  assets?: GitHubReleaseAsset[];
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string): [number, number, number] => {
    const clean = v.trim().replace(/^v/i, '').split('-')[0];
    const parts = clean.split('.').map((p) => {
      const n = Number.parseInt(p, 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    });
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
  };
  const [aMaj, aMin, aPat] = parse(a);
  const [bMaj, bMin, bPat] = parse(b);
  if (aMaj !== bMaj) return aMaj > bMaj ? 1 : -1;
  if (aMin !== bMin) return aMin > bMin ? 1 : -1;
  if (aPat !== bPat) return aPat > bPat ? 1 : -1;
  return 0;
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    stream.on('error', reject);
  });
}

export function readProjectVersion(projectRoot: string): string {
  try {
    const raw = fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version?.trim() || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function readDependenciesMap(pkgJsonPath: string): Record<string, string> {
  try {
    const raw = fs.readFileSync(pkgJsonPath, 'utf8');
    const parsed = JSON.parse(raw) as { dependencies?: Record<string, string> };
    return parsed.dependencies && typeof parsed.dependencies === 'object'
      ? parsed.dependencies
      : {};
  } catch {
    return {};
  }
}

function dependenciesChanged(oldPkgPath: string, newPkgPath: string): boolean {
  const oldDeps = readDependenciesMap(oldPkgPath);
  const newDeps = readDependenciesMap(newPkgPath);
  const oldKeys = Object.keys(oldDeps).sort();
  const newKeys = Object.keys(newDeps).sort();
  if (oldKeys.length !== newKeys.length) return true;
  for (let i = 0; i < oldKeys.length; i++) {
    if (oldKeys[i] !== newKeys[i]) return true;
    if (oldDeps[oldKeys[i]] !== newDeps[newKeys[i]]) return true;
  }
  return false;
}

function findExtractedRoot(stagingDir: string): string | null {
  if (fs.existsSync(path.join(stagingDir, 'package.json'))) {
    return stagingDir;
  }
  const entries = fs.readdirSync(stagingDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const candidate = path.join(stagingDir, entry.name);
      if (fs.existsSync(path.join(candidate, 'package.json'))) {
        return candidate;
      }
    }
  }
  return null;
}

export class AutoUpdater {
  public readonly updatesDir: string;
  public readonly manifestPath: string;
  public readonly apkPath: string;

  private cachedManifest: ReleaseManifest | null = null;
  private cachedEtag: string | null = null;
  private lastCheckedAt: number | null = null;
  private lastError: string | null = null;
  private bridgeUpdating = false;
  private inFlightCheck: Promise<AppUpdateStatus> | null = null;
  private initialTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: AutoUpdaterOptions) {
    this.updatesDir = path.join(opts.configDir, 'updates');
    this.manifestPath = path.join(this.updatesDir, 'latest-manifest.json');
    this.apkPath = path.join(this.updatesDir, 'Relay.apk');
    fs.mkdirSync(this.updatesDir, { recursive: true, mode: 0o700 });
    this.loadCachedManifest();
  }

  private loadCachedManifest(): void {
    if (!fs.existsSync(this.manifestPath)) return;
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.manifestPath, 'utf8')
      ) as Partial<ReleaseManifest>;
      if (parsed.bridgeVersion && parsed.apkVersionName) {
        this.cachedManifest = parsed as ReleaseManifest;
      }
    } catch {
      this.cachedManifest = null;
    }
  }

  private saveCachedManifest(manifest: ReleaseManifest): void {
    this.cachedManifest = manifest;
    const tmp = `${this.manifestPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.manifestPath);
  }

  public start(): void {
    const cfg = this.opts.configStore.get();
    if (!cfg.autoUpdateEnabled) return;
    if (this.opts.mode !== 'macos-live' && !this.opts.releaseApiUrlOverride) return;

    const intervalMs = this.opts.checkIntervalMs ?? 15 * 60 * 1000;
    this.initialTimer = setTimeout(() => {
      void this.checkNow({ applyBridgeUpdate: true });
    }, 20_000);
    this.initialTimer.unref?.();

    this.pollTimer = setInterval(() => {
      if (this.opts.configStore.get().autoUpdateEnabled) {
        void this.checkNow({ applyBridgeUpdate: true });
      }
    }, intervalMs);
    this.pollTimer.unref?.();
  }

  public stop(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  public getCachedApk(): {
    filePath: string;
    sha256: string;
    sizeBytes: number;
    filename: string;
  } | null {
    if (!this.cachedManifest || !fs.existsSync(this.apkPath)) return null;
    try {
      const stat = fs.statSync(this.apkPath);
      if (!stat.isFile() || stat.size < 1024) return null;
      return {
        filePath: this.apkPath,
        sha256: this.cachedManifest.apkSha256,
        sizeBytes: stat.size,
        filename: this.cachedManifest.apkFilename || 'Relay.apk',
      };
    } catch {
      return null;
    }
  }

  public getStatus(): AppUpdateStatus {
    const cfg = this.opts.configStore.get();
    const repo = process.env.RELAY_UPDATE_REPO?.trim() || cfg.updateRepo || DEFAULT_UPDATE_REPO;
    const latestBridge = this.cachedManifest?.bridgeVersion || this.opts.currentBridgeVersion;
    const bridgeUpdateAvailable =
      compareSemver(latestBridge, this.opts.currentBridgeVersion) > 0;
    const cachedApk = this.getCachedApk();

    return {
      bridgeVersion: this.opts.currentBridgeVersion,
      latestBridgeVersion: latestBridge,
      bridgeUpdateAvailable,
      bridgeUpdating: this.bridgeUpdating,
      autoUpdateEnabled: cfg.autoUpdateEnabled,
      updateRepo: repo,
      lastCheckedAt: this.lastCheckedAt,
      lastError: this.lastError,
      apk: this.cachedManifest
        ? {
            versionCode: this.cachedManifest.apkVersionCode,
            versionName: this.cachedManifest.apkVersionName,
            sha256: this.cachedManifest.apkSha256,
            sizeBytes: cachedApk?.sizeBytes ?? 0,
            releaseNotes: this.cachedManifest.releaseNotes || '',
            downloadUrl: '/api/app-update/download',
            ready: Boolean(cachedApk),
          }
        : null,
    };
  }

  public async checkNow(options?: {
    applyBridgeUpdate?: boolean;
    forceRefresh?: boolean;
  }): Promise<AppUpdateStatus> {
    if (this.inFlightCheck) {
      return this.inFlightCheck;
    }
    const run = this.performCheck(
      options?.applyBridgeUpdate ?? true,
      options?.forceRefresh ?? false
    ).finally(() => {
      this.inFlightCheck = null;
    });
    this.inFlightCheck = run;
    return run;
  }

  private getManifestUrl(): string {
    if (this.opts.releaseApiUrlOverride) return this.opts.releaseApiUrlOverride;
    const cfg = this.opts.configStore.get();
    const repo = process.env.RELAY_UPDATE_REPO?.trim() || cfg.updateRepo || DEFAULT_UPDATE_REPO;
    return `https://raw.githubusercontent.com/${repo}/releases/manifest.json`;
  }

  private async downloadToFile(url: string, destPath: string): Promise<void> {
    const res = await fetch(url, {
      headers: {
        'User-Agent': `RelayBridge/${this.opts.currentBridgeVersion}`,
        Accept: 'application/octet-stream',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok || !res.body) {
      throw new Error(`Download failed (HTTP ${res.status}) for ${url}`);
    }
    const tmpPath = `${destPath}.tmp-${Date.now()}`;
    try {
      const nodeStream = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream);
      await pipeline(nodeStream, fs.createWriteStream(tmpPath));
      fs.renameSync(tmpPath, destPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }

  private async performCheck(
    applyBridgeUpdate: boolean,
    forceRefresh: boolean
  ): Promise<AppUpdateStatus> {
    this.lastCheckedAt = Date.now();
    try {
      const baseManifestUrl = this.getManifestUrl();
      const requestUrl =
        forceRefresh && !this.opts.releaseApiUrlOverride
          ? `${baseManifestUrl}${baseManifestUrl.includes('?') ? '&' : '?'}cb=${Date.now()}`
          : baseManifestUrl;
      const headers: Record<string, string> = {
        'User-Agent': `RelayBridge/${this.opts.currentBridgeVersion}`,
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
      };
      if (!forceRefresh && this.cachedEtag && this.cachedManifest && fs.existsSync(this.apkPath)) {
        headers['If-None-Match'] = this.cachedEtag;
      }

      const feedRes = await fetch(requestUrl, {
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(20_000),
      });

      if (feedRes.status === 304 || feedRes.status === 404) {
        this.lastError = null;
        return this.getStatus();
      }
      if (!feedRes.ok) {
        throw new Error(`Update feed returned HTTP ${feedRes.status}`);
      }

      const etag = feedRes.headers.get('etag');
      const payload = (await feedRes.json()) as Record<string, unknown>;

      let manifest: ReleaseManifest;
      let apkDownloadUrl: string | null = null;
      let tarDownloadUrl: string | null = null;

      if (Array.isArray(payload.assets)) {
        // GitHub Releases API JSON format
        const assets = payload.assets as GitHubReleaseAsset[];
        const manifestAsset = assets.find((a) => a.name === 'manifest.json');
        if (!manifestAsset) {
          throw new Error('Latest GitHub release is missing manifest.json');
        }
        const manifestRes = await fetch(manifestAsset.browser_download_url, {
          headers: { 'User-Agent': `RelayBridge/${this.opts.currentBridgeVersion}` },
          redirect: 'follow',
          signal: AbortSignal.timeout(20_000),
        });
        if (!manifestRes.ok) {
          throw new Error(`Failed to fetch manifest.json (HTTP ${manifestRes.status})`);
        }
        manifest = (await manifestRes.json()) as ReleaseManifest;
        apkDownloadUrl =
          assets.find((a) => a.name === (manifest.apkFilename || 'Relay.apk'))
            ?.browser_download_url ?? null;
        tarDownloadUrl =
          assets.find((a) => a.name === (manifest.bridgeTarballName || 'relay-bridge.tar.gz'))
            ?.browser_download_url ?? null;
      } else {
        // Direct manifest.json hosted on releases branch (zero API rate limits)
        manifest = payload as unknown as ReleaseManifest;
        const explicitApkUrl =
          typeof payload.apkUrl === 'string' && payload.apkUrl.trim() ? payload.apkUrl.trim() : null;
        const explicitTarUrl =
          typeof payload.bridgeTarballUrl === 'string' && payload.bridgeTarballUrl.trim()
            ? payload.bridgeTarballUrl.trim()
            : null;
        const withShaBust = (rawUrl: string, sha?: string): string => {
          if (this.opts.releaseApiUrlOverride || !sha) return rawUrl;
          const u = new URL(rawUrl);
          if (!u.searchParams.has('sha')) {
            u.searchParams.set('sha', sha.trim().toLowerCase().slice(0, 12));
          }
          return u.toString();
        };
        apkDownloadUrl = withShaBust(
          explicitApkUrl ??
            new URL(encodeURIComponent(manifest.apkFilename || 'Relay.apk'), baseManifestUrl).toString(),
          manifest.apkSha256
        );
        tarDownloadUrl = withShaBust(
          explicitTarUrl ??
            new URL(
              encodeURIComponent(manifest.bridgeTarballName || 'relay-bridge.tar.gz'),
              baseManifestUrl
            ).toString(),
          manifest.bridgeTarballSha256
        );
      }

      if (!manifest.bridgeVersion || !manifest.apkVersionName || !manifest.apkVersionCode) {
        throw new Error('Invalid manifest.json format');
      }

      const prevApkVersionCode = this.cachedManifest?.apkVersionCode ?? 0;

      // 1. Download & verify latest Relay.apk so Pixel can 1-tap update over Tailscale
      if (apkDownloadUrl && manifest.apkSha256) {
        let needApkDownload = !fs.existsSync(this.apkPath);
        if (!needApkDownload) {
          const existingHash = await sha256File(this.apkPath);
          if (existingHash !== manifest.apkSha256.toLowerCase()) {
            needApkDownload = true;
          }
        }
        if (needApkDownload) {
          const stagedApk = path.join(this.updatesDir, 'Relay.apk.staged');
          await this.downloadToFile(apkDownloadUrl, stagedApk);
          const actualHash = await sha256File(stagedApk);
          if (actualHash !== manifest.apkSha256.toLowerCase()) {
            fs.unlinkSync(stagedApk);
            throw new Error('Downloaded Relay.apk failed SHA-256 verification');
          }
          fs.renameSync(stagedApk, this.apkPath);
        }
      }

      this.saveCachedManifest(manifest);
      if (etag) this.cachedEtag = etag;
      this.lastError = null;

      if (manifest.apkVersionCode > prevApkVersionCode && fs.existsSync(this.apkPath)) {
        this.opts.onAppUpdateAvailable?.(manifest);
      }

      // 2. Self-update the Mac bridge if a newer bridgeVersion was published
      const canSelfUpdate =
        applyBridgeUpdate &&
        this.opts.configStore.get().autoUpdateEnabled &&
        (this.opts.allowBridgeSelfUpdate ?? this.opts.mode === 'macos-live');

      if (
        canSelfUpdate &&
        !this.bridgeUpdating &&
        compareSemver(manifest.bridgeVersion, this.opts.currentBridgeVersion) > 0
      ) {
        if (tarDownloadUrl && manifest.bridgeTarballSha256) {
          await this.applyBridgeTarballUpdate(
            tarDownloadUrl,
            manifest.bridgeTarballSha256.toLowerCase(),
            manifest.bridgeVersion
          );
        }
      }

      return this.getStatus();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return this.getStatus();
    }
  }

  private async applyBridgeTarballUpdate(
    tarballUrl: string,
    expectedSha256: string,
    targetVersion: string
  ): Promise<void> {
    this.bridgeUpdating = true;
    const tarballPath = path.join(this.updatesDir, 'bridge-update.tar.gz');
    const stagingDir = path.join(this.updatesDir, 'staging');

    try {
      await this.downloadToFile(tarballUrl, tarballPath);
      const actualHash = await sha256File(tarballPath);
      if (actualHash !== expectedSha256) {
        throw new Error('Downloaded Mac bridge bundle failed SHA-256 verification');
      }

      // Defense-in-depth: validate tar entries contain no absolute paths or '..' traversal
      const { stdout: tarListing } = await execFileAsync('tar', ['-tzf', tarballPath], {
        timeout: 20_000,
      });
      for (const entry of String(tarListing ?? '').split(/\r?\n/)) {
        const clean = entry.trim();
        if (!clean) continue;
        if (clean.startsWith('/') || clean.split('/').includes('..')) {
          throw new Error(`Unsafe path in update archive: ${clean}`);
        }
      }

      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.mkdirSync(stagingDir, { recursive: true });
      await execFileAsync('tar', ['-xzf', tarballPath, '-C', stagingDir], { timeout: 60_000 });

      const extractedRoot = findExtractedRoot(stagingDir);
      if (!extractedRoot) {
        throw new Error('Update archive missing package.json');
      }
      if (!fs.existsSync(path.join(extractedRoot, 'dist', 'src', 'index.js'))) {
        throw new Error('Update archive missing compiled dist/src/index.js');
      }

      const oldPkgPath = path.join(this.opts.projectRoot, 'package.json');
      const newPkgPath = path.join(extractedRoot, 'package.json');
      const needNpmInstall = dependenciesChanged(oldPkgPath, newPkgPath);

      const dirTargets = ['dist', 'client', 'server', 'scripts'];
      for (const dir of dirTargets) {
        const src = path.join(extractedRoot, dir);
        if (!fs.existsSync(src)) continue;
        const dest = path.join(this.opts.projectRoot, dir);
        const backup = `${dest}.prev-update`;
        fs.rmSync(backup, { recursive: true, force: true });
        if (fs.existsSync(dest)) {
          fs.renameSync(dest, backup);
        }
        try {
          fs.cpSync(src, dest, { recursive: true });
          fs.rmSync(backup, { recursive: true, force: true });
        } catch (err) {
          fs.rmSync(dest, { recursive: true, force: true });
          if (fs.existsSync(backup)) fs.renameSync(backup, dest);
          throw err;
        }
      }

      const fileTargets = ['package.json', 'package-lock.json', 'tsconfig.json', 'README.md'];
      for (const file of fileTargets) {
        const src = path.join(extractedRoot, file);
        if (!fs.existsSync(src)) continue;
        fs.copyFileSync(src, path.join(this.opts.projectRoot, file));
      }

      // Restore executable permissions on helper scripts
      const scriptsDir = path.join(this.opts.projectRoot, 'scripts');
      if (fs.existsSync(scriptsDir)) {
        for (const name of fs.readdirSync(scriptsDir)) {
          if (name.endsWith('.sh')) {
            try {
              fs.chmodSync(path.join(scriptsDir, name), 0o755);
            } catch {
              // ignore
            }
          }
        }
      }

      if (needNpmInstall) {
        await execFileAsync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], {
          cwd: this.opts.projectRoot,
          timeout: 120_000,
        });
      }

      console.log(
        `[Relay AutoUpdater] Updated Mac bridge ${this.opts.currentBridgeVersion} -> ${targetVersion}. Restarting cleanly...`
      );

      if (this.opts.onBeforeRestart) {
        setTimeout(() => {
          void this.opts.onBeforeRestart?.();
        }, 1500);
      }
    } catch (err) {
      this.bridgeUpdating = false;
      throw err;
    } finally {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        fs.rmSync(tarballPath, { force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }
}
