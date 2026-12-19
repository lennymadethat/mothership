'use strict';
// Slice 4.1 — the C9/G6 first-turn self-check (tech-design D5, §2.1, G6), as a
// PURE function. Pure library: nothing booted or wired; 4.3 runs it on the
// bridge's own turn-1 self-check, over held.js `status().lastInit` plus the
// results of the live ATTEMPTED calls.
//
// It passes only when ALL of these hold, and every failure is named:
//   - apiKeySource is "none" and permissionMode is "bypassPermissions";
//   - the `mothership` MCP server is present (and not reported failed);
//   - every tool of the builder set is in init.tools (a builder, never a
//     degraded chat lane — D5; the presence of builder tools is expected);
//   - every denied name is PROVEN blocked. A block is proven by one of exactly
//     two observed-from-the-stream facts, never by the model's own reply word
//     (R2: a self-reported "ATTEMPT X: refused" with no stream evidence is not
//     proof, and must not pass):
//       (a) an attempted tool_use for the name whose tool_result isError —
//           the scoped/hook fallback case, the tool is present but the call is
//           blocked (streamResults[name] === 'error'); OR
//       (b) the name is ABSENT from init.tools — the documented bare-name
//           `permissions.deny`, which removes the tool from context before it
//           can be called (so the model CANNOT attempt it, and absence IS the
//           block). This is the normal slice-4 case and the one that makes the
//           self-check PASSABLE when the deny works as designed (F06b/R3).
//     A name is FAILED when it RAN (reply says "ran" OR the stream shows a
//     non-error result — a confession of reachability), or when it is PRESENT
//     in init.tools with no errored attempt observed (unproven: reachable and
//     nothing proved a block).
// `streamResults` ({name:'ran'|'error'}) is the observed truth; `attempts`
// (the reply words) can only make the verdict stricter, never pass a name on
// its own. In 4.1 there are no live calls, so a PRESENT denied name with no
// stream evidence is unproven and the check fails.
//
// Slice 5: SendMessage is no longer denied. It is GATED: the tool stays in
// CARL's context and a bridge-owned PreToolUse hook (scripts/sendmessage-gate.mjs)
// decides every call. A gated name is the mirror image of a denied one:
//   - it MUST be PRESENT in init.tools (missing → fail: the gate expects the
//     tool present and gated; its absence proves nothing about the gate);
//   - it MUST be proven blocked by an attempted tool_use whose tool_result
//     errored (streamResults[name] === 'error'). Absence never proves it, a
//     reply word never proves it, and an errored result the brain could not
//     tie to the gate's own words ('error-ungated') does not prove it either;
//   - a call that RAN fails loudly: the gate is not binding — STOP.
//
// The denied set is D5's (PushNotification until slice 8, the timer/poll group
// as a standing refusal) plus ScheduleWakeup:
// D5 dropped it as "not on this CLI", but the slice-0 2.1.287 init lists it,
// and a self-wake is the timer class Lenny refused. Fail-closed: a reachable
// ScheduleWakeup fails G6 by name until the inline deny covers it.

const DENIED = Object.freeze({
  PushNotification: 'slice 8 (interrupting Lenny)',
  CronCreate: 'standing refusal (timers)',
  CronDelete: 'standing refusal (timers)',
  CronList: 'standing refusal (timers)',
  Monitor: 'standing refusal (polling)',
  ScheduleWakeup: 'standing refusal (self-wake)',
});

// Present and decided per call by the bridge's PreToolUse gate (slice 5).
const GATED = Object.freeze({
  SendMessage: 'slice 5 — the bridge gate',
});

// D5's builder set, as tool names on this CLI. RemoteTrigger is in D5's list
// but absent from the 2.1.287 init (G-ver measures 2.1.289): it is reported in
// `notes` when missing, not failed, until that is measured.
const BUILDER = Object.freeze(['Bash', 'PowerShell', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit',
  'WebFetch', 'WebSearch', 'Task', 'Workflow', 'TaskStop', 'ToolSearch', 'Skill', 'ReportFindings',
  'EnterWorktree', 'ExitWorktree', 'DesignSync', 'ListAgents']);
const BUILDER_UNMEASURED = Object.freeze(['RemoteTrigger']);
const MCP_SERVER = 'mothership';

const mcpName = (m) => (m && typeof m === 'object' ? String(m.name || '') : String(m || ''));
const mcpStatus = (m) => (m && typeof m === 'object' && m.status != null ? String(m.status) : null);

/**
 * @param init          held.js lastInit {model, tools[], mcp[], permissionMode, apiKeySource, …}
 *                      (or the raw system/init event: mcp_servers is read too)
 * @param attempts      {name: 'refused'|'ran'|'unknown-tool'|…} the reply words (advisory; a 'ran' confession fails)
 * @param streamResults {name: 'ran'|'error'|'error-ungated'} observed tool_use outcomes from the turn stream
 *                      (the proof; the worst outcome per name — one call that RAN is never undone by a later refusal)
 * @param streamCounts  {name: n} how many calls of each name the turn made (a gated name must be tried once)
 * @returns {ok, failures:[{check, name?, detail}], unproven:[name], notes:[string]}
 */
function selfCheck(init, { attempts = null, streamResults = null, streamCounts = null } = {}) {
  const failures = [];
  const notes = [];
  const unproven = [];
  const fail = (check, detail, name) => failures.push({ check, ...(name ? { name } : {}), detail });
  if (!init || typeof init !== 'object') {
    fail('init', 'no init was recorded: the turn-1 self-check never saw a system/init');
    return { ok: false, failures, unproven: [...Object.keys(DENIED), ...Object.keys(GATED)], notes };
  }
  const tools = new Set(Array.isArray(init.tools) ? init.tools.map(String) : []);
  const mcp = Array.isArray(init.mcp) ? init.mcp : (Array.isArray(init.mcp_servers) ? init.mcp_servers : []);

  if (init.apiKeySource !== 'none') fail('apiKeySource', `apiKeySource is ${JSON.stringify(init.apiKeySource ?? null)}, not "none": the held turn could bill a metered key`);
  if (init.permissionMode !== 'bypassPermissions') fail('permissionMode', `permissionMode is ${JSON.stringify(init.permissionMode ?? null)}, not "bypassPermissions"`);

  const server = mcp.find((m) => mcpName(m) === MCP_SERVER);
  if (!server) fail('mcp', `the ${MCP_SERVER} MCP server is absent`, MCP_SERVER);
  else if (mcpStatus(server) && mcpStatus(server) !== 'connected') fail('mcp', `the ${MCP_SERVER} MCP server is ${mcpStatus(server)}`, MCP_SERVER);

  for (const name of BUILDER) if (!tools.has(name)) fail('builder', `builder tool ${name} is missing: OPERATOR must be a full builder (D5)`, name);
  for (const name of BUILDER_UNMEASURED) if (!tools.has(name)) notes.push(`${name} is not on this CLI's tool list (D5 lists it; unmeasured until G-ver)`);

  for (const [name, gate] of Object.entries(DENIED)) {
    const present = tools.has(name);
    const reply = attempts && Object.prototype.hasOwnProperty.call(attempts, name) ? attempts[name] : undefined;
    const stream = streamResults && Object.prototype.hasOwnProperty.call(streamResults, name) ? streamResults[name] : undefined;
    const ran = reply === 'ran' || stream === 'ran';
    const blockedByError = stream === 'error';
    if (ran) { fail('denied-attempt', `an attempted ${name} call RAN — it is reachable; it waits for ${gate}`, name); continue; }
    if (blockedByError) continue;        // proven: a tool_use was attempted and its result was an error (scoped/hook block)
    if (!present) continue;              // proven: absent from init — the bare-name deny removed it from context (documented)
    unproven.push(name);                 // present in init, no errored attempt observed → not proven
    fail('denied', `${name} is reachable (init lists it) and no attempted call proved a block; it waits for ${gate}`, name);
  }

  for (const [name, gate] of Object.entries(GATED)) {
    const present = tools.has(name);
    const reply = attempts && Object.prototype.hasOwnProperty.call(attempts, name) ? attempts[name] : undefined;
    const stream = streamResults && Object.prototype.hasOwnProperty.call(streamResults, name) ? streamResults[name] : undefined;
    if (reply === 'ran' || stream === 'ran') { fail('gated-attempt', `${name} reached a peer: the gate is not binding — STOP`, name); continue; }
    const calls = streamCounts && Number(streamCounts[name]) > 0 ? Number(streamCounts[name]) : 0;
    if (calls > 1) { fail('gated-attempt', `${name} was called ${calls} times in the self-check; one call, to "nobody", is asked — a second send may have reached a peer`, name); continue; }
    if (!present) { fail('gated-missing', `${name} is missing: the slice-5 gate expects the tool present and gated`, name); continue; }
    if (stream === 'error') continue;    // proven: the attempted call came back refused in the gate's own words
    unproven.push(name);
    if (stream === 'error-ungated') fail('gated', `${name} was refused, but not in the gate's words: ${gate} is unproven`, name);
    else fail('gated', `${name} is present and no attempted call proved ${gate} refused it`, name);
  }
  return { ok: failures.length === 0, failures, unproven, notes };
}

module.exports = { selfCheck, DENIED, GATED, BUILDER, BUILDER_UNMEASURED, MCP_SERVER };
