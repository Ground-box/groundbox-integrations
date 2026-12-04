/**
 * The sandbox through the AI SDK itself: generateText hands it to a tool as
 * `experimental_sandbox`. A scripted model calls the tool, so no model key is needed.
 */
import { generateText, isStepCount, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createGroundboxNetworkSandboxSession, type GroundboxNetworkSandboxSession } from '../../src/index.js';

const live = !!process.env.GROUNDBOX_API_KEY;
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

let session: GroundboxNetworkSandboxSession | undefined;
afterAll(async () => {
  await session?.destroy();
}, 60_000);

describe.skipIf(!live)('generateText with a Groundbox sandbox', () => {
  it('gives a tool the sandbox to run commands in', async () => {
    session = await createGroundboxNetworkSandboxSession({ spec: { timeout_minutes: 10, metadata: { 'ai-sdk-live-run': 'generate-text' } } });
    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'bash', input: JSON.stringify({ command: 'uname -s; echo $((6 * 7))' }) }],
          finishReason: { unified: 'tool-calls', raw: undefined },
          usage,
          warnings: [],
        },
        {
          content: [{ type: 'text', text: 'done' }],
          finishReason: { unified: 'stop', raw: undefined },
          usage,
          warnings: [],
        },
      ],
    });
    const bash = tool({
      description: 'Run a shell command in the sandbox',
      inputSchema: z.object({ command: z.string() }),
      execute: async ({ command }, { experimental_sandbox: sandbox }) => {
        if (!sandbox) throw new Error('no sandbox');
        return sandbox.run({ command });
      },
    });

    const result = await generateText({
      model,
      tools: { bash },
      prompt: 'What is 6 * 7 on Linux?',
      stopWhen: isStepCount(3),
      experimental_sandbox: session.restricted(),
    });

    expect(result.text).toBe('done');
    const output = result.steps[0]!.toolResults[0]!.output as { exitCode: number; stdout: string };
    expect(output).toMatchObject({ exitCode: 0, stdout: 'Linux\n42\n' });
  }, 180_000);
});
