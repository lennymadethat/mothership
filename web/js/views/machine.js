// Machine — live stats, processes, power, file browser, one-shot exec.
import { S, req, on, nav, sheet, confirmSheet, toast, esc, fmtBytes, fmtAgo } from '../app.js';

let unsubs = [];
export function destroy() { unsubs.forEach((u) => u()); unsubs = []; }

const pct = (v) => `${Math.round(v)}%`;
const barClass = (v) => (v > 88 ? 'hot' : v > 70 ? 'warn' : '');

export function render(el) {
  el.innerHTML = `
    <div class="section-title">${esc(S.machine || '—')}</div>
    <div class="card" id="verdictCard"><div class="sub">reading the machine…</div></div>
    <div class="gauges" id="gauges"></div>
    <div class="section-title">What's actually using it</div>
    <div class="card" id="groupsCard"><div class="sub">…</div></div>
    <div class="section-title">Claude Code processes</div>
    <div class="card" id="claudeProcs"><div class="sub">loading…</div></div>
    <div class="section-title">Info</div>
    <div class="card" id="infoCard"><div class="sub">waiting for bridge…</div></div>
    <div class="section-title">Actions</div>
    <div class="card">
      <div class="row" style="flex-wrap:wrap; gap:8px">
        <button class="btn ghost small" id="actProcs">Processes</button>
        <button class="btn ghost small" id="actFiles">Files</button>
        <button class="btn ghost small" id="actLightsOn">💡 Lights</button>
        <button class="btn ghost small" id="actLightsOff">🌙 Dark</button>
        <button class="btn ghost small" id="actLock">Lock</button>
        <button class="btn danger small" id="actRestart">Restart</button>
        <button class="btn danger small" id="actShutdown">Shut down</button>
      </div>
    </div>
    <div class="section-title">Run command (PowerShell)</div>
    <div class="card">
      <div class="row"><input id="execCmd" class="mono" placeholder="Get-Process node | Select Id,CPU"><button class="btn small" id="execGo">Run</button></div>
      <pre id="execOut" class="mono small" style="white-space:pre-wrap; max-height:280px; overflow:auto; margin:10px 0 0; display:none"></pre>
    </div>`;

  const drawStats = () => {
    const s = S.stats;
    const g = el.querySelector('#gauges');
    if (!g) return;
    if (!s) { g.innerHTML = '<div class="skeleton"></div>'; return; }
    const memPct = (s.memUsed / s.memTotal) * 100;
    const diskC = (s.disks || []).find((d) => d.name === 'C');
    const diskPct = diskC ? (diskC.used / (diskC.used + diskC.free)) * 100 : 0;
    const up = s.uptime ? `${Math.floor(s.uptime / 86400)}d ${Math.floor((s.uptime % 86400) / 3600)}h` : '—';
    // GPU comes from the overview payload, not sys.stats — an older bridge has
    // no idea what a GPU is, so the gauge is simply absent rather than zeroed.
    const gpu = OV && OV.gpu;
    const vramPct = gpu ? (gpu.usedMb / gpu.totalMb) * 100 : 0;
    g.innerHTML = `
      <div class="gauge"><div class="label">CPU</div><div class="val">${pct(s.cpu)}</div><div class="bar"><i class="${barClass(s.cpu)}" style="width:${s.cpu}%"></i></div></div>
      <div class="gauge"><div class="label">Memory</div><div class="val">${fmtBytes(s.memUsed)}</div><div class="bar"><i class="${barClass(memPct)}" style="width:${memPct}%"></i></div><div class="small muted">of ${fmtBytes(s.memTotal)}</div></div>
      ${gpu ? `<div class="gauge"><div class="label">Graphics</div><div class="val">${(gpu.usedMb / 1024).toFixed(1)}<span class="small muted"> / ${(gpu.totalMb / 1024).toFixed(1)} GB</span></div><div class="bar"><i class="${barClass(vramPct)}" style="width:${vramPct}%"></i></div><div class="small muted">${gpu.util}% busy · ${gpu.temp}°C</div></div>` : ''}
      <div class="gauge"><div class="label">Disk C:</div><div class="val">${diskC ? fmtBytes(diskC.free) : '—'}<span class="small muted"> free</span></div><div class="bar"><i class="${barClass(diskPct)}" style="width:${diskPct}%"></i></div></div>
      <div class="gauge"><div class="label">Uptime</div><div class="val">${up}</div><div class="small muted">${esc(s.hostname || '')}</div></div>`;
  };

  /* ---------------- the plain-language answer ----------------
     "15 processes, 3.5 GB" is true and useless. What Lenny actually asks is
     "can I start a big build right now, or am I about to step on AgentHub?"
     That is a verdict, so the card leads with one.                          */
  let OV = null;
  const TONE = { clear: ['#3DDC84', '✅'], tight: ['#FFB020', '⚠️'], busy: ['#FF8A2C', '⏳'], critical: ['#FF4D4D', '🛑'] };

  const drawOverview = () => {
    const c = el.querySelector('#verdictCard');
    const gc = el.querySelector('#groupsCard');
    if (!c || !gc) return;

    if (!OV) { c.innerHTML = '<div class="sub">reading the machine…</div>'; return; }
    if (OV.error) {
      c.innerHTML = `<div class="sub">${esc(OV.error)}</div>`;
      gc.innerHTML = '<div class="sub">—</div>';
      return;
    }

    const [colour, icon] = TONE[OV.verdict.level] || TONE.clear;
    c.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px">
        <span style="font-size:22px">${icon}</span>
        <strong style="font-size:18px;color:${colour}">${esc(OV.verdict.headline)}</strong>
        <span class="grow"></span>
        <button class="btn ghost small" id="ovReload">↻</button>
      </div>
      <ul style="margin:0;padding-left:18px;line-height:1.65">
        ${OV.verdict.because.map((b) => `<li class="small">${esc(b)}</li>`).join('')}
      </ul>
      ${OV.stale.length ? `<div class="row" style="margin-top:10px">
        <button class="btn small" id="ovReap">Close ${OV.stale.length} forgotten session${OV.stale.length > 1 ? 's' : ''} · free ${fmtBytes(OV.staleMem)}</button>
      </div>` : ''}`;

    c.querySelector('#ovReload').onclick = () => loadOverview(true);
    const reap = c.querySelector('#ovReap');
    if (reap) reap.onclick = async () => {
      const list = OV.stale.map((s) => `PID ${s.pid} · ${s.ageHours}h old · ${fmtBytes(s.mem)}`).join('\n');
      if (!(await confirmSheet({
        title: `Close ${OV.stale.length} idle Claude session${OV.stale.length > 1 ? 's' : ''}?`,
        body: `Nothing has touched these in over a day:\n\n${list}\n\nConversation history stays on disk and every one is resumable.`,
        confirmText: 'Close them',
      }))) return;
      try {
        const r = await req('claude.procs.kill', { pids: OV.stale.map((s) => s.pid) }, 60000);
        const killed = Object.values(r.results || {}).filter((v) => v === 'killed').length;
        toast(`Closed ${killed}/${OV.stale.length}`, killed ? 'ok' : 'err');
      } catch (e) { toast(e.message, 'err'); }
      loadOverview(true); loadClaudeProcs();
    };

    // Named groups, biggest first. Essential ones are marked so a panicking
    // operator does not start closing Windows itself to free memory.
    const total = OV.groups.reduce((s, g) => s + g.mem, 0) || 1;
    gc.innerHTML = `
      <table class="data">
        ${OV.groups.map((g) => `
          <tr>
            <td style="width:100%">
              <div><strong>${esc(g.label)}</strong>${g.essential ? ' <span class="chip mini blue">keep</span>' : ''}${g.state ? ` <span class="chip mini ${/DOWN/.test(g.state) ? 'red' : 'green'}">${esc(g.state)}</span>` : ''}</div>
              <div class="small muted">${esc(g.what)}</div>
              <div class="bar" style="margin-top:5px"><i style="width:${Math.max(1, (g.mem / total) * 100)}%"></i></div>
            </td>
            <td style="text-align:right;white-space:nowrap;vertical-align:top">
              <div>${fmtBytes(g.mem)}</div>
              <div class="small muted">${g.count} proc${g.count > 1 ? 's' : ''}</div>
            </td>
          </tr>`).join('')}
      </table>
      <div class="small muted" style="margin-top:8px">
        ${OV.procCount} processes in total.
        ${OV.gpu ? (OV.gpu.attributable ? '' : 'Windows will not say which app owns which slice of graphics memory, so the GPU bar is the whole card.') : 'nvidia-smi did not answer — graphics load unknown.'}
      </div>`;
  };

  const loadOverview = async (force) => {
    if (!S.online) { OV = { error: 'machine offline' }; drawOverview(); return; }
    try {
      // an overview missing parts (an older bridge, a fixture) must not throw: every list defaults to empty
      OV = Object.assign({ stale: [], groups: [], verdict: { level: 'clear', headline: '', detail: '', because: [] } }, (await req('sys.overview', force ? { force: true } : {}, 40000)) || {});
    } catch (e) {
      OV = { error: /unknown type/.test(e.message)
        ? 'This bridge is too old for the overview — update it from the Info card below.'
        : e.message };
    }
    drawOverview(); drawStats();
  };
  const drawInfo = () => {
    const i = S.info;
    const c = el.querySelector('#infoCard');
    if (!c) return;
    if (!i) return;
    c.innerHTML = `
      <table class="data">
        <tr><td class="muted">Host</td><td>${esc(i.hostname)} (${esc(i.user || '')})</td></tr>
        <tr><td class="muted">OS</td><td>${esc(i.platform)} ${esc(i.arch || '')}</td></tr>
        <tr><td class="muted">Node</td><td>${esc(i.node)}</td></tr>
        <tr><td class="muted">Claude Code</td><td>${esc(i.claude || 'not found')}</td></tr>
        <tr><td class="muted">Terminal</td><td>${i.pty ? 'full PTY' : 'pipe fallback'}</td></tr>
        <tr><td class="muted">Bridge</td><td>v${esc(i.bridgeVersion || '?')} <span id="bridgeUpdWrap"></span></td></tr>
      </table>`;
    drawUpdate();
  };
  // Self-update (v1.9.0): compare the hub's packed bridge version against the
  // live one; offer one tap. The bridge swaps its own files and restarts —
  // the supervisor respawns it in ~10s (kills "recycle STILL PENDING" forever).
  let hubVer = null;
  const drawUpdate = () => {
    const wrap = el.querySelector('#bridgeUpdWrap');
    if (!wrap) return;
    const live = S.info?.bridgeVersion;
    if (!hubVer || !live) { wrap.innerHTML = ''; return; }
    const verNewer = (a, b) => { const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number); for (let n = 0; n < 3; n++) { if ((pa[n] || 0) !== (pb[n] || 0)) return (pa[n] || 0) > (pb[n] || 0); } return false; };
    if (!verNewer(hubVer, live)) { wrap.innerHTML = '<span class="chip mini green">current</span>'; return; }
    wrap.innerHTML = `<button class="btn small" id="bridgeUpdBtn">⟳ Update to v${esc(hubVer)}</button>`;
    wrap.querySelector('#bridgeUpdBtn').onclick = async () => {
      if (!(await confirmSheet({
        title: `Update bridge to v${hubVer}?`,
        body: 'The bridge swaps its files from the hub and restarts itself — offline ~10 seconds, sessions and transcripts untouched. Refuses if a run is live (you can force).',
        confirmText: 'Update', danger: false,
      }))) return;
      try {
        const r = await req('bridge.update', {}, 120000);
        toast(`Updating → v${r.version} — bridge restarting…`, 'ok');
      } catch (e) {
        if (/busy/.test(e.message) && (await confirmSheet({
          title: 'Sessions are mid-run', body: `${e.message}. Force the update anyway? Live runs will be cut.`, confirmText: 'Force update',
        }))) {
          try { const r = await req('bridge.update', { force: true }, 120000); toast(`Updating → v${r.version}…`, 'ok'); }
          catch (e2) { toast(e2.message, 'err'); }
        } else toast(e.message, 'err');
      }
    };
  };
  fetch('/bridge-version.json').then((r) => r.json()).then((v) => { hubVer = v.version || null; drawUpdate(); }).catch(() => {});
  drawStats(); drawInfo();
  unsubs.push(on('stats', drawStats), on('snapshot', () => { drawStats(); drawInfo(); }));
  if (S.online) req('sys.stats').then((r) => { S.stats = r.stats; drawStats(); }).catch(() => {});

  /* claude code process manager — every open session on this machine */
  const cpCard = el.querySelector('#claudeProcs');
  // Poll handles for any wrap in flight, so the timer keeps ticking across
  // re-renders without re-requesting the whole list.
  const wrapTimers = new Map();
  // One sweep poller for the life of the view. loadClaudeProcs() re-runs on
  // every snapshot, so anything declared inside it is re-created — and a poller
  // re-created mid-sweep is a second poller, not a replacement.
  let sweepTimer = null;
  unsubs.push(() => { if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; } });

  /* Slice 1: the list is fleet.list — `claude agents --json` joined with the
     session registry and the process table, stamped with the reader. Peers are
     mapped onto the row shape the code below already renders, so Save / Close /
     sweep are unchanged. An old bridge has no fleet.list → claude.procs. */
  const fleetNote = (f) => {
    const t = f.asOf ? new Date(f.asOf) : null;
    return '<div class="small muted" style="margin:-4px 0 8px">bridge: ' + esc((f.bridge && f.bridge.il) || 'unknown') + ' integrity'
      + (t && !isNaN(t) ? ' · ' + esc(t.toLocaleTimeString()) : '') + '</div>'
      + (f.status === 'partial' ? '<div class="small" style="color:var(--amber);margin:0 0 8px">' + esc(f.reason || '') + '</div>' : '');
  };
  const readClaudeSessions = async () => {
    let f = null;
    try { f = await req('fleet.list', { light: true }, 40000); }
    catch (e) { if (!/unknown type/.test(e.message)) throw e; }
    if (!f) {
      // old bridge — update it from the Info card
      const all = (await req('claude.procs')).procs || [];
      const cli = all.filter((p) => p.kind === 'cli');
      const desktop = all.filter((p) => p.kind === 'desktop');
      return {
        cli, headCount: cli.length, others: [],
        cliMem: cli.reduce((a, p) => a + (p.mem || 0), 0),
        desktopCount: desktop.length, desktopMem: desktop.reduce((a, p) => a + (p.mem || 0), 0),
        note: '<div class="small" style="color:var(--amber);margin:-4px 0 8px">old bridge — update it from the Info card</div>',
      };
    }
    if (f.ok !== true) return { failed: f.reason || 'fleet.list failed without a reason', note: fleetNote(f) };
    const c = f.counts || {};
    const rows = (f.peers || []).map((r) => ({
      pid: r.pid, mem: r.memMb != null ? r.memMb * 1048576 : null, started: r.startedAt,
      headless: !!r.headless, kind: r.kind, wrap: r.wrap,
      session: { id: r.sessionId, name: r.name, cwd: r.cwd, status: r.status, idleMin: r.idleMin },
    }));
    return {
      // Close kills by pid with no kind check on the bridge, so only rows the
      // classifier calls `cli` get the buttons — same rule as before. The rest
      // are counted and named below, never dropped.
      cli: rows.filter((p) => p.kind === 'cli'),
      others: rows.filter((p) => p.kind !== 'cli'),
      headCount: c.peers != null ? c.peers : rows.length,
      cliMem: (c.cliMemMb || 0) * 1048576,
      desktopCount: c.desktopProcs || 0, desktopMem: (c.desktopMemMb || 0) * 1048576,
      note: fleetNote(f),
    };
  };

  const loadClaudeProcs = async () => {
    if (!S.online) { cpCard.innerHTML = '<div class="sub">machine offline</div>'; return; }
    try {
      const fl = await readClaudeSessions();
      if (fl.failed) { cpCard.innerHTML = '<div class="small" style="color:var(--red);margin-bottom:6px">' + esc(fl.failed) + '</div>' + fl.note; return; }
      if (!fl.cli.length && !fl.others.length) { cpCard.innerHTML = '<div class="sub">No Claude Code sessions running. 🎉</div>' + fl.note; return; }

      // Two different products share the name claude.exe. The Electron desktop
      // app spawns ~10 helper children; closing those closes Lenny's app, not a
      // session. Only CLI sessions are listed as closeable.
      const { cli, others, cliMem, desktopMem, desktopCount } = fl;

      // Idle longest first — that is the order you want to work down.
      const rows = [...cli].sort((a, b) => ((b.session && b.session.idleMin != null ? b.session.idleMin : -1)
        - (a.session && a.session.idleMin != null ? a.session.idleMin : -1)));

      const idleChip = (p) => {
        const se = p.session || {};
        if (se.status === 'busy') return '<span class="chip mini green">busy</span>';
        const m = se.idleMin;
        if (m == null) return '<span class="chip mini">unknown</span>';
        if (m >= 120) return '<span class="chip mini red">idle ' + Math.round(m / 60) + 'h</span>';
        return '<span class="chip mini">idle ' + m + 'm</span>';
      };
      const shortCwd = (c) => String(c || '').replace(/^C:\\Users\\operator\\?/, '~\\');

      // A vault path is long and the interesting half is the end of it.
      const shortVaultPath = (p) => String(p).replace(/^.*[\\/]wiki[\\/]/, '').replace(/\.md$/, '');

      /* One session, one sentence. Five states, and each one answers the only
         question that matters here — is it safe to close this?

           saved       yes, and here is what is in the vault
           empty       yes, there was genuinely nothing to record
           stale       it WAS saved, but it has talked since — save it again
           unverified  no. it ran, but nothing provably landed
           error       no. it did not finish

         The old panel had one green "wrapped" state covering all five, which is
         how a session that saved nothing could look identical to one that saved
         six pages. */
      const wrapLine = (w) => {
        if (!w || w.state === 'none') return '<span class="small muted">not saved yet</span>';
        const secs = Math.round((w.elapsedMs || 0) / 1000);
        const when = w.endedAt ? fmtAgo(w.endedAt) : '';
        const files = (w.artifacts || []).length;
        const filesTxt = files
          ? ' <span class="muted">' + files + ' page' + (files > 1 ? 's' : '') + ' · ' + esc((w.artifacts || []).map(shortVaultPath).join(', ')).slice(0, 200) + '</span>'
          : '';
        switch (w.state) {
          case 'queued':
            return '<span class="chip mini">waiting to save…</span>';
          case 'running':
            return '<span class="chip mini blue">saving… ' + secs + 's</span>';
          case 'saved':
            return w.stale
              ? '<span class="chip mini warn">saved ' + when + ', talked since</span> <span class="muted">save it again before closing</span>'
              : '<span class="chip mini green">saved ' + when + '</span>' + filesTxt;
          case 'empty':
            return '<span class="chip mini green">nothing to save</span> <span class="muted">' + esc(w.reason || '') + '</span>';
          case 'unverified':
            return '<span class="chip mini red">save not proven</span> <span class="muted">' + esc(String(w.reason || w.error || '').slice(0, 160)) + '</span>';
          default:
            return '<span class="chip mini red">save failed</span> <span class="muted">' + esc(String(w.error || w.reason || '').slice(0, 160)) + '</span>';
        }
      };

      const inFlight = (p) => p.wrap && (p.wrap.state === 'running' || p.wrap.state === 'queued');
      const canSaveAny = cli.some((p) => p.session && p.session.id && !inFlight(p));
      // Busy sessions are excluded on the bridge too — this is only so the
      // button can say up front how many it will leave running.
      const sweepable = cli.filter((p) => p.session && p.session.id && p.session.status !== 'busy' && !p.headless);
      const busy = cli.filter((p) => p.session && p.session.status === 'busy');

      cpCard.innerHTML =
        '<div class="row" style="margin-bottom:8px; gap:6px; align-items:center">'
        + '<div class="grow"><strong>' + fl.headCount + '</strong> Claude Code session' + (fl.headCount === 1 ? '' : 's') + ' · ' + fmtBytes(cliMem) + '</div>'
        + '<button class="btn ghost small" id="cpReload">↻</button></div>'
        + fl.note
        + (others.length
          ? '<div class="small muted" style="margin:0 0 8px">' + others.length + ' not closeable here ('
            + esc(others.map((p) => ((p.session && p.session.name) || 'pid ' + p.pid) + ': ' + (p.kind || 'unknown')).join(', '))
            + ') — see the Operator tab.</div>'
          : '')
        + (sweepable.length
          ? '<button class="btn danger" id="cpSweep" style="width:100%;margin-bottom:6px">Save &amp; close everything ('
            + sweepable.length + ')</button>'
            + '<div class="small muted" style="margin-bottom:10px">Saves each one into the vault, checks the files really landed, then closes only the ones that saved.'
            + (busy.length ? ' <strong>' + busy.length + '</strong> still working — left running.' : '')
            + '</div>'
          : '<div class="small muted" style="margin-bottom:10px">Nothing to sweep — every session is busy or has no transcript.</div>')
        + '<div id="cpSweepReport"></div>'
        + '<table class="data"><tr><th style="width:100%">Session</th><th>Mem</th><th></th></tr>'
        + rows.map((p) => {
          const se = p.session || {};
          const busyNow = se.status === 'busy';
          const label = se.name || (p.headless ? 'headless run' : 'pid ' + p.pid);
          return '<tr data-pid="' + p.pid + '" data-sid="' + esc(se.id || '') + '">'
            + '<td><div><strong>' + esc(label) + '</strong> ' + idleChip(p) + '</div>'
            + '<div class="small muted">pid ' + p.pid + ' · started ' + fmtAgo(p.started)
            + (se.cwd ? ' · ' + esc(shortCwd(se.cwd)) : '') + '</div>'
            + '<div class="small" id="wrapMsg-' + p.pid + '" style="margin-top:4px">' + wrapLine(p.wrap) + '</div></td>'
            + '<td style="white-space:nowrap;vertical-align:top">' + fmtBytes(p.mem) + '</td>'
            + '<td style="white-space:nowrap;vertical-align:top">'
            + '<button class="btn ghost small wrapBtn" data-pid="' + p.pid + '"'
            + ' data-sid="' + esc(se.id || '') + '" data-cwd="' + esc(se.cwd || '') + '" data-name="' + esc(se.name || '') + '"'
            + (se.id && !inFlight(p) ? '' : ' disabled')
            + (!se.id ? ' title="no session record — nothing to save"' : inFlight(p) ? ' title="already saving"' : '') + '>Save</button> '
            + '<button class="btn danger small closeBtn" data-pid="' + p.pid + '"'
            + ' data-name="' + esc(label) + '"'
            + ' data-safe="' + (p.wrap && (p.wrap.state === 'saved' || p.wrap.state === 'empty') && !p.wrap.stale ? '1' : '') + '"'
            + (busyNow ? ' title="still working"' : '') + '>Close</button>'
            + '</td></tr>';
        }).join('')
        + '</table>'
        + '<div class="small muted" style="margin-top:6px">'
        + '<strong>Save</strong> copies that session\u2019s conversation into the vault. It runs <em>beside</em> the session and never interrupts it, so it is safe at any time \u2014 and it closes nothing.<br>'
        + '<strong>Close</strong> ends the program to free memory. The conversation stays on disk and <span class="mono">/resume</span> brings it back.<br>'
        + 'From inside a session, <span class="mono">/exit</span> does the same thing. Archive and Delete belong to Mothership chats, not to these.'
        + (desktopCount ? '<br>Not listed: the Claude <strong>desktop app</strong> (' + desktopCount + ' processes, ' + fmtBytes(desktopMem) + '). Closing those would shut the app, not a session.' : '')
        + '</div>';

      cpCard.querySelector('#cpReload').onclick = loadClaudeProcs;

      /* Poll one session's save. Keyed by sessionId on the wire (pids get
         reused), by pid in the DOM (that is what the row is keyed on). */
      const pollWrap = (pid, sessionId) => {
        if (wrapTimers.has(pid)) return;
        const stop = () => { clearInterval(wrapTimers.get(pid)); wrapTimers.delete(pid); };
        const tick = async () => {
          let st = null;
          try { st = await req('claude.session.wrap.status', { sessionId }); } catch { /* keep waiting */ }
          const msg = cpCard.querySelector('#wrapMsg-' + pid);
          if (!msg) return stop();
          if (!st) return;
          msg.innerHTML = wrapLine(st);
          if (st.state === 'running' || st.state === 'queued') {
            const b = cpCard.querySelector(`.wrapBtn[data-pid="${pid}"]`);
            if (b) { b.disabled = true; b.title = 'already saving'; }
            return;
          }
          stop();
          const b = cpCard.querySelector(`.wrapBtn[data-pid="${pid}"]`);
          if (b) { b.disabled = false; b.removeAttribute('title'); }
          const c = cpCard.querySelector(`.closeBtn[data-pid="${pid}"]`);
          if (c) c.dataset.safe = (st.state === 'saved' || st.state === 'empty') && !st.stale ? '1' : '';
        };
        wrapTimers.set(pid, setInterval(tick, 2000));
        tick();
      };

      // Reattach to anything already in flight — including saves started before
      // this tab was opened. The record is on disk now, so a reload (or a bridge
      // restart mid-sweep) no longer loses sight of them.
      rows.forEach((p) => { if (inFlight(p) && p.session) pollWrap(p.pid, p.session.id); });

      /* ---- the sweep: save everything, then close only what saved ---- */
      const reportEl = cpCard.querySelector('#cpSweepReport');
      const renderSweep = (s) => {
        if (!s || s.state === 'none') { reportEl.innerHTML = ''; return false; }
        const done = s.items.filter((i) => i.state !== 'queued' && i.state !== 'running').length;
        const closed = s.items.filter((i) => i.closed).length;
        const stuck = s.items.filter((i) => i.state !== 'queued' && i.state !== 'running' && !i.closed);
        reportEl.innerHTML = '<div class="card" style="margin-bottom:10px">'
          + '<div><strong>' + (s.state === 'running' ? 'Saving and closing…' : 'Finished') + '</strong> '
          + '<span class="muted">' + done + ' of ' + s.items.length + ' done · ' + closed + ' closed</span></div>'
          + s.items.map((i) => '<div class="small" style="margin-top:4px">'
            + (i.closed ? '<span class="chip mini green">saved &amp; closed</span> '
              : i.state === 'running' ? '<span class="chip mini blue">saving…</span> '
                : i.state === 'queued' ? '<span class="chip mini">waiting</span> '
                  : '<span class="chip mini red">left open</span> ')
            + esc(i.name || ('pid ' + i.pid))
            + (i.reason && !i.closed ? ' <span class="muted">' + esc(String(i.reason).slice(0, 140)) + '</span>' : '')
            + '</div>').join('')
          // Anything the sweep could not take on is named here rather than
          // quietly dropped from the count. "8 of 9" must never mean "9 of 9".
          + (s.skipped && s.skipped.length
            ? '<div class="small muted" style="margin-top:8px">Left alone: '
              + s.skipped.map((k) => esc(k.name || ('pid ' + k.pid)) + ' (' + esc(k.why) + ')').join(' · ')
              + '</div>'
            : '')
          + (s.state !== 'running' && stuck.length
            ? '<div class="small" style="margin-top:8px"><strong>' + stuck.length + '</strong> still open because '
              + (stuck.length === 1 ? 'it was' : 'they were') + ' not provably saved. Nothing was lost — try again, or close by hand.</div>'
            : '')
          + '</div>';
        return s.state === 'running';
      };

      const watchSweep = () => {
        if (sweepTimer) return;
        const tick = async () => {
          let s = null;
          try { s = await req('claude.session.sweep.status'); } catch { return; }
          const stillGoing = renderSweep(s);
          if (!stillGoing) {
            clearInterval(sweepTimer); sweepTimer = null;
            loadClaudeProcs(); loadOverview(true);
          }
        };
        sweepTimer = setInterval(tick, 2500);
        tick();
      };

      // A sweep started from another device (or before this tab loaded) still
      // shows up here — it lives on the bridge, not in this browser.
      req('claude.session.sweep.status').then((s) => { if (renderSweep(s)) watchSweep(); }).catch(() => {});

      const sweepBtn = cpCard.querySelector('#cpSweep');
      if (sweepBtn) {
        sweepBtn.onclick = async () => {
          const names = sweepable.map((p) => (p.session && p.session.name) || ('pid ' + p.pid));
          if (!(await confirmSheet({
            title: `Save and close ${sweepable.length} session${sweepable.length > 1 ? 's' : ''}?`,
            body: `${names.join(', ')}. Each one is saved into the vault first, and only closed once its pages are confirmed on disk. `
              + `Anything that fails to save stays open.`
              + (busy.length ? ` ${busy.length} still working and will be left alone.` : ''),
            confirmText: 'Save & close',
            typeToConfirm: 'SAVE AND CLOSE',
          }))) return;
          sweepBtn.disabled = true;
          try {
            const res = await req('claude.session.sweep', { close: true, confirm: 'SAVE AND CLOSE' }, 60000);
            if (res.error) { toast(res.error, 'err'); sweepBtn.disabled = false; return; }
            renderSweep(res);
            watchSweep();
          } catch (e) { toast(e.message, 'err'); sweepBtn.disabled = false; }
        };
      }

      cpCard.querySelectorAll('.wrapBtn').forEach((b) => {
        b.onclick = async () => {
          const pid = +b.dataset.pid;
          b.disabled = true;
          try {
            const res = await req('claude.session.wrap', {
              pid, sessionId: b.dataset.sid, cwd: b.dataset.cwd, name: b.dataset.name,
            }, 30000);
            if (res.error) { toast(res.error, 'err'); b.disabled = false; return; }
            pollWrap(pid, b.dataset.sid);
          } catch (e) { toast(e.message, 'err'); b.disabled = false; }
        };
      });

      cpCard.querySelectorAll('.closeBtn').forEach((b) => {
        b.onclick = async () => {
          const pid = +b.dataset.pid;
          const nm = b.dataset.name || ('pid ' + pid);
          // Closing ONE session by hand is still allowed even when it has not
          // been saved — this is the deliberate escape hatch. But an unsaved
          // close has to be typed, so it can never be the accidental tap.
          const safe = b.dataset.safe === '1';
          if (!(await confirmSheet({
            title: safe ? 'Close ' + nm + '?' : 'Close ' + nm + ' WITHOUT saving?',
            body: safe
              ? 'This one is saved in the vault. Closing it frees memory; the conversation stays on disk and /resume brings it back.'
              : 'Nothing from this session is confirmed in the vault yet. The conversation still stays on disk and /resume brings it back, but nothing will have been written up. Save it first unless you are sure.',
            confirmText: safe ? 'Close it' : 'Close unsaved',
            typeToConfirm: safe ? null : 'CLOSE UNSAVED',
          }))) return;
          try {
            const r2 = await req('claude.procs.kill', { pids: [pid] }, 60000);
            const ok = Object.values(r2.results || {})[0] === 'killed';
            toast(ok ? 'Closed ' + nm : 'Close failed', ok ? 'ok' : 'err');
          } catch (e) { toast(e.message, 'err'); }
          loadClaudeProcs(); loadOverview(true);
        };
      });
    } catch (e) { cpCard.innerHTML = '<div class="sub">' + esc(e.message) + '</div>'; }
  };
  loadClaudeProcs();
  loadOverview();
  unsubs.push(on('snapshot', () => { loadClaudeProcs(); loadOverview(); }));

  /* processes */
  el.querySelector('#actProcs').onclick = async () => {
    const s = sheet(`<h2>Processes</h2><div id="procList"><div class="skeleton"></div></div>`);
    const load = async () => {
      try {
        const r = await req('sys.processes');
        s.el.querySelector('#procList').innerHTML = `
          <table class="data"><tr><th>Name</th><th>PID</th><th>Mem</th><th></th></tr>
          ${r.processes.map((p) => `<tr><td>${esc(p.name)}</td><td class="muted">${p.pid}</td><td>${fmtBytes(p.mem)}</td>
            <td><button class="btn danger small" data-pid="${p.pid}">kill</button></td></tr>`).join('')}</table>`;
        s.el.querySelectorAll('[data-pid]').forEach((b) => b.onclick = async () => {
          if (!(await confirmSheet({ title: `Kill PID ${b.dataset.pid}?`, body: 'The process tree will be force-terminated.' }))) return;
          try { await req('sys.kill', { pid: +b.dataset.pid }); toast('Killed', 'ok'); load(); } catch (e) { toast(e.message, 'err'); }
        });
      } catch (e) { s.el.querySelector('#procList').innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
    };
    load();
  };

  /* files — the real browser lives in its own tab now */
  el.querySelector('#actFiles').onclick = () => nav('files');

  /* RGB lights (SignalRGB on the machine; scheduled 8am–8pm, these override) */
  const rgb = async (uri, label) => {
    try { await req('exec', { command: `Start-Process "signalrgb://${uri}"` }, 30000); toast(label, 'ok'); }
    catch (e) { toast(e.message, 'err'); }
  };
  el.querySelector('#actLightsOn').onclick = () => rgb('effect/apply/Neon%20Shift?-silentlaunch-', '💡 Lights on');
  el.querySelector('#actLightsOff').onclick = () => rgb('effect/apply/Solid%20Color?color=%23000000&breathe=0&-silentlaunch-', '🌙 Lights off');

  /* power */
  const powerAction = (action, label) => async () => {
    if (!(await confirmSheet({ title: `${label} ${S.machine}?`, body: `This really will ${label.toLowerCase()} the machine. 10-second grace (Run "shutdown /a" to abort).` }))) return;
    if (action !== 'lock' && !(await confirmSheet({ title: 'Absolutely sure?', body: `${S.machine} will ${label.toLowerCase()} now.`, confirmText: `Yes, ${label.toLowerCase()}` }))) return;
    try { await req('sys.power', { action, confirm: true }); toast(`${label} sent`, 'ok'); } catch (e) { toast(e.message, 'err'); }
  };
  el.querySelector('#actLock').onclick = powerAction('lock', 'Lock');
  el.querySelector('#actRestart').onclick = powerAction('restart', 'Restart');
  el.querySelector('#actShutdown').onclick = powerAction('shutdown', 'Shut down');

  /* exec */
  const out = el.querySelector('#execOut');
  unsubs.push(on('exec.data', (m) => {
    out.style.display = 'block';
    out.textContent += m.data;
    out.scrollTop = out.scrollHeight;
  }));
  const runCmd = async () => {
    const cmd = el.querySelector('#execCmd').value.trim();
    if (!cmd) return;
    out.style.display = 'block'; out.textContent = `> ${cmd}\n`;
    try { const r = await req('exec', { command: cmd }, 120000); out.textContent += `\n[exit ${r.exitCode}]`; }
    catch (e) { out.textContent += `\n[${e.message}]`; }
  };
  el.querySelector('#execGo').onclick = runCmd;
  el.querySelector('#execCmd').onkeydown = (e) => { if (e.key === 'Enter') runCmd(); };
}
