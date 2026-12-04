/**
 * Live tests against the Groundbox API. They run only when GROUNDBOX_API_KEY is set, create a
 * few small sandboxes and a snapshot (billed), and delete all of them.
 *
 *   GROUNDBOX_API_KEY=gbx_... npm run test:live
 */
import { Groundbox } from '@groundbox/sdk';
import { afterAll, describe, expect, it } from 'vitest';

import {
  createGroundboxNetworkSandboxSession,
  resumeGroundboxNetworkSandboxSession,
  TEMPLATE_LABEL_PREFIX,
  templateLabel,
  type GroundboxNetworkSandboxSession,
} from '../../src/index.js';

const live = !!process.env.GROUNDBOX_API_KEY;
const run = `ai-sdk-live-${Date.now().toString(36)}`;
const spec = { timeout_minutes: 20, metadata: { 'ai-sdk-live-run': run } };
const template = {
  identity: `${run}-template`,
  prepare: async ({ session }: { session: { writeTextFile: (o: { path: string; content: string }) => PromiseLike<void> } }) => {
    await session.writeTextFile({ path: '/home/runner/prepared.txt', content: 'from the template' });
  },
};

afterAll(async () => {
  if (!live) return;
  const client = new Groundbox();
  const left = await client.list_sandboxes({ live: true, metadata: { 'ai-sdk-live-run': run } });
  for (const sandbox of left.data) await client.delete_sandbox(sandbox.id).catch(() => undefined);
  const label = templateLabel(template, spec);
  const snapshots = await client.list_snapshots({ limit: 100 });
  for (const snapshot of snapshots.data.filter((s) => s.label === label)) {
    await client.delete_snapshot(snapshot.id).catch(() => undefined);
  }
}, 120_000);

describe.skipIf(!live)('the AI SDK sandbox against Groundbox', () => {
  let session: GroundboxNetworkSandboxSession;

  it('starts a sandbox', async () => {
    session = await createGroundboxNetworkSandboxSession({ sandboxId: `${run}-main`, spec, ports: [8080] });
    expect(session.id).toBe(`${run}-main`);
    expect(session.defaultWorkingDirectory).toMatch(/^\//);
    expect(session.ports).toEqual([8080]);
  }, 180_000);

  it('reads, writes, lists and deletes files', async () => {
    await session.writeTextFile({ path: 'dir/a.txt', content: 'one\ntwo\nthree' }).catch(async () => {
      // Some file APIs want the folder first.
      await session.run({ command: 'mkdir -p dir' });
      await session.writeTextFile({ path: 'dir/a.txt', content: 'one\ntwo\nthree' });
    });
    expect(await session.readTextFile({ path: 'dir/a.txt' })).toBe('one\ntwo\nthree');
    expect(await session.readTextFile({ path: 'dir/a.txt', startLine: 2, endLine: 2 })).toBe('two');
    expect(await session.stat({ path: 'dir/a.txt' })).toEqual({ type: 'file', size: 13 });
    expect(await session.stat({ path: 'dir' })).toMatchObject({ type: 'directory' });
    await session.run({ command: 'ln -s a.txt dir/link' });
    expect(await session.stat({ path: 'dir/link' })).toEqual({ type: 'file', size: 13 });
    expect(await session.listDirectory({ path: 'dir' })).toEqual(
      expect.arrayContaining([
        { name: 'a.txt', type: 'file' },
        { name: 'link', type: 'symlink' },
      ]),
    );
    expect(await session.readTextFile({ path: 'missing.txt' })).toBeNull();
    expect(await session.stat({ path: 'missing.txt' })).toBeNull();
    expect(await session.listDirectory({ path: 'missing-dir' })).toBeNull();
    await expect(session.deleteFile({ path: 'dir' })).rejects.toThrow();
    expect(await session.deleteFile({ path: 'dir/a.txt' })).toBe(true);
    expect(await session.deleteFile({ path: 'dir/a.txt' })).toBe(false);
    const bytes = new Uint8Array([0, 1, 2, 255]);
    await session.writeBinaryFile({ path: 'b.bin', content: bytes });
    expect(await session.readBinaryFile({ path: 'b.bin' })).toEqual(bytes);
  }, 120_000);

  it('runs commands', async () => {
    const result = await session.run({ command: 'echo "$GREETING from $(pwd)"; echo err >&2; exit 3', env: { GREETING: 'hi' } });
    expect(result).toEqual({ exitCode: 3, stdout: `hi from ${session.defaultWorkingDirectory}\n`, stderr: 'err\n' });
    const inDir = await session.run({ command: 'pwd', workingDirectory: '/tmp' });
    expect(inDir.stdout).toBe('/tmp\n');
    const long = await session.run({ command: 'seq 1 1000', maxOutputLength: 10 });
    expect(long.stdout).toBe('1\n2\n3\n4\n5\n');
    expect(long.stdoutLength).toBeGreaterThan(3000);
  }, 120_000);

  it('aborts a run', async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(new Error('enough')), 2000);
    await expect(session.run({ command: 'sleep 60', abortSignal: controller.signal })).rejects.toThrow('enough');
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);

  it('spawns a process and talks to it over stdin', async () => {
    const process = await session.spawn({ command: 'tr a-z A-Z', stdin: true });
    const writer = process.stdin.getWriter();
    await writer.write(new TextEncoder().encode('hello sandbox\n'));
    await writer.close();
    const [stdout, exit] = await Promise.all([new Response(process.stdout).text(), process.wait()]);
    expect(stdout).toBe('HELLO SANDBOX\n');
    expect(exit).toEqual({ exitCode: 0 });
  }, 60_000);

  it('serves a port through its preview, with the token', async () => {
    const server = await session.spawn({
      command:
        'mkdir -p /tmp/www && echo served > /tmp/www/index.html && cd /tmp/www && (python3 -m http.server 8080 --bind 0.0.0.0 || busybox httpd -f -p 0.0.0.0:8080)',
    });
    const endpoint = await session.getPortEndpoint({ port: 8080 });
    let body = '';
    for (let i = 0; i < 30 && body !== 'served\n'; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const response = await fetch(endpoint.url, { headers: endpoint.headers }).catch(() => undefined);
      body = response?.ok ? await response.text() : '';
    }
    expect(body).toBe('served\n');
    const without = await fetch(endpoint.url, { redirect: 'manual' });
    expect(without.ok).toBe(false);
    await server.kill();
  }, 120_000);

  it('applies a network policy', async () => {
    const reach = 'curl -sS -o /dev/null -w "%{http_code}" --max-time 10 https://example.com || true';
    await session.setNetworkPolicy!({ mode: 'deny-all' });
    expect((await session.run({ command: reach })).stdout).not.toBe('200');
    await session.setNetworkPolicy!({ mode: 'custom', allowedHosts: ['example.com'] });
    expect((await session.run({ command: reach })).stdout).toBe('200');
    await session.setNetworkPolicy!({ mode: 'allow-all' });
  }, 120_000);

  it('stops, resumes with its files, and is destroyed', async () => {
    await session.writeTextFile({ path: 'kept.txt', content: 'kept' });
    await session.stop();
    await session.stop();
    const resumed = await resumeGroundboxNetworkSandboxSession({ sandboxId: `${run}-main` });
    expect(resumed.id).toBe(`${run}-main`);
    expect(await resumed.readTextFile({ path: 'kept.txt' })).toBe('kept');
    await resumed.destroy();
    await resumed.destroy();
    await expect(resumeGroundboxNetworkSandboxSession({ sandboxId: `${run}-main` })).rejects.toThrow();
  }, 300_000);

  it('builds a template once and starts the next session from its snapshot', async () => {
    expect(templateLabel(template, spec).startsWith(TEMPLATE_LABEL_PREFIX)).toBe(true);
    const first = await createGroundboxNetworkSandboxSession({ spec, template });
    expect(await first.readTextFile({ path: '/home/runner/prepared.txt' })).toBe('from the template');
    const started = Date.now();
    const second = await createGroundboxNetworkSandboxSession({ spec, template });
    const took = Date.now() - started;
    expect(second.id).not.toBe(first.id);
    expect(await second.readTextFile({ path: '/home/runner/prepared.txt' })).toBe('from the template');
    console.log(`second session from the template snapshot started in ${took} ms`);
    await first.destroy();
    await second.destroy();
  }, 600_000);
});
