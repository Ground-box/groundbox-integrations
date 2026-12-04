/**
 * Claude Code through the AI SDK harness, in a Groundbox sandbox. The template installs the
 * harness's bridge; the session reaches it over a private preview. The prompt runs only when
 * ANTHROPIC_API_KEY is set too.
 */
import { HarnessAgent } from '@ai-sdk/harness/agent';
import { createClaudeCode } from '@ai-sdk/harness-claude-code';
import { Groundbox } from '@groundbox/sdk';
import { afterAll, describe, expect, it } from 'vitest';

import { createGroundboxNetworkSandboxSession, templateLabel, type GroundboxNetworkSandboxSession } from '../../src/index.js';

const live = !!process.env.GROUNDBOX_API_KEY;
const withModel = !!process.env.ANTHROPIC_API_KEY;
const spec = { cpus: 2, memory_gb: 4, timeout_minutes: 20, metadata: { 'ai-sdk-live-run': `harness-${Date.now().toString(36)}` } };

// Always a plain key, so the adapter never reads this machine's own Claude login. Without a
// real key the session still starts and connects; only the prompt needs one.
const agent = new HarnessAgent({
  harness: createClaudeCode({ auth: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? 'sk-ant-placeholder' } }),
  id: 'groundbox-live',
});
const sessions: GroundboxNetworkSandboxSession[] = [];
let label: string | undefined;

afterAll(async () => {
  if (!live) return;
  for (const session of sessions) await session.destroy().catch(() => undefined);
  if (!label) return;
  const client = new Groundbox();
  const snapshots = await client.list_snapshots({ limit: 100 });
  for (const snapshot of snapshots.data.filter((s) => s.label === label)) await client.delete_snapshot(snapshot.id).catch(() => undefined);
}, 120_000);

describe.skipIf(!live)('HarnessAgent with Claude Code in a Groundbox sandbox', () => {
  it('prepares the template, starts the bridge and connects to it', async () => {
    const template = await agent.getSandboxTemplate();
    if (!template) throw new Error("Claude Code gave no sandbox template");
    label = templateLabel(template, spec);
    const sandboxSession = await createGroundboxNetworkSandboxSession({ spec, ports: [4000], template });
    sessions.push(sandboxSession);
    let endpoints = 0;
    const getPortEndpoint = sandboxSession.getPortEndpoint;
    sandboxSession.getPortEndpoint = async (options) => {
      endpoints++;
      return getPortEndpoint(options);
    };
    const session = await agent.createSession({ sandboxSession });
    // The bridge was reached through the sandbox's preview.
    expect(endpoints).toBeGreaterThan(0);
    try {
      if (withModel) {
        const result = await agent.generate({ session, prompt: 'Run `uname -s` with your shell tool and reply with only its output.' });
        expect(result.text).toContain('Linux');
      }
    } finally {
      await session.destroy();
    }
  }, 900_000);
});
