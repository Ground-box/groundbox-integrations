/**
 * An in-memory stand-in for the Groundbox client: enough of it for the adapter's unit tests,
 * with every call recorded.
 */
import { posix } from 'node:path';

import { GroundboxError } from '@groundbox/sdk';
import type { CommandStream, Groundbox, Sandbox, SandboxPreview, Snapshot } from '@groundbox/sdk';

type Call = { method: string; args: unknown[] };

export interface FakeIO {
  stdout(text: string): void;
  stderr(text: string): void;
  /** The next stdin write, or null once stdin is closed. */
  readStdin(): Promise<string | null>;
  killed: Promise<void>;
}

/** What a streamed command does: given the command line the shell got, it returns the exit code. */
export type FakeCommand = (command: string, io: FakeIO, options: Record<string, unknown>) => Promise<number>;

export function apiError(code: string, status: number, message = code): GroundboxError {
  return new GroundboxError(code as never, message, status, { method: 'GET', path: '/' });
}

export function fakeSandbox(overrides: Partial<Sandbox> = {}): Sandbox {
  return {
    id: 'sbx_fake1',
    status: 'running',
    cpus: 2,
    memory_gb: 4,
    disk_gb: 20,
    booted: null,
    timeout_minutes: 60,
    metadata: {},
    allow_hosts: null,
    flex: false,
    shared_cpu: false,
    forked_from: null,
    ...overrides,
  } as Sandbox;
}

export class FakeGroundbox {
  calls: Call[] = [];
  sandboxes = new Map<string, Sandbox>();
  files = new Map<string, Uint8Array>();
  dirs = new Set<string>(['/', '/home', '/home/runner', '/tmp']);
  symlinks = new Map<string, string>();
  previews = new Map<string, SandboxPreview>();
  snapshots: Snapshot[] = [];
  /** What a streamed command does. Default: exit 0 with no output. */
  onStream: FakeCommand = async () => 0;
  /** Fail the next call of a method with this error. */
  failNext = new Map<string, unknown>();
  private nextId = 1;

  private record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
    const failure = this.failNext.get(method);
    if (failure) {
      this.failNext.delete(method);
      throw failure;
    }
  }

  callsOf(method: string): unknown[][] {
    return this.calls.filter((call) => call.method === method).map((call) => call.args);
  }

  asClient(): Groundbox {
    return this as unknown as Groundbox;
  }

  private sandbox(id: string): Sandbox {
    const sandbox = this.sandboxes.get(id);
    if (!sandbox) throw apiError('not_found', 404);
    return sandbox;
  }

  // Sandboxes ---------------------------------------------------------------

  async create_sandbox(spec: Record<string, unknown> = {}, options?: unknown): Promise<Sandbox> {
    this.record('create_sandbox', spec, options);
    const id = `sbx_fake${this.nextId++}`;
    const sandbox = fakeSandbox({
      id,
      status: 'starting',
      metadata: (spec.metadata as Record<string, string>) ?? {},
      ...(spec.snapshot_id ? { snapshot_id: spec.snapshot_id as string } : {}),
    });
    this.sandboxes.set(id, sandbox);
    return { ...sandbox };
  }

  async wait_for_sandbox(id: string): Promise<Sandbox> {
    this.record('wait_for_sandbox', id);
    const sandbox = this.sandbox(id);
    if (['queued', 'starting', 'resuming'].includes(sandbox.status)) sandbox.status = 'running';
    return { ...sandbox };
  }

  async get_sandbox(id: string): Promise<Sandbox> {
    this.record('get_sandbox', id);
    return { ...this.sandbox(id) };
  }

  async list_sandboxes(query: { live?: boolean; metadata?: Record<string, string> } = {}) {
    this.record('list_sandboxes', query);
    const data = [...this.sandboxes.values()]
      .filter((s) => !query.live || !['stopped', 'failed'].includes(s.status))
      .filter((s) => Object.entries(query.metadata ?? {}).every(([k, v]) => s.metadata[k] === v))
      .reverse()
      .map((s) => ({ ...s }));
    return { data, next_cursor: null };
  }

  private transition(id: string, from: string[], to: Sandbox['status']): Sandbox {
    const sandbox = this.sandbox(id);
    if (!from.includes(sandbox.status)) throw apiError('conflict', 409, `sandbox is ${sandbox.status}`);
    sandbox.status = to;
    return { ...sandbox };
  }

  async resume_sandbox(id: string) {
    this.record('resume_sandbox', id);
    return this.transition(id, ['paused'], 'resuming');
  }

  async stop_sandbox(id: string) {
    this.record('stop_sandbox', id);
    return this.transition(id, ['running'], 'shut_down');
  }

  async start_sandbox(id: string) {
    this.record('start_sandbox', id);
    return this.transition(id, ['shut_down'], 'starting');
  }

  async delete_sandbox(id: string) {
    this.record('delete_sandbox', id);
    const sandbox = this.sandbox(id);
    sandbox.status = 'stopped';
    return { ...sandbox };
  }

  async set_egress(id: string, rules: unknown) {
    this.record('set_egress', id, rules);
    return { ...this.sandbox(id) };
  }

  // Snapshots ---------------------------------------------------------------

  async list_snapshots(query: unknown = {}) {
    this.record('list_snapshots', query);
    return { data: [...this.snapshots].reverse(), next_cursor: null };
  }

  async keep_snapshot(request: { sandbox_id: string; label?: string }) {
    this.record('keep_snapshot', request);
    const snapshot = {
      id: `snap_${this.nextId++}`,
      status: 'ready',
      source_sandbox_id: request.sandbox_id,
      label: request.label ?? null,
    } as Snapshot;
    this.snapshots.push(snapshot);
    return snapshot;
  }

  // Commands ----------------------------------------------------------------

  /** `pwd` answers /home/runner; `stat -L` reads the fake filesystem. */
  async run_command(id: string, cmd: string | readonly string[], options: Record<string, unknown> = {}) {
    this.record('run_command', id, cmd, options);
    this.sandbox(id);
    if (cmd === 'pwd') return { exit_code: 0, stdout: '/home/runner\n', stderr: '', duration_ms: 1, timed_out: false };
    if (Array.isArray(cmd) && cmd[0] === 'stat') {
      const target = this.resolve(cmd[cmd.length - 1]!);
      if (this.dirs.has(target)) return { exit_code: 0, stdout: 'directory|4096\n', stderr: '', duration_ms: 1, timed_out: false };
      const file = this.files.get(target);
      if (file) return { exit_code: 0, stdout: `regular file|${file.length}\n`, stderr: '', duration_ms: 1, timed_out: false };
      return { exit_code: 1, stdout: '', stderr: 'No such file', duration_ms: 1, timed_out: false };
    }
    return { exit_code: 0, stdout: '', stderr: '', duration_ms: 1, timed_out: false };
  }

  stream_command(
    id: string,
    cmd: readonly string[],
    options: Record<string, unknown> = {},
    handlers: { onStdout?: (text: string) => void; onStderr?: (text: string) => void } = {},
  ): CommandStream {
    this.record('stream_command', id, cmd, options);
    const base64 = options.encoding === 'base64';
    const send = (handler: ((text: string) => void) | undefined, text: string) =>
      handler?.(base64 ? Buffer.from(text).toString('base64') : text);
    const stdinQueue: Array<string | null> = [];
    const waiters: Array<(value: string | null) => void> = [];
    const pushStdin = (value: string | null) => {
      const waiter = waiters.shift();
      if (waiter) waiter(value);
      else stdinQueue.push(value);
    };
    let killResolve!: () => void;
    const killed = new Promise<void>((resolve) => (killResolve = resolve));
    const io: FakeIO = {
      stdout: (text) => send(handlers.onStdout, text),
      stderr: (text) => send(handlers.onStderr, text),
      readStdin: () =>
        stdinQueue.length > 0 ? Promise.resolve(stdinQueue.shift()!) : new Promise((resolve) => waiters.push(resolve)),
      killed,
    };
    const fake = this;
    const done = (async () => {
      fake.sandbox(id);
      // The adapter runs ['sh', '-c', <bash-or-sh>, command]: the command is the last argument.
      const exit = await Promise.race([this.onStream(cmd[cmd.length - 1]!, io, options), killed.then(() => 137)]);
      return { exit_code: exit, duration_ms: 1, timed_out: false };
    })();
    return {
      write: (data) => {
        fake.calls.push({ method: 'stream.write', args: [data] });
        pushStdin(typeof data === 'string' ? data : Buffer.from(data).toString());
      },
      resize: () => {},
      end: () => {
        fake.calls.push({ method: 'stream.end', args: [] });
        pushStdin(null);
      },
      kill: () => {
        fake.calls.push({ method: 'stream.kill', args: [] });
        killResolve();
      },
      detach: () => {},
      exec_id: 'ex_1',
      done,
    };
  }

  // Files -------------------------------------------------------------------

  private resolve(path: string): string {
    let current = posix.normalize(path);
    for (let i = 0; i < 10 && this.symlinks.has(current); i++) current = this.symlinks.get(current)!;
    return current;
  }

  async write_file(id: string, path: string, content: string | Uint8Array) {
    this.record('write_file', id, path, content);
    this.sandbox(id);
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    this.files.set(path, bytes);
    return { path, size_bytes: bytes.length };
  }

  async read_file(id: string, path: string) {
    this.record('read_file', id, path);
    this.sandbox(id);
    const file = this.files.get(this.resolve(path));
    if (!file) throw apiError('not_found', 404);
    return file;
  }

  private entry(path: string) {
    const name = posix.basename(path);
    const base = { name, path, modified_at: '2026-12-04T00:00:00.000Z' };
    if (this.symlinks.has(path)) return { ...base, type: 'symlink' as const, size_bytes: 0 };
    if (this.dirs.has(path)) return { ...base, type: 'dir' as const, size_bytes: 4096 };
    const file = this.files.get(path);
    if (file) return { ...base, type: 'file' as const, size_bytes: file.length };
    return undefined;
  }

  async stat_file(id: string, path: string) {
    this.record('stat_file', id, path);
    this.sandbox(id);
    const entry = this.entry(path);
    if (!entry) throw apiError('not_found', 404);
    return entry;
  }

  async list_files(id: string, dir: string) {
    this.record('list_files', id, dir);
    this.sandbox(id);
    if (!this.dirs.has(dir)) throw apiError(this.files.has(dir) ? 'bad_request' : 'not_found', this.files.has(dir) ? 400 : 404);
    const children = [...this.dirs, ...this.files.keys(), ...this.symlinks.keys()].filter(
      (path) => path !== dir && posix.dirname(path) === dir,
    );
    return { entries: [...new Set(children)].map((path) => this.entry(path)!) };
  }

  async delete_file(id: string, path: string) {
    this.record('delete_file', id, path);
    this.sandbox(id);
    return { deleted: this.files.delete(path) || this.symlinks.delete(path) };
  }

  // Previews ----------------------------------------------------------------

  async expose_port(id: string, port: number, request: { public?: boolean } = {}) {
    this.record('expose_port', id, port, request);
    this.sandbox(id);
    const isPublic = request.public ?? false;
    const url = `https://${port}-${id}.groundbox.app/`;
    const preview = {
      id: '00000000-0000-4000-8000-000000000000',
      sandbox_id: id,
      port,
      public: isPublic,
      url,
      share_url: isPublic ? null : `${url}?gb_token=tok_${port}`,
      expires_at: isPublic ? null : new Date(Date.now() + 86_400_000).toISOString(),
    } as SandboxPreview;
    this.previews.set(`${id}:${port}`, preview);
    return preview;
  }

  async delete_preview(id: string, port: number) {
    this.record('delete_preview', id, port);
    if (!this.previews.delete(`${id}:${port}`)) throw apiError('not_found', 404);
    return { ok: true };
  }
}
