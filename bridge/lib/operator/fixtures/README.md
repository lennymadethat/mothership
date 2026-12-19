# Operator stream-json fixtures (slice 4.1)

Recorded output of a held `claude -p --input-format stream-json --output-format stream-json --verbose --replay-user-messages --include-hook-events --include-partial-messages` process, sanitized for the public `bridge.zip`. They feed the fake-claude rig and the `held.js` parser tests. Nothing here is live and nothing here is wired into the bridge.

## Provenance

- Source: the slice-0 probe kit (the feeder's `events.jsonl`, `partials.jsonl` and `sends.jsonl`), recorded on 2026-10-01 PT (2026-10-02 UTC).
- CLI 2.1.287, model `claude-sonnet-5-5`, `permissionMode: bypassPermissions`, `apiKeySource: none`, no MCP servers.
- Two source runs. The main run covers `rate-limit`, `warm-turn`, `mid-turn-merge`, `interrupt`, `peer-started-turn` and `hold-notice`. A later process started with `--resume` on the same session covers `resume-cold-first-turn`.
- Every CLI event inside each window is kept, in order, with its original millisecond offsets. The only changes are the replacements listed below.

## Line format

One JSON object per line, CRLF line endings. Each row has `t` (ms) and `dir`:

| `dir` | Meaning |
|---|---|
| `meta` | Always line 1: scenario name, source window (`window_ms`, source-run ms), what `t` is measured from, row counts and per-type event counts, and a description of the scenario. Not an event. |
| `spawn` | The command line the feeder used (`args`, `cwd`, `scrubbed`). `pid` is always `null`: a fixture never carries a process id, so the rig must create its own fake child and no recorded pid can reach a kill. |
| `in` | One stdin frame the feeder wrote (`seq`, `frame`). This is a `user` message, or (in `interrupt`) a raw `control_request` with `subtype: interrupt`. |
| `out` | One stdout NDJSON event from claude, verbatim apart from sanitization (`ev`). This includes `stream_event` partials. |
| `note` | What the slice-0 feeder measured at that moment (`echo` with `echo_ms`, `turn` with `first_event_ms`/`result_ms`/`trigger`, `peer_in`, `control_ack` with `ack_ms`, `user_other`). These are expected values for tests, not CLI output. |

`t`: in `rate-limit` and `resume-cold-first-turn` it is ms since the feeder spawned claude, so the spawn row is included. In the other fixtures it is ms since the start of the window, and the source offset is in `meta.window_ms[0]`.

The feeder wrote partials and other events to two files, both stamped to the millisecond. Where the two files share a millisecond, they are merged with one rule, which matches the order seen wherever the stamps differ: a `stream_event` comes before an `assistant` event in the same millisecond if it is that message's `message_start`, or a `content_block_start`/`content_block_delta` whose index is at or below that assistant's block. In every other tie, the event from the main events file comes first.

## Scenarios

`out` = CLI events; `in` = stdin frames; `note` = feeder measurements. Each file has one more line than the totals here, for the meta row.

| Fixture | out | in | note | spawn | What it shows |
|---|---|---|---|---|---|
| `rate-limit.jsonl` | 30 | 1 | 2 | 1 | Spawn and idle boot: `session_title_changed` arrives at +1,361 ms and no `init` comes at spawn. The first send is at +76 s, followed by a lazy `system/init`, the replay echo (+2,339 ms) and the reply. Then one `rate_limit_event` with `unifiedWindows.five_hour.utilization 0` and `seven_day.utilization 0.49` (0–1 fractions) and `resetsAt` in unix seconds, and finally `result` ri=0. |
| `warm-turn.jsonl` | 47 | 2 | 4 | 0 | Two back-to-back warm idle turns, each with its own lazy `init`, three UserPromptSubmit hooks, the echo, deltas, assistant, Stop hooks and result (ri=2, ri=3). Cumulative `total_cost_usd` goes 0.223491 → 0.2351782, which is the D9 per-turn delta pair. |
| `resume-cold-first-turn.jsonl` | 29 | 1 | 2 | 1 | A cold spawn with `--resume`: the `SessionStart:resume` hook, title at +1,689 ms, send at +1,854 ms, `init` at +2,930 ms, then echo, reply, `rate_limit_event` and result ri=0. `result_index` and `total_cost_usd` restart in a new process. One async SessionStart hook has no `hook_response` inside the window, and that is real. |
| `mid-turn-merge.jsonl` | 52 | 2 | 3 | 0 | Probe (j). Send A runs Bash `sleep 20`. Send B arrives 4.9 s later, while the tool is still running. B is echoed only after the `tool_result`, 18,092 ms after it was sent, and is answered in the same reply. There is one `result` with `num_turns: 2` and `queued_turn_count: 0`. The feeder's temporal FIFO left B pending afterwards: this is the D6 merged-close case. |
| `interrupt.jsonl` | 59 | 2 | 4 | 0 | Probe (d). A counting turn (a thinking block, then text and Bash `tool_use` twice) is followed by a stdin `control_request` interrupt. Then come `control_response` (8 ms later, `still_queued: []`), a rejected `tool_result` (`is_error`), the synthetic `[Request interrupted by user for tool use]` user line, and `result` `error_during_execution` (`is_error: true`, `terminal_reason: aborted_tools`). |
| `peer-started-turn.jsonl` | 200 | 1 | 6 | 0 | Probe (b). A stdin turn messages a peer and runs Bash sleeps, closed by ri=7. Then, while the process is idle, two peer messages arrive (`user`, `isReplay: true`, `isSynthetic: true`, `origin.kind: "peer"`). Each one starts its own turn with its own `init` and result (ri=8, ri=9), and no send is pending, so these results must mint no receipt. `command_lifecycle` started/completed brackets the peer turns. |
| `hold-notice.jsonl` | 127 | 1 | 4 | 0 | Probe (b-hold). A stdin turn messages a peer that runs in a different permission mode. A `system/informational` (`level: warning`) "held for approval" notice arrives mid-turn. After that turn's result (ri=10), a notice-started turn runs with no send and no echo (ri=11). About 296 s later the expiry notice starts another turn (ri=12). |

## What was replaced

- **Socket addresses.** Every named-pipe peer address (the `uds` scheme plus a `cc-msg-<hex>` pipe in the local pipe namespace), `init.messaging_socket_path`, and recipients in notices became `fx-sock:sock-NN`. This applies inside nested text too, such as the `<cross-session-message from=…>` wrapper. Parsers must not depend on the address scheme.
- **Session names.** The probe sessions `scratch-peer` and `scratch-prompting` became `peer-one` and `peer-two`. `OPERATOR` is kept.
- **Person's name.** It became `Alex` everywhere it appeared in replies, final `result` text and partial deltas.
- **IDs.** Every UUID became `00000000-0000-4000-8000-NNNNNNNNNNNN`, and every `msg_`/`req_`/`toolu_` id became `<kind>_fxNNNN`. 24- and 32-hex ids (for example `hopChain`) became same-length stand-ins, and task ids became `fxtaskNNN`. One map is used for all seven files, so every pairing survives: echo uuid ↔ `command_lifecycle.command_uuid`, `tool_use.id` ↔ `tool_result.tool_use_id` / `task_*.tool_use_id` / `wire_tool_inputs` keys, `hook_id` started ↔ response, and the resumed `session_id` matching the main run's.
- **Paths.** Home-folder paths became `C:\fixture\…` (`cwd`, `--settings`, `--mcp-config`, `memory_paths`, plugin paths). The Windows PowerShell system path is kept.
- **The `init` inventories.** `slash_commands` (415 originally), `skills` (353), `agents` (21) and `plugins` (41) became short neutral lists. `tools`, `capabilities`, `model`, `permissionMode`, `apiKeySource`, `claude_code_version`, `mcp_servers` and every other field are verbatim.
- **Personal hook output.** The `output`/`stdout` of a personal UserPromptSubmit hook that injects context text was replaced with a `<fixture-context>` stand-in (19 rows). Public plugin hook output is kept.
- **Thinking signatures.** These became base64 stand-ins, on both the `assistant` block and its `signature_delta`. The thinking text was already empty in the source.
- **Partial deltas.** Where a replacement changed a content block, the block's joined deltas were sanitized as a whole and re-split into the same number of `content_block_delta` events, at the same offsets. The joined text still equals the `assistant` block, and joined `input_json_delta` still parses and matches `tool_use.input`. The CLI adds extra keys to `tool_use.input` after streaming (`type`, `recipient`, `content`), and that is real.
- **Removed.** The feeder's own `run`/`sid`/`at` wrappers and its duplicate `send`/`control_send` rows (the `in` rows replace them) are gone. Slice-0 probe (a) is not included: its turn pastes a real `ListAgents` peer listing.

Kept verbatim: event types, field names, ordering, ms offsets, the `timestamp` fields, usage and cost numbers, `rate_limit_event` values, `queued_turn_count`/`result_index`/`num_turns`, and the probe prompt texts.

## Not covered (still unmeasured, see tech-design §9)

- Q-b5: a message sent during a text-only reply.
- Q-b6: two or more messages queued at once.

Only the single merged case (j) is recorded, so tests must treat any other merge as ambiguous and give it `pending-hold`, never `done` (D6).

## Check before committing a change here

Every line must parse. No string, and no raw line, may contain the owner's name, the host name, a named-pipe path, a home-folder path under the Windows users folder, or the `uds` address scheme. The raw-line check allows for JSON escaping. No UUID, API id or long hex id from the source kit may appear.
