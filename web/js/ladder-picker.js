// Shared agent desk control. Same provider ids/model catalog as Mothership cards.
import { esc, req } from './app.js';
import { registryRank, modelLabel } from './registry.js?v=1';
// R2: the choices keep registry order; an entry the registry does not list stays selectable (the shared catalogue
// still holds it) but is labelled, and sorts after every registry entry.
function modelChoices(rung, p, models, state) {
  const all = [...new Set([rung.model, ...(rung.provider === 'opencode' ? [p.model] : models.map(m => m.model || m.id)), ...(rung.provider === 'anthropic' ? state.models || [] : [])])];
  const rank = (m) => { const r = registryRank(m); return r < 0 ? Infinity : r; };
  return all.map((m, i) => [m, i]).sort((a, b) => (rank(a[0]) - rank(b[0])) || (a[1] - b[1])).map(x => x[0]);
}
// One row per vendor: vendors in the ladder first, in ladder order (on), then the rest (off).
function rowsFor(state, vendors, label, editing) {
  const pool = vendors.filter(v => !state.registryModels || state.registryModels.some(m => m.provider === v.id));
  const ladderIds = [];
  state.ladder.forEach(r => { if (!ladderIds.includes(r.provider)) ladderIds.push(r.provider); });
  const on = ladderIds.map((id, k) => {
    const index = state.ladder.findIndex(r => r.provider === id);
    const name = label(id);
    return { id, name, on: true, index, position: k + 1, total: ladderIds.length };
  });
  const off = pool.filter(v => !ladderIds.includes(v.id)).map(v => ({ id: v.id, name: v.name || v.id, on: false }));
  return [...on, ...off];
}

export function mountLadderPicker(host, save) {
  let state, editing = 0, pending = false;
  let catalog = {};
  try { catalog = JSON.parse(localStorage.getItem('ms_model_catalog') || '{}'); } catch {}
  req('providers.list').then(r => {
    for (const p of r.providers || []) if (p.models?.length) catalog[p.id] = p;
    draw();
  }).catch(() => {});
  function draw() {
    if (!state?.ladder || pending || host.contains(document.activeElement)) return;
    const vendors = state.providers || [];
    const label = id => vendors.find(p => p.id === id)?.name || id;
    editing = Math.min(editing, state.ladder.length - 1);
    const rung = state.ladder[editing];
    if (!rung) return;
    const p = vendors.find(p => p.id === rung.provider);
    const models = state.registryModels?.filter(m => m.provider === rung.provider) || catalog[rung.provider]?.models || [];
    const efforts = state.registryModels?.find(m=>m.id===rung.id)?.efforts || p?.efforts || [];
    const inherited = state.inherit === true;
    host.innerHTML = `${state.inherit !== undefined ? `<label><input type="checkbox" data-inherit ${inherited ? 'checked' : ''}> Use shared default order and models</label>` : ''}<label>Start with <select data-pin aria-label="Starting vendor"><option value="">Automatic ladder</option>${vendors.map(p => `<option value="${esc(p.id)}" ${state.pin === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
      <div aria-label="Vendor fallback order">${rowsFor(state, vendors, label, editing).map(v => v.on ? `<div style="display:flex;align-items:center;gap:6px;margin:4px 0"><label style="flex:1;display:flex;align-items:center;gap:8px;margin:0"><input type="checkbox" data-on="${esc(v.id)}" ${inherited ? 'disabled' : ''} checked aria-label="${esc(v.name)} in the ladder"> ${v.position}. ${esc(v.name)}</label><button type="button" data-move="${v.index}" data-dir="-1" ${v.position === 1 ? 'disabled' : ''} aria-label="Move ${esc(v.name)} earlier">↑</button><button type="button" data-move="${v.index}" data-dir="1" ${v.position === v.total ? 'disabled' : ''} aria-label="Move ${esc(v.name)} later">↓</button></div>` : `<div style="display:flex;align-items:center;gap:6px;margin:4px 0;opacity:.6"><label style="flex:1;display:flex;align-items:center;gap:8px;margin:0"><input type="checkbox" data-on="${esc(v.id)}" ${inherited ? 'disabled' : ''} aria-label="${esc(v.name)} in the ladder"> Off · ${esc(v.name)}</label></div>`).join('')}</div>
      <label>Configure rung <select data-vendor aria-label="Configure vendor">${state.ladder.map((r,i) => `<option value="${i}" ${editing === i ? 'selected' : ''}>${i+1}. ${esc(label(r.provider))} · ${esc(r.model)}</option>`).join('')}</select></label>
      <label>Model <select data-rmodel aria-label="Vendor model">${modelChoices(rung, p, models, state).map(m => `<option value="${esc(m)}" ${m === rung.model ? 'selected' : ''}>${esc(models.find(x => (x.model||x.id) === m)?.name || modelLabel(m))}${registryRank(m) < 0 ? ' · not in the registry' : ''}</option>`).join('')}</select></label>
      <label>Effort <select data-reffort aria-label="Vendor effort" ${efforts.length ? '' : 'disabled'}><option value="">${efforts.length ? 'Default' : 'Set by model'}</option>${efforts.map(e => `<option ${rung.effort === e ? 'selected' : ''}>${esc(e)}</option>`).join('')}</select></label>
      ${state.manageRungs ? `<label>Add backup <select data-add aria-label="Add backup model"><option value="">Choose a model</option>${(state.registryModels||[]).filter(m=>!state.ladder.some(r=>r.id===m.id)).map(m=>`<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('')}</select></label><button type="button" data-remove ${state.ladder.length<2?'disabled':''}>Remove selected rung</button>` : ''}
      ${p?.unavailable ? `<span>${esc(p.unavailable)}</span>` : ''}<span>Subscription only. A starting vendor keeps the backups.</span><p data-save-note role="status"></p>`;
    host.querySelector('[data-vendor]').onchange = e => { editing = Number(e.target.value); e.target.blur(); draw(); };
    host.querySelector('[data-pin]').onchange = e => commit({ ...state, pin: e.target.value || null });
    host.querySelector('[data-rmodel]').onchange = e => commit({ ...state, ladder: state.ladder.map((r,i) => i === editing ? { ...r, model: e.target.value, ...(state.registryModels ? {id:models.find(m=>m.model===e.target.value)?.id||r.id}: {}) } : r) });
    host.querySelector('[data-reffort]').onchange = e => commit({ ...state, ladder: state.ladder.map((r,i) => i === editing ? { ...r, effort: e.target.value || null } : r) });
    if (state.inherit !== undefined) host.querySelector('[data-inherit]').onchange = e => commit({...state,inherit:e.target.checked});
    if (state.manageRungs) {
      host.querySelector('[data-add]').onchange = e => { const m=state.registryModels.find(m=>m.id===e.target.value);if(m)commit({...state,ladder:[...state.ladder,{...m,effort:null}]}); };
      host.querySelector('[data-remove]').onclick = () => commit({...state,ladder:state.ladder.filter((r,i)=>i!==editing)});
    }
    host.querySelectorAll('[data-move]').forEach(b => { b.onclick = () => {
      const i = Number(b.dataset.move), j = i + Number(b.dataset.dir), ladder = [...state.ladder];
      [ladder[i], ladder[j]] = [ladder[j], ladder[i]]; commit({ ...state, ladder });
    }; });
    host.querySelectorAll('[data-on]').forEach(cb => { cb.onchange = () => {
      const id = cb.dataset.on;
      if (cb.checked) {
        const m = (state.registryModels || []).find(x => x.provider === id);
        if (!m) { cb.checked = false; return; }
        commit({ ...state, ladder: [...state.ladder, { ...m, effort: null }] });
      } else {
        commit({ ...state, ladder: state.ladder.filter(r => r.provider !== id) });
      }
    }; });
    if(inherited)host.querySelectorAll('[data-move],[data-rmodel],[data-reffort],[data-add],[data-remove]').forEach(e=>e.disabled=true);
  }
  async function commit(next) {
    pending = true;
    host.querySelectorAll('select,button').forEach(e => { e.disabled = true; });
    let error='';
    try { state = await save({ ladder: next.ladder, pin: next.pin, ...(next.inherit!==undefined?{inherit:next.inherit}:{}) }); }
    catch (e) { error=e.message||'Settings were not saved'; }
    finally { pending = false; document.activeElement?.blur(); draw(); if(host.querySelector('[data-save-note]'))host.querySelector('[data-save-note]').textContent=error||'Saved. New requests use this order; a held model changes at its next eligible launch.'; }
  }
  return { update(s) { state = s; draw(); } };
}
