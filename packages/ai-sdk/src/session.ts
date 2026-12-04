import type {
  Experimental_SandboxDirectoryEntry as SandboxDirectoryEntry,
  Experimental_SandboxFileStat as SandboxFileStat,
  Experimental_SandboxProcess as SandboxProcess,
  Experimental_SandboxRunOptions as SandboxRunOptions,
  Experimental_SandboxSession as SandboxSession,
  Experimental_SandboxSpawnOptions as SandboxSpawnOptions,
  Experimental_WritableSandboxProcess as WritableSandboxProcess,
} from '@ai-sdk/provider-utils';
import type { Groundbox } from '@groundbox/sdk';

import {
  bytesOf,
  decodeText,
  encodeText,
  isNotFound,
  OutputCapture,
  sliceLines,
  streamOf,
  toAbsolute,
} from './utils.js';

/** Longest a command may run, in seconds: a day. Agents' commands set their own limits. */
export const COMMAND_TIMEOUT_S = 86_400;

/**
 * Runs the command line with bash when the sandbox has it, else sh. The line is `$0`, so
 * nothing in it needs quoting.
 */
const SHELL = 'if command -v bash >/dev/null 2>&1; then exec bash -c "$0"; else exec sh -c "$0"; fi';

export function shellArgs(command: string): string[] {
  return ['sh', '-c', SHELL, command];
}

export function describe(sandboxId: string, cwd: string): string {
  return [
    `Groundbox sandbox (id: ${sandboxId}): a Linux microVM with its own kernel.`,
    `Commands start in ${cwd}. Filesystem changes persist for the lifetime of the sandbox.`,
    'Servers must listen on 0.0.0.0 to be reachable from outside.',
  ].join('\n');
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * The AI SDK's sandbox interface over one Groundbox sandbox: files through the files API,
 * commands through the exec stream.
 */
export class GroundboxSandboxSession implements SandboxSession {
  readonly description: string;

  constructor(
    protected readonly client: Groundbox,
    readonly sandboxId: string,
    /** The base directory: relative paths and commands start here. */
    protected readonly cwd: string,
  ) {
    this.description = describe(sandboxId, cwd);
  }

  protected path(path: string): string {
    return toAbsolute(path, this.cwd);
  }

  readBinaryFile = async ({ path, abortSignal }: { path: string; abortSignal?: AbortSignal }): Promise<Uint8Array | null> => {
    try {
      return await this.client.read_file(this.sandboxId, this.path(path), { signal: abortSignal });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  };

  readFile = async (options: { path: string; abortSignal?: AbortSignal }): Promise<ReadableStream<Uint8Array> | null> => {
    const bytes = await this.readBinaryFile(options);
    return bytes === null ? null : streamOf(bytes);
  };

  readTextFile = async (options: {
    path: string;
    abortSignal?: AbortSignal;
    encoding?: string;
    startLine?: number;
    endLine?: number;
  }): Promise<string | null> => {
    const bytes = await this.readBinaryFile(options);
    if (bytes === null) return null;
    return sliceLines(decodeText(bytes, options.encoding), options.startLine, options.endLine);
  };

  writeBinaryFile = async ({ path, content, abortSignal }: { path: string; content: Uint8Array; abortSignal?: AbortSignal }): Promise<void> => {
    await this.client.write_file(this.sandboxId, this.path(path), content, { signal: abortSignal });
  };

  writeFile = async ({ path, content, abortSignal }: { path: string; content: ReadableStream<Uint8Array>; abortSignal?: AbortSignal }): Promise<void> => {
    await this.writeBinaryFile({ path, content: await bytesOf(content, abortSignal), abortSignal });
  };

  writeTextFile = async ({ path, content, encoding, abortSignal }: { path: string; content: string; encoding?: string; abortSignal?: AbortSignal }): Promise<void> => {
    await this.writeBinaryFile({ path, content: encodeText(content, encoding), abortSignal });
  };

  stat = async ({ path, abortSignal }: { path: string; abortSignal?: AbortSignal }): Promise<SandboxFileStat | null> => {
    const absolute = this.path(path);
    let entry;
    try {
      entry = await this.client.stat_file(this.sandboxId, absolute, { signal: abortSignal });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    if (entry.type === 'file') return { type: 'file', size: entry.size_bytes };
    if (entry.type === 'dir') return { type: 'directory', size: entry.size_bytes };
    if (entry.type !== 'symlink') return { type: 'other', size: entry.size_bytes };
    // stat follows symlinks: ask the sandbox what the link points at.
    const result = await this.client.run_command(this.sandboxId, ['stat', '-L', '-c', '%F|%s', '--', absolute], {
      signal: abortSignal,
    });
    if (result.exit_code !== 0) return null; // a dangling link
    const [kind = '', size = '0'] = result.stdout.trim().split('|');
    const type = kind.includes('directory') ? 'directory' : kind.includes('regular') ? 'file' : 'other';
    return { type, size: Number(size) };
  };

  listDirectory = async ({ path, abortSignal }: { path: string; abortSignal?: AbortSignal }): Promise<SandboxDirectoryEntry[] | null> => {
    const absolute = this.path(path);
    let listing;
    try {
      listing = await this.client.list_files(this.sandboxId, absolute, { signal: abortSignal });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    return listing.entries.map((entry) => ({
      name: entry.name,
      type: entry.type === 'dir' ? 'directory' : entry.type,
    }));
  };

  deleteFile = async ({ path, abortSignal }: { path: string; abortSignal?: AbortSignal }): Promise<boolean> => {
    const absolute = this.path(path);
    let entry;
    try {
      entry = await this.client.stat_file(this.sandboxId, absolute, { signal: abortSignal });
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
    if (entry.type === 'dir') throw new Error(`${absolute} is a directory: deleteFile only deletes files`);
    try {
      const result = await this.client.delete_file(this.sandboxId, absolute, { signal: abortSignal });
      return result.deleted;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  };

  run = async (options: SandboxRunOptions): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    stdoutLength?: number;
    stderrLength?: number;
  }> => {
    const { abortSignal, maxOutputLength } = options;
    abortSignal?.throwIfAborted();
    const stdout = new OutputCapture(maxOutputLength ?? Number.POSITIVE_INFINITY);
    const stderr = new OutputCapture(maxOutputLength ?? Number.POSITIVE_INFINITY);
    const stream = this.client.stream_command(
      this.sandboxId,
      shellArgs(options.command),
      {
        cwd: this.path(options.workingDirectory ?? '.'),
        env: options.env,
        timeout_s: COMMAND_TIMEOUT_S,
        encoding: 'utf8',
      },
      { onStdout: (text) => stdout.append(text), onStderr: (text) => stderr.append(text) },
    );
    const done = await this.untilDone(stream, abortSignal);
    return {
      exitCode: done.exit_code,
      stdout: stdout.value,
      stderr: stderr.value,
      ...(maxOutputLength === undefined ? {} : { stdoutLength: stdout.length, stderrLength: stderr.length }),
    };
  };

  spawn = (async (options: SandboxSpawnOptions): Promise<SandboxProcess | WritableSandboxProcess> => {
    const { abortSignal } = options;
    abortSignal?.throwIfAborted();
    let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
    let stderrController!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start: (c) => void (stdoutController = c) });
    const stderr = new ReadableStream<Uint8Array>({ start: (c) => void (stderrController = c) });
    const push = (controller: ReadableStreamDefaultController<Uint8Array>, base64: string) => {
      try {
        controller.enqueue(new Uint8Array(Buffer.from(base64, 'base64')));
      } catch {
        // The reader cancelled the stream; the output is not wanted.
      }
    };

    const stream = this.client.stream_command(
      this.sandboxId,
      shellArgs(options.command),
      {
        cwd: this.path(options.workingDirectory ?? '.'),
        env: options.env,
        timeout_s: COMMAND_TIMEOUT_S,
        encoding: 'base64',
        stdin: options.stdin === true,
        resumable: true,
      },
      { onStdout: (b64) => push(stdoutController, b64), onStderr: (b64) => push(stderrController, b64) },
    );

    let killed = false;
    const kill = async () => {
      if (killed) return;
      killed = true;
      stream.kill();
    };
    const onAbort = () => void kill();
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    const close = (controller: ReadableStreamDefaultController<Uint8Array>, error?: unknown) => {
      try {
        if (error === undefined) controller.close();
        else controller.error(error);
      } catch {
        // Already closed or cancelled.
      }
    };
    const exit = stream.done.then(
      (done) => {
        close(stdoutController);
        close(stderrController);
        return { exitCode: done.exit_code };
      },
      (error: unknown) => {
        close(stdoutController, error);
        close(stderrController, error);
        throw error;
      },
    );
    exit.finally(() => abortSignal?.removeEventListener('abort', onAbort)).catch(() => {});

    const process: SandboxProcess = { stdout, stderr, wait: () => exit, kill };
    if (options.stdin !== true) return process;
    const stdin = new WritableStream<Uint8Array>({
      write: (chunk) => stream.write(chunk),
      close: () => stream.end(),
      abort: () => void kill(),
    });
    return { ...process, stdin };
  }) as SandboxSession['spawn'];

  /** The command's end; an abort kills it and rejects with the signal's reason. */
  private async untilDone(
    stream: ReturnType<Groundbox['stream_command']>,
    abortSignal: AbortSignal | undefined,
  ): Promise<{ exit_code: number }> {
    if (!abortSignal) return stream.done;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        stream.kill();
        reject(abortError(abortSignal));
      };
      abortSignal.addEventListener('abort', onAbort, { once: true });
      stream.done.then(resolve, reject).finally(() => abortSignal.removeEventListener('abort', onAbort));
    });
  }
}
