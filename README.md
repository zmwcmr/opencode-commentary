# opencode-commentary

An [OpenCode](https://opencode.ai) server plugin that keeps agent commentary concrete and proactive.

It injects a short commentary policy into the session context, tracks progress within the current user turn, and can require a fresh, substantive visible update before a tool batch is allowed to run. A throttled local desktop heartbeat notification can also show that tools are still running.

## Install

Copy `commentary.ts` into your OpenCode plugins directory:

```bash
mkdir -p ~/.config/opencode/plugins
cp commentary.ts ~/.config/opencode/plugins/commentary.ts
```

Restart OpenCode. The plugin is enabled by default for the `build` and `plan` agents.

## Configuration

Options can be passed through OpenCode's plugin configuration, or set with environment variables:

| Option | Default | Environment variable | Purpose |
| --- | --- | --- | --- |
| `enabled` | `true` | `OPENCODE_COMMENTARY_DISABLE=1` | Disable the plugin entirely. |
| `guard` | `true` | `OPENCODE_COMMENTARY_GUARD_DISABLE=1` | Disable the pre-tool progress check. |
| `agents` | `["build", "plan"]` | — | Agents to which the plugin applies. |
| `maxRounds` / `maxSteps` | `4` | `OPENCODE_COMMENTARY_MAX_ROUNDS` | Tool rounds before an update is due. |
| `maxSeconds` | `60` | `OPENCODE_COMMENTARY_MAX_SECONDS` | Elapsed time before an update is due. |
| `maxViolations` | `3` | `OPENCODE_COMMENTARY_MAX_VIOLATIONS` | Failed progress checks before pausing the turn. |
| `minInterval` | `15` | `OPENCODE_COMMENTARY_MIN_INTERVAL` | Minimum seconds between progress updates. |
| `targetInterval` | `45` | `OPENCODE_COMMENTARY_TARGET_INTERVAL` | Target interval for proactive updates. |
| `initialUpdate` | `true` | — | Suggest an opening update for substantive work. |
| `milestoneUpdates` | `true` | — | Prompt updates after edits, checks, background jobs and plan changes. |
| `failureUpdates` | `true` | — | Prompt updates after failed tools or non-zero exits. |
| `deduplicate` | `true` | — | Ignore repeated status text. |
| `rejectFiller` | `true` | — | Reject short filler updates. |
| `logPath` | — | `OPENCODE_COMMENTARY_LOG` | Optional log file path. |
| `heartbeat` | `true` | `OPENCODE_COMMENTARY_HEARTBEAT=0` | Enable throttled desktop heartbeat notifications. |
| `heartbeatInterval` | `30` | `OPENCODE_COMMENTARY_HEARTBEAT_INTERVAL` | Heartbeat interval in seconds. |

## Notes

- The plugin is scoped per session and agent.
- Tool output, task names, prompts and session identifiers are not injected into system text.
- On Linux desktop, heartbeat notifications use `notify-send` and close the previous notification via `gdbus` when the batch finishes.

## License

[MIT](LICENSE)
