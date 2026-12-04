import type {
  HarnessV1NetworkPolicy,
  HarnessV1NetworkSandboxSession,
  HarnessV1PortEndpoint,
} from '@ai-sdk/harness';
import { HarnessCapabilityUnsupportedError } from '@ai-sdk/harness';
import type { Experimental_SandboxSession as SandboxSession } from '@ai-sdk/provider-utils';
import type { Groundbox, SandboxPreview } from '@groundbox/sdk';

import { GroundboxSandboxSession } from './session.js';
import { errorCode, isNotFound } from './utils.js';

/** The header a private preview takes its token in. */
export const PREVIEW_TOKEN_HEADER = 'x-groundbox-preview-token';

/** The `gb_token` of a private preview's share link. */
function previewToken(preview: SandboxPreview): string | undefined {
  if (!preview.share_url) return undefined;
  return new URL(preview.share_url).searchParams.get('gb_token') ?? undefined;
}

function isIPv6(entry: string): boolean {
  return entry.includes(':');
}

/** A harness network policy as Groundbox's egress lists. */
export function egressOf(policy: HarnessV1NetworkPolicy): { allow_hosts: string[] | null; deny_hosts: string[] | null } {
  if (policy.mode === 'allow-all') return { allow_hosts: null, deny_hosts: null };
  if (policy.mode === 'deny-all') return { allow_hosts: [], deny_hosts: null };
  const allow = [...(policy.allowedHosts ?? []), ...(policy.allowedCIDRs ?? [])];
  const deny = [...(policy.deniedCIDRs ?? [])];
  const v6 = [...(policy.allowedCIDRs ?? []), ...deny].filter(isIPv6);
  if (v6.length > 0) {
    throw new HarnessCapabilityUnsupportedError({
      message: `Groundbox egress rules take IPv4 addresses and networks only, not ${v6.join(', ')}.`,
    });
  }
  return { allow_hosts: allow, deny_hosts: deny.length > 0 ? deny : null };
}

export interface GroundboxNetworkSandboxSessionInit {
  client: Groundbox;
  /** The Groundbox sandbox id (`sbx_...`). */
  sandboxId: string;
  /** The id the harness knows it by: the caller's own `sandboxId`, else the Groundbox id. */
  id: string;
  cwd: string;
  ports: readonly number[];
  /** Make previews public (no token). Default false: each preview needs its token. */
  publicPorts: boolean;
}

/**
 * The harness's view of a Groundbox sandbox: the sandbox session plus previews for ports,
 * egress rules, and stop and delete.
 */
export class GroundboxNetworkSandboxSession extends GroundboxSandboxSession implements HarnessV1NetworkSandboxSession {
  readonly id: string;
  readonly defaultWorkingDirectory: string;
  private exposed: number[];
  private readonly previews = new Map<number, SandboxPreview>();
  private readonly publicPorts: boolean;

  constructor(init: GroundboxNetworkSandboxSessionInit) {
    super(init.client, init.sandboxId, init.cwd);
    this.id = init.id;
    this.defaultWorkingDirectory = init.cwd;
    this.exposed = [...init.ports];
    this.publicPorts = init.publicPorts;
  }

  get ports(): ReadonlyArray<number> {
    return this.exposed;
  }

  private async preview(port: number, abortSignal?: AbortSignal): Promise<SandboxPreview> {
    const known = this.previews.get(port);
    if (known && (!known.expires_at || Date.parse(known.expires_at) > Date.now() + 60_000)) return known;
    const preview = await this.client.expose_port(this.sandboxId, port, { public: this.publicPorts }, { signal: abortSignal });
    this.previews.set(port, preview);
    return preview;
  }

  getPortEndpoint = async ({ port, protocol }: { port: number; protocol?: 'http' | 'https' | 'ws' }): Promise<HarnessV1PortEndpoint> => {
    const preview = await this.preview(port);
    if (!this.exposed.includes(port)) this.exposed = [...this.exposed, port];
    const url = new URL(preview.url);
    if (protocol === 'ws') url.protocol = 'wss:';
    const token = preview.public ? undefined : previewToken(preview);
    return token ? { url: url.toString(), headers: { [PREVIEW_TOKEN_HEADER]: token } } : { url: url.toString() };
  };

  setPorts = async (ports: ReadonlyArray<number>, options?: { abortSignal?: AbortSignal }): Promise<void> => {
    const wanted = [...new Set(ports)];
    for (const port of wanted) await this.preview(port, options?.abortSignal);
    for (const port of this.exposed) {
      if (wanted.includes(port)) continue;
      try {
        await this.client.delete_preview(this.sandboxId, port, { signal: options?.abortSignal });
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
      this.previews.delete(port);
    }
    this.exposed = wanted;
  };

  setNetworkPolicy = async (policy: HarnessV1NetworkPolicy): Promise<void> => {
    await this.client.set_egress(this.sandboxId, egressOf(policy));
  };

  stop = async (): Promise<void> => {
    try {
      await this.client.stop_sandbox(this.sandboxId);
    } catch (error) {
      // Already shut down, stopped or gone: nothing to stop.
      const code = errorCode(error);
      if (code !== 'not_found' && code !== 'conflict') throw error;
    }
  };

  destroy = async (): Promise<void> => {
    try {
      await this.client.delete_sandbox(this.sandboxId);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  };

  restricted = (): SandboxSession => new GroundboxSandboxSession(this.client, this.sandboxId, this.cwd);
}
