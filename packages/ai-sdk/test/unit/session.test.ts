import { HarnessSandboxAuthenticationError } from '@ai-sdk/harness';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  createGroundboxNetworkSandboxSession,
  createGroundboxSandboxSession,
  egressOf,
  GroundboxSandboxSession,
  PREVIEW_TOKEN_HEADER,
  resumeGroundboxNetworkSandboxSession,
  SANDBOX_ID_METADATA_KEY,
  templateLabel,
} from '../../src/index.js';
import { apiError, FakeGroundbox, fakeSandbox } from './fake-groundbox.js';

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

describe('GroundboxSandboxSession', () => {
  let fake: FakeGroundbox;
  let session: GroundboxSandboxSession;

  beforeEach(() => {
    fake = new FakeGroundbox();
    fake.sandboxes.set('sbx_1', fakeSandbox({ id: 'sbx_1' }));
    session = new GroundboxSandboxSession(fake.asClient(), 'sbx_1', '/home/runner');
  });

  it('describes the sandbox', () => {
    expect(session.description).toContain('sbx_1');
    expect(session.description).toContain('/home/runner');
  });

  it('writes and reads text, bytes and streams, resolving relative paths', async () => {
    await session.writeTextFile({ path: 'notes.txt', content: 'one\ntwo\nthree\nfour' });
    expect(fake.files.has('/home/runner/notes.txt')).toBe(true);
    expect(await session.readTextFile({ path: '/home/runner/notes.txt' })).toBe('one\ntwo\nthree\nfour');
    expect(await session.readTextFile({ path: 'notes.txt', startLine: 2, endLine: 3 })).toBe('two\nthree');
    expect(await session.readTextFile({ path: 'notes.txt', startLine: 3 })).toBe('three\nfour');

    await session.writeBinaryFile({ path: '/tmp/b.bin', content: new Uint8Array([1, 2, 3]) });
    expect(await session.readBinaryFile({ path: '/tmp/b.bin' })).toEqual(new Uint8Array([1, 2, 3]));

    await session.writeFile({ path: 'stream.txt', content: new Response('streamed').body! });
    expect(await text((await session.readFile({ path: 'stream.txt' }))!)).toBe('streamed');
  });

  it('writes other text encodings', async () => {
    await session.writeTextFile({ path: 'l.txt', content: 'é', encoding: 'latin1' });
    expect(fake.files.get('/home/runner/l.txt')).toEqual(new Uint8Array([0xe9]));
    expect(await session.readTextFile({ path: 'l.txt', encoding: 'latin1' })).toBe('é');
  });

  it('answers null for files that are not there', async () => {
    expect(await session.readFile({ path: 'nope' })).toBeNull();
    expect(await session.readBinaryFile({ path: 'nope' })).toBeNull();
    expect(await session.readTextFile({ path: 'nope' })).toBeNull();
    expect(await session.stat({ path: 'nope' })).toBeNull();
    expect(await session.listDirectory({ path: 'nope' })).toBeNull();
    expect(await session.deleteFile({ path: 'nope' })).toBe(false);
  });

  it('stats files, directories and what symlinks point at', async () => {
    fake.files.set('/home/runner/a.txt', new Uint8Array(5));
    fake.symlinks.set('/home/runner/link', '/home/runner/a.txt');
    fake.symlinks.set('/home/runner/dirlink', '/tmp');
    fake.symlinks.set('/home/runner/dangling', '/nowhere');
    expect(await session.stat({ path: 'a.txt' })).toEqual({ type: 'file', size: 5 });
    expect(await session.stat({ path: '/tmp' })).toEqual({ type: 'directory', size: 4096 });
    expect(await session.stat({ path: 'link' })).toEqual({ type: 'file', size: 5 });
    expect(await session.stat({ path: 'dirlink' })).toEqual({ type: 'directory', size: 4096 });
    expect(await session.stat({ path: 'dangling' })).toBeNull();
  });

  it('lists a directory without following symlinks', async () => {
    fake.dirs.add('/home/runner/src');
    fake.files.set('/home/runner/a.txt', new Uint8Array(1));
    fake.symlinks.set('/home/runner/link', '/home/runner/a.txt');
    const entries = await session.listDirectory({ path: '.' });
    expect(entries).toEqual(
      expect.arrayContaining([
        { name: 'src', type: 'directory' },
        { name: 'a.txt', type: 'file' },
        { name: 'link', type: 'symlink' },
      ]),
    );
    await expect(session.listDirectory({ path: 'a.txt' })).rejects.toThrow();
  });

  it('deletes files and refuses directories', async () => {
    fake.files.set('/home/runner/a.txt', new Uint8Array(1));
    expect(await session.deleteFile({ path: 'a.txt' })).toBe(true);
    expect(fake.files.has('/home/runner/a.txt')).toBe(false);
    await expect(session.deleteFile({ path: '/tmp' })).rejects.toThrow(/directory/);
  });

  it('runs a command in the shell, in the working directory, with env', async () => {
    fake.onStream = async (command, io) => {
      io.stdout(`ran ${command}\n`);
      io.stderr('warn\n');
      return 3;
    };
    const result = await session.run({ command: 'echo hi', workingDirectory: 'src', env: { A: '1' } });
    expect(result).toEqual({ exitCode: 3, stdout: 'ran echo hi\n', stderr: 'warn\n' });
    const [, args, options] = fake.callsOf('stream_command')[0]!;
    expect((args as string[]).slice(0, 2)).toEqual(['sh', '-c']);
    expect(options).toMatchObject({ cwd: '/home/runner/src', env: { A: '1' }, encoding: 'utf8' });
  });

  it('keeps output to maxOutputLength and says how long it was', async () => {
    fake.onStream = async (_command, io) => {
      io.stdout('0123456789');
      io.stdout('abcdef');
      return 0;
    };
    const result = await session.run({ command: 'x', maxOutputLength: 4 });
    expect(result).toEqual({ exitCode: 0, stdout: '0123', stderr: '', stdoutLength: 16, stderrLength: 0 });
  });

  it('kills a run when it is aborted', async () => {
    fake.onStream = () => new Promise(() => {});
    const controller = new AbortController();
    const running = session.run({ command: 'sleep 100', abortSignal: controller.signal });
    controller.abort(new Error('stop'));
    await expect(running).rejects.toThrow('stop');
    expect(fake.callsOf('stream.kill')).toHaveLength(1);
  });

  it('spawns a process with stdout, stderr and stdin', async () => {
    fake.onStream = async (_command, io) => {
      for (;;) {
        const line = await io.readStdin();
        if (line === null) break;
        io.stdout(line.toUpperCase());
      }
      io.stderr('bye');
      return 0;
    };
    const process = await session.spawn({ command: 'cat', stdin: true });
    const writer = process.stdin.getWriter();
    await writer.write(new TextEncoder().encode('hello '));
    await writer.write(new TextEncoder().encode('world'));
    await writer.close();
    const [stdout, stderr, exit] = await Promise.all([text(process.stdout), text(process.stderr), process.wait()]);
    expect(stdout).toBe('HELLO WORLD');
    expect(stderr).toBe('bye');
    expect(exit).toEqual({ exitCode: 0 });
    const [, , options] = fake.callsOf('stream_command')[0]!;
    expect(options).toMatchObject({ encoding: 'base64', stdin: true });
  });

  it('kills a spawned process once, however often kill is called', async () => {
    fake.onStream = () => new Promise(() => {});
    const process = await session.spawn({ command: 'sleep 100' });
    await process.kill();
    await process.kill();
    expect(fake.callsOf('stream.kill')).toHaveLength(1);
    expect(await process.wait()).toEqual({ exitCode: 137 });
    expect(await text(process.stdout)).toBe('');
  });
});

describe('createGroundboxNetworkSandboxSession', () => {
  let fake: FakeGroundbox;
  beforeEach(() => {
    fake = new FakeGroundbox();
  });

  it('starts a sandbox, waits for it and reads its working directory', async () => {
    const session = await createGroundboxNetworkSandboxSession({ client: fake.asClient(), spec: { cpus: 2 } });
    expect(session.id).toBe('sbx_fake1');
    expect(session.defaultWorkingDirectory).toBe('/home/runner');
    expect(fake.sandboxes.get('sbx_fake1')!.status).toBe('running');
    expect(fake.callsOf('create_sandbox')[0]![0]).toMatchObject({ cpus: 2 });
  });

  it('keeps the caller sandboxId in metadata and refuses a second one', async () => {
    const session = await createGroundboxNetworkSandboxSession({ client: fake.asClient(), sandboxId: 'chat-42' });
    expect(session.id).toBe('chat-42');
    expect(fake.sandboxes.get('sbx_fake1')!.metadata[SANDBOX_ID_METADATA_KEY]).toBe('chat-42');
    await expect(createGroundboxNetworkSandboxSession({ client: fake.asClient(), sandboxId: 'chat-42' })).rejects.toThrow(/already exists/);
  });

  it('exposes ports and gives private previews their token', async () => {
    const session = await createGroundboxNetworkSandboxSession({ client: fake.asClient(), ports: [3000] });
    expect(session.ports).toEqual([3000]);
    const endpoint = await session.getPortEndpoint({ port: 3000, protocol: 'ws' });
    expect(endpoint.url).toBe('wss://3000-sbx_fake1.groundbox.app/');
    expect(endpoint.headers).toEqual({ [PREVIEW_TOKEN_HEADER]: 'tok_3000' });
    // The preview made at the start is reused.
    expect(fake.callsOf('expose_port')).toHaveLength(1);
  });

  it('gives public previews no token', async () => {
    const session = await createGroundboxNetworkSandboxSession({ client: fake.asClient(), ports: [8080], publicPorts: true });
    expect(await session.getPortEndpoint({ port: 8080 })).toEqual({ url: 'https://8080-sbx_fake1.groundbox.app/' });
  });

  it('replaces the ports', async () => {
    const session = await createGroundboxNetworkSandboxSession({ client: fake.asClient(), ports: [3000, 4000] });
    await session.setPorts!([4000, 5000]);
    expect(session.ports).toEqual([4000, 5000]);
    expect(fake.callsOf('delete_preview')).toEqual([['sbx_fake1', 3000]]);
  });

  it('turns network policies into egress rules', async () => {
    expect(egressOf({ mode: 'allow-all' })).toEqual({ allow_hosts: null, deny_hosts: null });
    expect(egressOf({ mode: 'deny-all' })).toEqual({ allow_hosts: [], deny_hosts: null });
    expect(
      egressOf({ mode: 'custom', allowedHosts: ['api.anthropic.com', '*.github.com'], allowedCIDRs: ['10.0.0.0/8'], deniedCIDRs: ['169.254.169.254/32'] }),
    ).toEqual({ allow_hosts: ['api.anthropic.com', '*.github.com', '10.0.0.0/8'], deny_hosts: ['169.254.169.254/32'] });
    expect(() => egressOf({ mode: 'custom', allowedCIDRs: ['fd00::/8'] })).toThrow(/IPv4/);

    const session = await createGroundboxNetworkSandboxSession({ client: fake.asClient() });
    await session.setNetworkPolicy!({ mode: 'deny-all' });
    expect(fake.callsOf('set_egress')[0]).toEqual(['sbx_fake1', { allow_hosts: [], deny_hosts: null }]);
  });

  it('stops and destroys, both more than once', async () => {
    const session = await createGroundboxNetworkSandboxSession({ client: fake.asClient() });
    await session.stop();
    await session.stop();
    expect(fake.sandboxes.get('sbx_fake1')!.status).toBe('shut_down');
    await session.destroy();
    fake.sandboxes.delete('sbx_fake1');
    await session.destroy();
  });

  it('gives a restricted view with no lifecycle', async () => {
    const session = await createGroundboxNetworkSandboxSession({ client: fake.asClient() });
    const restricted = session.restricted() as unknown as Record<string, unknown>;
    expect(restricted.stop).toBeUndefined();
    expect(restricted.setNetworkPolicy).toBeUndefined();
    expect(typeof restricted.run).toBe('function');
  });

  it('builds a template once and starts later sessions from its snapshot', async () => {
    const prepared: string[] = [];
    const template = {
      identity: 'node-tools@1',
      prepare: async ({ session }: { session: { run: (o: { command: string }) => PromiseLike<unknown> } }) => {
        prepared.push('yes');
        await session.run({ command: 'npm i -g tool' });
      },
    };
    const first = await createGroundboxNetworkSandboxSession({ client: fake.asClient(), template, spec: { cpus: 4 } });
    expect(prepared).toEqual(['yes']);
    const label = templateLabel(template, { cpus: 4 });
    expect(fake.callsOf('keep_snapshot')[0]![0]).toEqual({ sandbox_id: first.id, label });

    const second = await createGroundboxNetworkSandboxSession({ client: fake.asClient(), template, spec: { cpus: 4 } });
    expect(prepared).toEqual(['yes']);
    expect(second.id).not.toBe(first.id);
    const spec = fake.callsOf('create_sandbox')[1]![0] as Record<string, unknown>;
    expect(spec.snapshot_id).toBe(fake.snapshots[0]!.id);
    expect(spec.cpus).toBeUndefined();

    // Another machine is another template.
    expect(templateLabel(template, { cpus: 8 })).not.toBe(label);
  });

  it('deletes the sandbox when preparing the template fails', async () => {
    const template = { identity: 'broken', prepare: async () => Promise.reject(new Error('npm failed')) };
    await expect(createGroundboxNetworkSandboxSession({ client: fake.asClient(), template })).rejects.toThrow('npm failed');
    expect(fake.sandboxes.get('sbx_fake1')!.status).toBe('stopped');
    expect(fake.snapshots).toHaveLength(0);
  });

  it('says what to do about a refused key', async () => {
    fake.failNext.set('create_sandbox', apiError('unauthorized', 401));
    await expect(createGroundboxNetworkSandboxSession({ client: fake.asClient() })).rejects.toBeInstanceOf(HarnessSandboxAuthenticationError);
  });
});

describe('resumeGroundboxNetworkSandboxSession', () => {
  let fake: FakeGroundbox;
  beforeEach(() => {
    fake = new FakeGroundbox();
  });

  it('finds a sandbox by its caller sandboxId and resumes it when paused', async () => {
    await createGroundboxNetworkSandboxSession({ client: fake.asClient(), sandboxId: 'chat-1' });
    fake.sandboxes.get('sbx_fake1')!.status = 'paused';
    const session = await resumeGroundboxNetworkSandboxSession({ client: fake.asClient(), sandboxId: 'chat-1' });
    expect(session.id).toBe('chat-1');
    expect(fake.sandboxes.get('sbx_fake1')!.status).toBe('running');
    expect(fake.callsOf('resume_sandbox')).toHaveLength(1);
  });

  it('boots a shut-down sandbox by its Groundbox id', async () => {
    const created = await createGroundboxNetworkSandboxSession({ client: fake.asClient() });
    await created.stop();
    const session = await resumeGroundboxNetworkSandboxSession({ client: fake.asClient(), sandboxId: created.id });
    expect(session.id).toBe(created.id);
    expect(fake.sandboxes.get(created.id)!.status).toBe('running');
    expect(fake.callsOf('start_sandbox')).toHaveLength(1);
  });

  it('never creates a sandbox it cannot find', async () => {
    await expect(resumeGroundboxNetworkSandboxSession({ client: fake.asClient(), sandboxId: 'missing' })).rejects.toThrow(/No Groundbox sandbox/);
    await expect(resumeGroundboxNetworkSandboxSession({ client: fake.asClient(), sandboxId: 'sbx_gone' })).rejects.toThrow(/No Groundbox sandbox/);
    expect(fake.callsOf('create_sandbox')).toHaveLength(0);
  });

  it('refuses a sandbox that has ended', async () => {
    fake.sandboxes.set('sbx_old', fakeSandbox({ id: 'sbx_old', status: 'stopped' }));
    await expect(resumeGroundboxNetworkSandboxSession({ client: fake.asClient(), sandboxId: 'sbx_old' })).rejects.toThrow(/stopped/);
  });
});

describe('createGroundboxSandboxSession', () => {
  it('wraps a sandbox you already have', async () => {
    const fake = new FakeGroundbox();
    fake.sandboxes.set('sbx_mine', fakeSandbox({ id: 'sbx_mine' }));
    const session = await createGroundboxSandboxSession({ client: fake.asClient(), sandboxId: 'sbx_mine' });
    await session.writeTextFile({ path: 'x.txt', content: 'x' });
    expect(fake.files.has('/home/runner/x.txt')).toBe(true);
  });
});
