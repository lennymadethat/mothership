// One synchronous, scoped draft store for every machine composer. No unload
// writes: an old tab must never overwrite a newer edit or an accepted send.
//
// Attachments (2026-10-24): a file is uploaded to the machine the moment it is
// picked, so the draft keeps each one as a record — {id, name, size, path,
// state} — not just its name. Coming back to the page (or reloading it) puts a
// finished upload back as a real, sendable chip (restoreAttachments). One that
// was still uploading comes back as "uploading" while this page's upload is
// still running, and as "lost" otherwise (the browser dropped the file before
// the machine had it): a chip that says so, with one tap to pick it again.

// Uploads running in this page (module state: it outlives a view, not a reload).
const liveUploads = new Set();
const newId = () => (globalThis.crypto && globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID() : `a${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);

/** One stored attachment record from a view's attachment object (or a legacy name string). */
export function fileRecord(a) {
  if (typeof a === 'string') return { id: null, name: a, size: 0, path: null, state: 'lost' };
  if (!a.id) a.id = newId();
  const state = a.done && a.path ? 'done' : a.failed ? 'failed' : a.lost ? 'lost' : 'uploading';
  return { id: a.id, name: a.name || 'attachment', size: a.size || 0, path: state === 'done' ? a.path : null, state };
}

/** The view's attachment objects for a stored list: done = sendable; anything else waits or asks to be picked again. */
export function restoreAttachments(files, live = liveUploads) {
  return (Array.isArray(files) ? files : []).map((f) => {
    const r = typeof f === 'string' ? fileRecord(f) : f;
    if (!r || !r.name) return null;
    if (r.state === 'done' && r.path) return { id: r.id || newId(), name: r.name, size: r.size || 0, path: r.path, pct: 100, done: true, failed: false, lost: false, restored: true };
    if (r.state === 'uploading' && r.id && live.has(r.id)) return { id: r.id, name: r.name, size: r.size || 0, path: null, pct: 0, done: false, failed: false, lost: false, restored: true, waiting: true };
    return { id: r.id || newId(), name: r.name, size: r.size || 0, path: null, pct: 0, done: false, failed: r.state === 'failed', lost: r.state !== 'failed', restored: true };
  }).filter(Boolean);
}

export function bindComposerDraft(input, { machine, thread, storage = localStorage, events = window } = {}) {
  const key = `ms_composer:${JSON.stringify([machine, thread])}`;
  const legacy = `ms_draft:${machine}:${thread}`;
  let memory = null;
  const read = () => { try { return JSON.parse(storage.getItem(key) || 'null') || memory; } catch { return memory; } };
  const write = value => {
    memory = value; try { storage.setItem(key, JSON.stringify(value)); } catch {}
    const changed = new Event('composer-draft-change'); changed.key = key;
    events.dispatchEvent(changed);
  };
  const revision = () => globalThis.crypto.randomUUID();
  let record = read();
  if (!record) {
    let text = ''; try { text = storage.getItem(legacy) || ''; storage.removeItem(legacy); } catch {}
    record = { text, revision: revision(), files: [], pending: null };
    write(record);
  }
  input.value = record.text;
  const note = input.ownerDocument.createElement('small');
  note.className = 'composer-draft-note';
  note.style.cssText = 'display:block;color:var(--cl-muted, var(--muted, #b9c9dc));font-size:12px;white-space:normal';   // follows the chat's scheme (light or dark)
  input.parentElement.before(note);
  let liveFiles = [];
  let dead = false;
  const fileSubs = new Set();
  // 2026-10-22: a send clears the box at once (begin), so a pending ticket no
  // longer sits beside the words. A ticket still pending long after (the tab
  // closed mid-send, the bridge never answered) is offered back on a tap.
  const STALE_MS = 90_000;
  // The attachments are chips now (restoreAttachments); this line only offers back an unconfirmed send.
  const paint = () => {
    const stale = record.pending && record.pending.text && Date.now() - record.pending.at > STALE_MS;
    note.textContent = stale ? `Not confirmed sent: “${record.pending.text.slice(0, 60)}${record.pending.text.length > 60 ? '…' : ''}”. Tap to put it back.` : '';
    note.style.cursor = stale ? 'pointer' : '';
    note.style.display = note.textContent ? 'block' : 'none';
  };
  note.addEventListener('click', () => { const t = read()?.pending; if (t && t.text && Date.now() - t.at > STALE_MS) api.restore(t); });
  const save = () => {
    record = { ...read(), text: input.value, revision: revision() };
    write(record); paint();
  };
  input.addEventListener('input', save);
  const sync = e => {
    if (e.key !== key || dead) return;
    record = read(); input.value = record?.text || ''; paint();
    input.dispatchEvent(new Event('draftchange'));
    fileSubs.forEach((fn) => { try { fn(record?.files || []); } catch { /* a view's own trouble */ } });
  };
  events.addEventListener('storage', sync);
  events.addEventListener('composer-draft-change', sync);
  paint();
  const api = {
    // The view's current attachments (objects with name/path/done/failed, or bare names).
    // After destroy() (the view is gone, its upload may still finish) a call only updates
    // records that are still in the draft — it never adds one back or drops one.
    files(list) {
      list.forEach((a) => { if (a && typeof a === 'object') { const r = fileRecord(a); if (r.state === 'uploading') liveUploads.add(r.id); else liveUploads.delete(r.id); } });
      const next = list.map(fileRecord);
      record = read() || record;
      if (dead) {
        const byId = new Map(next.filter((r) => r.id).map((r) => [r.id, r]));
        const cur = record.files || [];
        const merged = cur.map((r) => (r && r.id && byId.has(r.id) ? byId.get(r.id) : r));
        if (JSON.stringify(merged) !== JSON.stringify(cur)) { record = { ...record, files: merged }; write(record); }
        return;
      }
      if (!next.length && !liveFiles.length) return;
      liveFiles = next;
      if (JSON.stringify(record.files) !== JSON.stringify(next)) {
        record = { ...record, files: next, revision: revision() }; write(record);
      }
      paint();
    },
    /** The attachments the draft held when this view opened (or now), ready for the chips. */
    savedAttachments() { return restoreAttachments((read() || record).files); },
    /** fn(files) whenever the stored draft changes (another tab, or a finished background upload). */
    onFiles(fn) { fileSubs.add(fn); return () => fileSubs.delete(fn); },
    // A send: the box, the chips and the saved draft clear NOW; the ticket keeps
    // the words so a real refusal can put them back (restore) and a bridge echo
    // can close it (accepted / acceptedPrompt).
    begin(prompt) {
      if (input.value !== read()?.text) save();
      record = read();
      const ticket = { revision: record.revision, text: record.text, prompt, at: Date.now() };
      record = { text: '', revision: revision(), files: [], pending: ticket };
      input.value = '';
      write(record); paint();
      input.dispatchEvent(new Event('draftchange'));
      return ticket;
    },
    // A real refusal: his words go back in the box (ahead of anything typed since) and the ticket is closed.
    restore(ticket, text) {
      const current = read();
      const words = (ticket && ticket.text) || text || '';
      if (!words) return false;
      if (ticket && current?.pending && current.pending.revision !== ticket.revision && current.pending.at > ticket.at) return false;   // a newer send owns the box
      const typed = input.value.trim() && input.value !== words ? input.value : '';
      const next = typed ? `${words}\n${typed}` : words;
      record = { ...(current || record), text: next, revision: revision(), pending: null };
      input.value = next;
      write(record); paint();
      input.dispatchEvent(new Event('draftchange'));
      return true;
    },
    accepted(ticket) {
      const current = read();
      if (!ticket || current?.pending?.revision !== ticket.revision) return;
      record = { ...current, pending: null };
      if (current.revision === ticket.revision) {
        record = { text: '', revision: revision(), files: [], pending: null };
        if (input.value === ticket.text) input.value = '';
      }
      write(record); paint();
      input.dispatchEvent(new Event('draftchange'));
    },
    acceptedPrompt(prompt, at = Date.now()) {
      const ticket = read()?.pending;
      if (ticket && ticket.prompt === prompt && at >= ticket.at) this.accepted(ticket);
    },
    destroy() { dead = true; fileSubs.clear(); input.removeEventListener('input', save); events.removeEventListener('storage', sync); events.removeEventListener('composer-draft-change', sync); note.remove(); }
  };
  return api;
}
