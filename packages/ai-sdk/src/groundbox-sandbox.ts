import { createHash } from 'node:crypto';

import type {
  HarnessV1SandboxSessionCreateOptions,
  HarnessV1SandboxSessionResumeOptions,
  HarnessV1SandboxTemplate,
} from '@ai-sdk/harness';
import type { Experimental_SandboxSession as SandboxSession } from '@ai-sdk/provider-utils';
import { Groundbox } from '@groundbox/sdk';
import type { CreateSandboxRequest, Sandbox, Snapshot } from '@groundbox/sdk';

import { GroundboxNetworkSandboxSession } from './network-session.js';
import { GroundboxSandboxSession } from './session.js';
import { isNotFound, withAuthenticationError } from './utils.js';

/** The metadata key a caller's own `sandboxId` is kept under. */
export const SANDBOX_ID_METADATA_KEY = 'ai-sdk-sandbox-id';

/** The start of every template snapshot's label. A new version builds the snapshots again. */
export const TEMPLATE_LABEL_PREFIX = 'ai-sdk-harness-v1-';

/** How to reach Groundbox: a client of your own, or a key (default GROUNDBOX_API_KEY). */
export interface GroundboxClientOptions {
  /** A Groundbox client to use. Takes the place of `apiKey` and `baseUrl`. */
  client?: Groundbox;
  /** A `gbx_...` key. Defaults to the GROUNDBOX_API_KEY environment variable. */
  apiKey?: string;
  /** The API's base, ending in /v1. Defaults to GROUNDBOX_API_URL, then https://api.groundbox.dev/v1. */
  baseUrl?: string;
}

export interface GroundboxSandboxOptions extends GroundboxClientOptions {
  /**
   * The sandbox to start: `template`, `image`, `cpus`, `memory_gb`, `timeout_minutes`,
   * `allow_hosts`, `env`, `metadata` and the rest of what `create_sandbox` takes.
   */
  spec?: Omit<CreateSandboxRequest, 'snapshot_id'>;
  /** Ports to put a preview URL on at the start. More can be added with `setPorts`. */
  ports?: number[];
  /** Make the previews public. Default false: each one needs a token, which `getPortEndpoint` gives. */
  publicPorts?: boolean;
}

export type CreateGroundboxNetworkSandboxSessionOptions = HarnessV1SandboxSessionCreateOptions<GroundboxSandboxOptions>;

export type ResumeGroundboxNetworkSandboxSessionOptions = HarnessV1SandboxSessionResumeOptions<
  GroundboxClientOptions & Pick<GroundboxSandboxOptions, 'ports' | 'publicPorts'>
>;

function clientOf(options: GroundboxClientOptions): Groundbox {
  return options.client ?? new Groundbox({ apiKey: options.apiKey, baseUrl: options.baseUrl, userAgent: 'groundbox-ai-sdk' });
}

/** The label of the snapshot a template builds: the same template on the same machine shares one. */
export function templateLabel(template: HarnessV1SandboxTemplate, spec: GroundboxSandboxOptions['spec'] = {}): string {
  const machine = {
    template: spec.template ?? null,
    image: spec.image ?? null,
    cpus: spec.cpus ?? null,
    memory_gb: spec.memory_gb ?? null,
    disk_gb: spec.disk_gb ?? null,
    user: spec.user ?? null,
  };
  const hash = createHash('sha256').update(JSON.stringify([TEMPLATE_LABEL_PREFIX, template.identity, machine])).digest('hex');
  return TEMPLATE_LABEL_PREFIX + hash.slice(0, 24);
}

/** What a sandbox from a snapshot may still set: the machine and its disk come from the snapshot. */
function snapshotSpec(spec: GroundboxSandboxOptions['spec'] = {}): CreateSandboxRequest {
  const {
    template: _template,
    image: _image,
    image_auth: _imageAuth,
    volumes: _volumes,
    desktop: _desktop,
    cpus: _cpus,
    memory_gb: _memory,
    disk_gb: _disk,
    flex: _flex,
    shared_cpu: _shared,
    ...rest
  } = spec;
  return rest;
}

async function findSnapshot(client: Groundbox, label: string, abortSignal?: AbortSignal): Promise<Snapshot | undefined> {
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const listing = await client.list_snapshots({ limit: 100, cursor }, { signal: abortSignal });
    const ready = listing.data.find((snapshot) => snapshot.label === label && snapshot.status === 'ready');
    if (ready) return ready;
    if (!listing.next_cursor) return undefined;
    cursor = listing.next_cursor;
  }
  return undefined;
}

/** Template builds running in this process, by label, so two sessions starting together build once. */
const builds = new Map<string, Promise<Snapshot>>();

async function waitRunning(client: Groundbox, sandbox: Sandbox, abortSignal?: AbortSignal): Promise<Sandbox> {
  const ready = sandbox.status === 'running' ? sandbox : await client.wait_for_sandbox(sandbox.id, {}, { signal: abortSignal });
  if (ready.status !== 'running') {
    throw new Error(`Groundbox sandbox ${ready.id} is ${ready.status}${ready.error ? `: ${ready.error}` : ''}`);
  }
  return ready;
}

async function workingDirectory(client: Groundbox, sandboxId: string, abortSignal?: AbortSignal): Promise<string> {
  const result = await client.run_command(sandboxId, 'pwd', { signal: abortSignal });
  const cwd = result.stdout.trim();
  if (result.exit_code !== 0 || !cwd.startsWith('/')) throw new Error(`Could not read the working directory of ${sandboxId}`);
  return cwd;
}

async function deleteQuietly(client: Groundbox, sandboxId: string): Promise<void> {
  try {
    await client.delete_sandbox(sandboxId);
  } catch {
    // Best effort: the sandbox's own timeout ends it anyway.
  }
}

async function session(
  client: Groundbox,
  sandbox: Sandbox,
  id: string,
  options: Pick<GroundboxSandboxOptions, 'ports' | 'publicPorts'> & { abortSignal?: AbortSignal },
): Promise<GroundboxNetworkSandboxSession> {
  const cwd = await workingDirectory(client, sandbox.id, options.abortSignal);
  const network = new GroundboxNetworkSandboxSession({
    client,
    sandboxId: sandbox.id,
    id,
    cwd,
    ports: [],
    publicPorts: options.publicPorts ?? false,
  });
  if (options.ports?.length) await network.setPorts(options.ports, { abortSignal: options.abortSignal });
  return network;
}

/**
 * Start a Groundbox sandbox for an AI SDK harness or agent.
 *
 * With `template`, the first call runs `template.prepare` in a fresh sandbox and keeps it as a
 * snapshot; later calls with the same template start from that snapshot in a moment.
 */
export async function createGroundboxNetworkSandboxSession(
  options: CreateGroundboxNetworkSandboxSessionOptions = {},
): Promise<GroundboxNetworkSandboxSession> {
  const client = clientOf(options);
  const { abortSignal, sandboxId, template } = options;
  return withAuthenticationError(async () => {
    const metadata: Record<string, string> = { ...(options.spec?.metadata ?? {}) };
    if (sandboxId !== undefined) {
      const existing = await client.list_sandboxes(
        { metadata: { [SANDBOX_ID_METADATA_KEY]: sandboxId }, live: true },
        { signal: abortSignal },
      );
      if (existing.data.length > 0) {
        throw new Error(`A Groundbox sandbox with sandboxId "${sandboxId}" already exists (${existing.data[0]!.id})`);
      }
      metadata[SANDBOX_ID_METADATA_KEY] = sandboxId;
    }
    const spec = { ...options.spec, metadata };

    if (!template) {
      const sandbox = await waitRunning(client, await client.create_sandbox(spec, { signal: abortSignal }), abortSignal);
      return session(client, sandbox, sandboxId ?? sandbox.id, { ...options, abortSignal });
    }

    const label = templateLabel(template, options.spec);
    const fromSnapshot = async (snapshot: Snapshot) => {
      const sandbox = await client.create_sandbox({ ...snapshotSpec(spec), snapshot_id: snapshot.id }, { signal: abortSignal });
      return session(client, await waitRunning(client, sandbox, abortSignal), sandboxId ?? sandbox.id, { ...options, abortSignal });
    };

    const ready = await findSnapshot(client, label, abortSignal);
    if (ready) return fromSnapshot(ready);
    const building = builds.get(label);
    if (building) return fromSnapshot(await building);

    // Build it here: prepare a fresh sandbox, keep it as the snapshot, and use it as this session's.
    const sandbox = await waitRunning(client, await client.create_sandbox(spec, { signal: abortSignal }), abortSignal);
    let resolveBuild!: (snapshot: Snapshot) => void;
    let rejectBuild!: (error: unknown) => void;
    const build = new Promise<Snapshot>((resolve, reject) => {
      resolveBuild = resolve;
      rejectBuild = reject;
    });
    build.catch(() => {});
    builds.set(label, build);
    try {
      const cwd = await workingDirectory(client, sandbox.id, abortSignal);
      await template.prepare({ session: new GroundboxSandboxSession(client, sandbox.id, cwd), abortSignal });
      const snapshot = await client.keep_snapshot({ sandbox_id: sandbox.id, label }, { signal: abortSignal });
      if (snapshot.status !== 'ready') throw new Error(`Groundbox could not keep the template snapshot (${snapshot.status})`);
      resolveBuild(snapshot);
    } catch (error) {
      rejectBuild(error);
      await deleteQuietly(client, sandbox.id);
      throw error;
    } finally {
      builds.delete(label);
    }
    return session(client, sandbox, sandboxId ?? sandbox.id, { ...options, abortSignal });
  });
}

async function findSandbox(client: Groundbox, sandboxId: string, abortSignal?: AbortSignal): Promise<Sandbox | undefined> {
  if (sandboxId.startsWith('sbx_')) {
    try {
      return await client.get_sandbox(sandboxId, { signal: abortSignal });
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  const listing = await client.list_sandboxes(
    { metadata: { [SANDBOX_ID_METADATA_KEY]: sandboxId }, live: true },
    { signal: abortSignal },
  );
  return listing.data[0];
}

const sleep = (ms: number, abortSignal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    abortSignal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(abortSignal.reason);
      },
      { once: true },
    );
  });

/**
 * Reattach to a sandbox made by `createGroundboxNetworkSandboxSession`, by the `sandboxId` given
 * then or the session's `id`. A paused sandbox is resumed and a shut-down one booted again.
 */
export async function resumeGroundboxNetworkSandboxSession(
  options: ResumeGroundboxNetworkSandboxSessionOptions,
): Promise<GroundboxNetworkSandboxSession> {
  const client = clientOf(options);
  const { abortSignal, sandboxId } = options;
  return withAuthenticationError(async () => {
    let sandbox = await findSandbox(client, sandboxId, abortSignal);
    if (!sandbox) throw new Error(`No Groundbox sandbox with sandboxId "${sandboxId}"`);
    // Let a pause or a shutdown that is under way finish first.
    for (let i = 0; i < 120 && (sandbox.status === 'pausing' || sandbox.status === 'shutting_down'); i++) {
      await sleep(1000, abortSignal);
      sandbox = await client.get_sandbox(sandbox.id, { signal: abortSignal });
    }
    if (sandbox.status === 'paused') sandbox = await client.resume_sandbox(sandbox.id, { signal: abortSignal });
    else if (sandbox.status === 'shut_down') sandbox = await client.start_sandbox(sandbox.id, { signal: abortSignal });
    sandbox = await waitRunning(client, sandbox, abortSignal);
    return session(client, sandbox, sandboxId, { ...options, abortSignal });
  });
}

/** A sandbox session over a Groundbox sandbox you already have, for `experimental_sandbox`. */
export async function createGroundboxSandboxSession(
  options: GroundboxClientOptions & { sandboxId: string; workingDirectory?: string; abortSignal?: AbortSignal },
): Promise<SandboxSession> {
  const client = clientOf(options);
  return withAuthenticationError(async () => {
    const cwd = options.workingDirectory ?? (await workingDirectory(client, options.sandboxId, options.abortSignal));
    return new GroundboxSandboxSession(client, options.sandboxId, cwd);
  });
}

/** The harness's network session over a Groundbox sandbox you already have. Destroying it deletes the sandbox. */
export async function createGroundboxNetworkSandboxSessionFromSandbox(
  options: GroundboxClientOptions &
    Pick<GroundboxSandboxOptions, 'ports' | 'publicPorts'> & { sandboxId: string; abortSignal?: AbortSignal },
): Promise<GroundboxNetworkSandboxSession> {
  const client = clientOf(options);
  return withAuthenticationError(async () => {
    const sandbox = await waitRunning(client, await client.get_sandbox(options.sandboxId, { signal: options.abortSignal }), options.abortSignal);
    return session(client, sandbox, sandbox.id, options);
  });
}
