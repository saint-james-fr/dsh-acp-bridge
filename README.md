# dsh-acp-bridge

Expose [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) skills in ACP clients such as [T3 Code](https://github.com/pingdotgg/t3code).

`dsh-acp-bridge` is a tiny ACP stdio proxy around `dsh --profile acp`. It adds the skill catalog that DeepSeek Harness's automation-only ACP server omits, and translates ACP clients' `$skill-name` skill chips into DeepSeek Harness's native `/skill-name` invocation.

## The problem

DeepSeek Harness already discovers local skills from disk and can invoke them with `/skill-name`, but its shipped ACP server (`@deepseek-ai/dsh-acp`, `dsh --profile acp`) is intentionally automation-only and never emits ACP `session/update` → `available_commands_update`.

ACP v1 has no separate `skills` array: clients build their skills/command menu from `available_commands_update`. So in T3 Code (and other ACP clients that rely on that notification), starting a DeepSeek Harness thread shows an empty `$` skill picker even though the model still has the skills internally.

This is a known upstream gap:

- DeepSeek Harness Discussion [#6322](https://github.com/deepseek-ai/deepseek-harness/discussions/6322) — ACP `session/new` never sends `available_commands_update`, so ACP clients show an empty command/skill palette.
- T3 Code issues [#24375](https://github.com/pingdotgg/t3code/issues/24375) and [#26460](https://github.com/pingdotgg/t3code/issues/26460) — ACP Registry provider skills missing from the picker.
- Paseo issue [#4759](https://github.com/getpaseo/paseo/issues/4759) and Codync issue [#1105](https://github.com/leepokai/Codync/issues/1105) — other ACP clients hitting the same behavior.

## What the bridge does

```
ACP client (T3 Code, Zed, …)  <-- NDJSON/stdio -->  dsh-acp-bridge  <-- subprocess -->  dsh --profile acp
```

1. Proxies all JSON-RPC messages unchanged between the client and `dsh --profile acp`.
2. After `session/new` and `session/resume`, discovers user-invocable skills from the same roots DeepSeek Harness scans:
   - `<projectRoot>/.dsh/skills`
   - `<projectRoot>/.agents/skills`
   - `~/.dsh/skills` (skipping `.system`)
   - `~/.agents/skills`
   - `$DSH_BUNDLED_SKILL_DIR` when set
3. Sends a standard ACP `session/update` with `available_commands_update`, advertising each skill as `$<name>` with its description so the client populates its skills menu.
4. Before forwarding `session/prompt`, rewrites known `$skill-name` tokens to `/skill-name` so DeepSeek Harness injects the skill via its native user-invocation gesture.
5. Passes everything else through untouched: models, configuration options, MCP servers, permissions, tool updates, session resume/persistence.

## Requirements

- Node.js 20+ (tested on Node 24)
- DeepSeek Harness installed, with `dsh --profile acp` able to start
- An ACP client that consumes `available_commands_update` (tested with T3 Code 0.1.16)
- Tested with DeepSeek Harness `0.3.0-rc.4` on macOS (arm64); should work anywhere `dsh --profile acp` works

## Install

### Option A — suggested: hijack the `dsh` command on PATH

This keeps T3 Code's existing DeepSeek provider config (`commandPath: "dsh"`, `commandArgs: ["--profile", "acp"]`) working unchanged. T3 also checks the executable basename `dsh` to isolate its probe sessions; this launcher preserves that.

```sh
./install.sh
```

What the installer does:

- saves the existing `~/.local/bin/dsh` launcher as `~/.local/bin/dsh-real` (or links the real `dsh` found on PATH);
- installs the bridge under `~/.local/share/dsh-acp-bridge/`;
- replaces `~/.local/bin/dsh` with a launcher that:
  - runs the bridge when invoked with `--profile acp` / `--profile=acp`;
  - passes every other invocation (`dsh web`, `dsh tui`, `dsh --help`, …) straight through to `dsh-real`.

Make sure `~/.local/bin` is on your `PATH` (it usually is for DeepSeek Harness CLI installs).

After installing, refresh/re-probe the provider in your ACP client. In T3 Code:

- open a new DeepSeek Harness thread, or
- restart the background service (`t3 service restart`) or T3 Code app so it re-probes;
- type `$` in the composer: your skills should now be listed.

If you use a local ACP command or self-hosted T3 server, ensure the provider config still has `commandPath: "dsh"` and `commandArgs: ["--profile", "acp"]`.

### Option B — point an ACP client directly at this repo's launcher

If you do not want to touch `~/.local/bin/dsh`, configure your ACP client to spawn the launcher in this repo directly:

```text
command: /absolute/path/to/dsh-acp-bridge/bin/dsh
args: --profile acp
```

`bin/dsh` resolves the real `dsh` from `PATH` (skipping itself), or from `DSH_REAL_BIN=/path/to/real/dsh` if set.

For T3 Code specifically, the local ACP command config would be:

```json
{
  "source": "local",
  "commandPath": "/absolute/path/to/dsh-acp-bridge/bin/dsh",
  "commandArgs": ["--profile", "acp"]
}
```

## Verify

Run a raw ACP handshake against the wrapper and look for the injected update:

```sh
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"probe","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"'"$PWD"'","mcpServers":[]}}' |
  dsh --profile acp
```

Expected: an `initialize` response, a `session/new` response, then a notification like:

```json
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"...","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"$my-skill","description":"..."}]}}}
```

Then in T3 Code, typing `$` in a DeepSeek Harness thread should list your user-invocable skills, and selecting one should send its instructions to the model.

Run the unit/protocol proxy tests with:

```sh
npm test
```

## Uninstall

```sh
./install.sh --uninstall
```

This removes the bridge and restores the saved `dsh-real` launcher to `~/.local/bin/dsh`.

## Behavior and limitations

- Skill discovery runs synchronously at `session/new` and `session/resume`; there is no filesystem watcher. New or changed skills appear in the next session.
- Only skills are advertised (`$name` commands); DeepSeek Harness slash commands such as `/compact` are not forwarded or advertised.
- Skills with `user-invocable: false` are omitted. Skills with `disable-model-invocation: true` are still user-invocable and remain available via `/name`.
- `$skill-name` rewriting only applies to known discovered skill names and adds whitespace boundaries when needed so DeepSeek Harness recognizes the `/name` gesture.
- Skill discovery mirrors DSH's roots and 1 MB max skill file size; invalid frontmatter is skipped silently.
- This is a local stdio shim, not an upstream fix. If DeepSeek Harness adds ACP command/skill advertisements or T3 Code adds filesystem skill discovery for ACP providers, this bridge should become unnecessary.

## Development

```sh
npm test        # node:test protocol tests
node src/index.mjs --profile acp  # run the bridge directly
```

Repository layout:

- `src/index.mjs` — proxy, frontmatter parser, skill discovery, prompt rewriting
- `bin/dsh` — POSIX launcher (keeps the `dsh` basename)
- `install.sh` — install/uninstall helper for `~/.local/bin/dsh`
- `test/bridge.test.mjs` — protocol + rewrite tests against a fake ACP server

## License

MIT — see [LICENSE](./LICENSE).

Not affiliated with or endorsed by DeepSeek or T3 Code.

## GitHub topics

Suggested repository topics:
`deepseek-harness`, `deepseek`, `dsh`, `acp`, `agent-client-protocol`, `t3code`, `t3-code`, `agent-skills`, `claude-skills`, `skills`, `ai-agents`, `bridge`
