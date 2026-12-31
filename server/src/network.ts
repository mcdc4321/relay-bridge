import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';
import type { BridgeEndpoints } from './types.js';

const execFileAsync = promisify(execFile);

const TAILSCALE_CANDIDATE_PATHS = [
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
];

export function isTailscaleCgnatIp(ip: string): boolean {
  const parts = ip.trim().split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function isPrivateLanIp(ip: string): boolean {
  const parts = ip.trim().split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

export function findLocalIps(): { lanIp: string | null; tailscaleIp: string | null } {
  const nets = os.networkInterfaces();
  let lanIp: string | null = null;
  let fallbackIp: string | null = null;
  let tailscaleIp: string | null = null;

  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const net of entries) {
      if (net.family !== 'IPv4' || net.internal) continue;
      if (net.address.startsWith('169.254.')) continue; // skip link-local
      if (isTailscaleCgnatIp(net.address)) {
        if (!tailscaleIp) tailscaleIp = net.address;
      } else if (isPrivateLanIp(net.address)) {
        if (!lanIp) lanIp = net.address;
      } else if (!fallbackIp) {
        fallbackIp = net.address;
      }
    }
  }

  return { lanIp: lanIp ?? fallbackIp, tailscaleIp };
}

export function parseTailscaleServeForPort(
  serveJson: unknown,
  port: number
): string | null {
  if (!serveJson || typeof serveJson !== 'object') return null;
  const web = (serveJson as { Web?: Record<string, unknown> }).Web;
  if (!web || typeof web !== 'object') return null;

  const portPattern = new RegExp(`:(?:${port})(?:$|/)`);
  for (const [hostPort, config] of Object.entries(web)) {
    const handlers = (config as { Handlers?: Record<string, { Proxy?: string }> })?.Handlers;
    if (!handlers || typeof handlers !== 'object') continue;
    for (const handler of Object.values(handlers)) {
      const proxy = typeof handler?.Proxy === 'string' ? handler.Proxy : '';
      if (portPattern.test(proxy)) {
        const cleanHost = hostPort.replace(/:443$/, '').replace(/\.$/, '');
        if (cleanHost) {
          return `https://${cleanHost}`;
        }
      }
    }
  }
  return null;
}

function findTailscaleBinary(): string | null {
  const envBin = process.env.TAILSCALE_BIN?.trim();
  if (envBin && fs.existsSync(envBin)) return envBin;
  for (const candidate of TAILSCALE_CANDIDATE_PATHS) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'tailscale';
}

interface TailscaleStatusJson {
  BackendState?: string;
  Self?: {
    DNSName?: string;
    TailscaleIPs?: string[];
  };
}

export class NetworkDiscovery {
  private cached: BridgeEndpoints;
  private refreshTimer: NodeJS.Timeout | null = null;
  private inFlight: Promise<BridgeEndpoints> | null = null;
  private autoServeAttempted = false;
  private lastRefreshedAt = 0;

  constructor(
    private readonly port: number,
    private readonly mode: 'macos-live' | 'demo'
  ) {
    const { lanIp, tailscaleIp } = findLocalIps();
    this.cached = this.buildEndpoints(null, tailscaleIp, lanIp, false);
  }

  public getEndpoints(): BridgeEndpoints {
    return this.cached;
  }

  public getEndpointsAndRefreshIfStale(maxAgeMs = 15_000): BridgeEndpoints {
    if (Date.now() - this.lastRefreshedAt > maxAgeMs) {
      void this.refresh({ autoConfigureServe: false });
    }
    return this.cached;
  }

  public start(): void {
    void this.refresh({ autoConfigureServe: this.mode === 'macos-live' });
    this.refreshTimer = setInterval(() => {
      void this.refresh({ autoConfigureServe: false });
    }, 60_000);
    this.refreshTimer.unref?.();
  }

  public stop(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  public async refresh(opts?: { autoConfigureServe?: boolean }): Promise<BridgeEndpoints> {
    if (this.inFlight) return this.inFlight;
    const run = this.discover(opts?.autoConfigureServe ?? false).finally(() => {
      this.lastRefreshedAt = Date.now();
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private buildEndpoints(
    tailscaleHttpsUrl: string | null,
    tailscaleIp: string | null,
    lanIp: string | null,
    tailscaleRunning: boolean
  ): BridgeEndpoints {
    const tailscaleDirectUrl = tailscaleIp ? `http://${tailscaleIp}:${this.port}` : null;
    const lanUrl = lanIp ? `http://${lanIp}:${this.port}` : null;
    const allUrls: string[] = [];
    for (const url of [tailscaleHttpsUrl, tailscaleDirectUrl, lanUrl]) {
      if (url && !allUrls.includes(url)) {
        allUrls.push(url);
      }
    }
    return {
      tailscaleHttpsUrl,
      tailscaleDirectUrl,
      lanUrl,
      preferredUrl: allUrls[0] ?? `http://localhost:${this.port}`,
      allUrls,
      tailscaleRunning,
    };
  }

  private async discover(autoConfigureServe: boolean): Promise<BridgeEndpoints> {
    const { lanIp, tailscaleIp: ifaceTsIp } = findLocalIps();
    let tailscaleIp = ifaceTsIp;
    let tailscaleHttpsUrl: string | null = null;
    let tailscaleRunning = Boolean(ifaceTsIp);

    if (this.mode === 'macos-live') {
      const bin = findTailscaleBinary();
      if (bin) {
        try {
          const { stdout } = await execFileAsync(bin, ['status', '--json'], { timeout: 4000 });
          const parsed = JSON.parse(stdout) as TailscaleStatusJson;
          tailscaleRunning = parsed.BackendState === 'Running';
          const tsIpv4 = parsed.Self?.TailscaleIPs?.find((ip) => ip.includes('.'));
          if (tsIpv4) tailscaleIp = tsIpv4;

          if (tailscaleRunning) {
            tailscaleHttpsUrl = await this.readTailscaleServeUrl(bin);
            if (!tailscaleHttpsUrl && autoConfigureServe && !this.autoServeAttempted) {
              this.autoServeAttempted = true;
              try {
                await execFileAsync(bin, ['serve', '--bg', String(this.port)], { timeout: 8000 });
                tailscaleHttpsUrl = await this.readTailscaleServeUrl(bin);
              } catch {
                // HTTPS certs may not be enabled in Tailscale admin yet; direct Tailscale IP still works anywhere
              }
            }
          }
        } catch {
          // Tailscale CLI unavailable or daemon stopped; keep interface-detected values
        }
      }
    }

    this.cached = this.buildEndpoints(tailscaleHttpsUrl, tailscaleIp, lanIp, tailscaleRunning);
    return this.cached;
  }

  private async readTailscaleServeUrl(bin: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(bin, ['serve', 'status', '--json'], {
        timeout: 4000,
      });
      if (!stdout.trim()) return null;
      return parseTailscaleServeForPort(JSON.parse(stdout), this.port);
    } catch {
      return null;
    }
  }
}
