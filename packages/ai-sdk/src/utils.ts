import { posix } from 'node:path';

import { HarnessSandboxAuthenticationError } from '@ai-sdk/harness';
import { GroundboxError } from '@groundbox/sdk';

/** The id the AI SDK knows this sandbox provider by. */
export const PROVIDER_ID = 'groundbox-sandbox';

/** The API's error code when `error` is a GroundboxError. */
export function errorCode(error: unknown): string | undefined {
  if (error instanceof GroundboxError) return error.code;
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return undefined;
}

/** True when the API said nothing is at that path, or no such sandbox. */
export function isNotFound(error: unknown): boolean {
  return errorCode(error) === 'not_found';
}

/** An absolute path in the sandbox; a relative one is resolved against `base`. */
export function toAbsolute(path: string, base: string): string {
  return posix.resolve(base, path);
}

/** Bytes as a ReadableStream that gives them in one chunk. */
export function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** Read a byte stream to the end, into one Uint8Array. */
export async function bytesOf(stream: ReadableStream<Uint8Array>, abortSignal?: AbortSignal): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      abortSignal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Node's name for a text encoding, or null when Node cannot encode it. */
function nodeEncoding(encoding: string): BufferEncoding | null {
  const name = encoding.toLowerCase().replace(/[^a-z0-9]/g, '');
  const known: Record<string, BufferEncoding> = {
    utf8: 'utf8',
    utf16le: 'utf16le',
    ucs2: 'utf16le',
    latin1: 'latin1',
    iso88591: 'latin1',
    binary: 'latin1',
    ascii: 'ascii',
  };
  return known[name] ?? null;
}

/** A string as bytes in `encoding` (default UTF-8). */
export function encodeText(text: string, encoding = 'utf-8'): Uint8Array {
  const node = nodeEncoding(encoding);
  if (!node) throw new RangeError(`Cannot write text as "${encoding}": use utf-8, utf-16le, latin1 or ascii`);
  return new Uint8Array(Buffer.from(text, node));
}

/** Bytes as a string in `encoding` (default UTF-8). */
export function decodeText(bytes: Uint8Array, encoding = 'utf-8'): string {
  return new TextDecoder(encoding).decode(bytes);
}

/**
 * Lines `startLine` to `endLine` (1-based, inclusive) of `text`. An end past the last line
 * reads to the end of the text.
 */
export function sliceLines(text: string, startLine?: number, endLine?: number): string {
  if (startLine === undefined && endLine === undefined) return text;
  const lines = text.split('\n');
  const start = Math.max(1, startLine ?? 1);
  const end = Math.min(lines.length, endLine ?? lines.length);
  if (end < start) return '';
  return lines.slice(start - 1, end).join('\n');
}

/** Keeps the first `max` UTF-16 code units written to it, and counts them all. */
export class OutputCapture {
  private text = '';
  length = 0;
  constructor(private readonly max: number) {}
  append(chunk: string): void {
    this.length += chunk.length;
    if (this.text.length < this.max) this.text += chunk.slice(0, this.max - this.text.length);
  }
  get value(): string {
    return this.text;
  }
}

/**
 * Turn a missing or refused API key into the harness's own authentication error, so a
 * HarnessAgent says what is wrong instead of failing on the first call.
 */
export async function withAuthenticationError<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const code = errorCode(error);
    if (code === 'unauthorized' || code === 'missing_api_key' || (error instanceof GroundboxError && error.status === 401)) {
      throw new HarnessSandboxAuthenticationError({
        message: 'Groundbox refused the API key. Set GROUNDBOX_API_KEY (a gbx_... key from https://app.groundbox.dev/keys) or pass apiKey or client.',
        sandboxProviderId: PROVIDER_ID,
        cause: error,
      });
    }
    throw error;
  }
}
