# opencode-commentary

An [OpenCode](https://opencode.ai) server plugin that keeps agent commentary concrete and proactive.

By default it works like most agent harnesses: it injects a short commentary policy, tracks progress within the current user turn, and sends a reminder after about 120 seconds or 8 tool-call rounds without a new update. Strict enforcement is on by default: it requires a fresh, substantive visible update before a tool batch can run. Set `guard: false` (or `OPENCODE_COMMENTARY_GUARD=0` / `OPENCODE_COMMENTARY_GUARD_DISABLE=1`) to use the non-blocking advisory mode instead. A throttled local desktop heartbeat notification can also show that tools are still running.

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
| `guard` | `true` | `OPENCODE_COMMENTARY_GUARD=0` / `OPENCODE_COMMENTARY_GUARD_DISABLE=1` | Strict pre-tool progress enforcement (opt-out; `OPENCODE_COMMENTARY_GUARD=1` remains accepted). |
| `agents` | `["build", "plan"]` | — | Agents to which the plugin applies. |
| `maxRounds` / `maxSteps` | `8` | `OPENCODE_COMMENTARY_MAX_ROUNDS` | Tool rounds before an update reminder is due. |
| `maxSeconds` | `120` | `OPENCODE_COMMENTARY_MAX_SECONDS` | Elapsed time before an update reminder is due. |
| `maxViolations` | `3` | `OPENCODE_COMMENTARY_MAX_VIOLATIONS` | Failed progress checks before pausing the turn (guard mode only). |
| `minInterval` | `20` | `OPENCODE_COMMENTARY_MIN_INTERVAL` | Minimum seconds between progress updates. |
| `targetInterval` | `60` | `OPENCODE_COMMENTARY_TARGET_INTERVAL` | Target interval for proactive updates. |
| `initialUpdate` | `true` | — | Require a visible opening update before the first tool call of each turn. |
| `milestoneUpdates` | `true` | — | Prompt updates after edits, checks, background jobs and plan changes. |
| `failureUpdates` | `true` | — | Prompt updates after failed tools or non-zero exits. |
| `deduplicate` | `true` | — | Ignore repeated status text. |
| `rejectFiller` | `true` | — | Reject short filler updates. |
| `logPath` | — | `OPENCODE_COMMENTARY_LOG` | Optional log file path. |
| `heartbeat` | `true` | `OPENCODE_COMMENTARY_HEARTBEAT=0` | Enable throttled desktop heartbeat notifications. |
| `heartbeatInterval` | `30` | `OPENCODE_COMMENTARY_HEARTBEAT_INTERVAL` | Heartbeat interval in seconds. |

## Notes

- Strict guard mode is enabled by default and enforces the pre-tool check, including the opening update requirement, violation limit and turn pause. Set `guard: false` to switch to the non-blocking advisory mode that only sends reminders.
- The plugin is scoped per session and agent.
- Tool output, task names, prompts and session identifiers are not injected into system text.
- On Linux desktop, heartbeat notifications use `notify-send` and close the previous notification via `gdbus` when the batch finishes.

## License

[MIT](LICENSE)
