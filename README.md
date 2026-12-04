<p align="center">
  <a href="https://groundbox.dev/sandboxes?utm_source=github&utm_medium=readme&utm_campaign=groundbox-integrations">
    <img alt="Groundbox" src="https://groundbox.dev/brand/mark.svg" width="64" height="64">
  </a>
</p>

<h1 align="center">Groundbox integrations</h1>

<p align="center">
  Give every agent its own Linux VM, inside the framework you already use.<br>
  Groundbox sandboxes for the Vercel AI SDK, OpenCode, Sandcastle, Mastra, Deep Agents, Pydantic AI,<br>
  the OpenAI Agents SDK, smolagents, Inspect and Harbor.
</p>

<p align="center">
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-d2cdc6"></a>
  <a href="https://www.npmjs.com/org/groundbox"><img alt="npm: @groundbox" src="https://img.shields.io/badge/npm-%40groundbox-e27d4e"></a>
  <a href="https://pypi.org/search/?q=groundbox"><img alt="PyPI" src="https://img.shields.io/badge/PyPI-groundbox-23211f"></a>
</p>

<p align="center">
  <a href="https://groundbox.dev/docs/sandboxes?utm_source=github&utm_medium=readme&utm_campaign=groundbox-integrations">Docs</a> ·
  <a href="https://app.groundbox.dev/signup?utm_source=github&utm_medium=readme&utm_campaign=groundbox-integrations">Get a free account</a> ·
  <a href="https://groundbox.dev/sandboxes?utm_source=github&utm_medium=readme&utm_campaign=groundbox-integrations">groundbox.dev</a>
</p>

---

Each package plugs Groundbox into one framework's own sandbox or workspace interface, the same way that framework's E2B, Daytona or Modal support works. Your agent's commands and file edits run in a Linux VM of its own, not on your machine.

## Pick your framework

| Framework | Package | Install |
| --- | --- | --- |
| [Vercel AI SDK](https://ai-sdk.dev) (tools and `HarnessAgent`) | [`@groundbox/ai-sdk`](packages/ai-sdk) | `npm install @groundbox/ai-sdk` |
| [OpenCode](https://opencode.ai) | [`@groundbox/opencode`](packages/opencode) | add `"@groundbox/opencode"` to `plugin` in `opencode.json` |
| [Sandcastle](https://github.com/mattpocock/sandcastle) | [`@groundbox/sandcastle`](packages/sandcastle) | `npm install @groundbox/sandcastle` |
| [Mastra](https://mastra.ai) | [`@groundbox/mastra`](packages/mastra) | `npm install @groundbox/mastra` |
| [Deep Agents](https://github.com/langchain-ai/deepagents) (and `dcode`) | [`langchain-groundbox`](python/deepagents) | `pip install langchain-groundbox` |
| [Pydantic AI](https://ai.pydantic.dev) | [`pydantic-ai-groundbox`](python/pydantic-ai) | `pip install pydantic-ai-groundbox` |
| [OpenAI Agents SDK](https://github.com/openai/openai-agents-python) | [`openai-agents-groundbox`](python/openai-agents) | `pip install openai-agents-groundbox` |
| [smolagents](https://github.com/huggingface/smolagents) | [`smolagents-groundbox`](python/smolagents) | `pip install smolagents-groundbox` |
| [Inspect AI](https://inspect.aisi.org.uk) | [`inspect-groundbox-sandbox`](python/inspect) | `pip install inspect-groundbox-sandbox` |
| [Harbor](https://github.com/harbor-framework/harbor) (Terminal-Bench) | [`groundbox-harbor`](python/harbor) | `pip install groundbox-harbor` |

Each folder's README has the full setup and examples.

## Quick start

1. Get an API key at [app.groundbox.dev/keys](https://app.groundbox.dev/keys?utm_source=github&utm_medium=readme&utm_campaign=groundbox-integrations), or let your agent sign itself up for a free trial with no card:

   ```bash
   npx -y @groundbox/cli signup --name my-agent
   ```

2. Set it in your shell:

   ```bash
   export GROUNDBOX_API_KEY=gbx_...
   ```

3. Install the package for your framework from the table above and follow its README.

## What each sandbox gives your agent

- **Its own VM.** Its own kernel, memory and disk. Ubuntu 24.04 with git, Python and a `runner` user with sudo.
- **Fast starts.** A sandbox is ready in about a second.
- **Fork, pause and resume.** Keep memory and disk while it's paused, or fork one moment into many copies.
- **Control what it reaches.** An egress allowlist, and secrets added to requests to one host without the value ever entering the VM.
- **Pay for what runs.** $0.04 per vCPU-hour, billed by the second. [Pricing](https://groundbox.dev/pricing?utm_source=github&utm_medium=readme&utm_campaign=groundbox-integrations)

Start free: $5 of usage, no card.

## Not using a framework?

Use Groundbox directly with the TypeScript or Python SDK, the `groundbox` CLI, the REST API or the MCP server. Docs: [groundbox.dev/docs](https://groundbox.dev/docs?utm_source=github&utm_medium=readme&utm_campaign=groundbox-integrations) · For agents: [groundbox.dev/llms.txt](https://groundbox.dev/llms.txt)

## More from Groundbox

| | |
|---|---|
| [skills](https://github.com/Ground-box/skills) | `ci-tuneup`: an agent skill that makes your GitHub Actions faster and cheaper |
| [setup-build](https://github.com/Ground-box/setup-build) | GitHub Action: Docker builds on a Groundbox builder with a layer cache kept per project |
| [benchmarks](https://github.com/Ground-box/benchmarks) | The CI runner benchmark: workflows, harness and every raw result |

## License

MIT
