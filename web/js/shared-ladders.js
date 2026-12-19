import {api,esc} from './app.js';
import {mountLadderPicker} from './ladder-picker.js?v=3';
const copy=v=>JSON.parse(JSON.stringify(v));
const POLICY_CACHE_KEY='ms_llm_policy_cache_v1';
let cachedPolicy=(()=>{try{return JSON.parse(localStorage.getItem(POLICY_CACHE_KEY)||'null');}catch{return null;}})();
let inflightRead=null;
function saveCachedPolicy(p){cachedPolicy=p;try{localStorage.setItem(POLICY_CACHE_KEY,JSON.stringify(p));}catch{}}
async function read(){
 if(!inflightRead){
  inflightRead=api('/api/llm-policy').then(r=>{if(!r.ok)throw Error(r.error||'Shared defaults unavailable');saveCachedPolicy(r.policy);return r.policy;}).finally(()=>{inflightRead=null;});
 }
 return inflightRead;
}
async function write(p){const r=await api('/api/llm-policy',{method:'PUT',body:JSON.stringify({baseRevision:p.revision,policy:p})});if(!r.ok)throw Error(r.error||'Not saved');saveCachedPolicy(r.policy);return r.policy;}
function pickerState(policy,kind,workload){
 const o=policy.overrides[workload]||{},profile=kind==='text'?'sessions':'media';let ids=o.rungs?.[kind]||policy.profiles[profile][kind];
 if(!o.rungs?.[kind]){const seen=new Set();ids=ids.map(id=>{const model=policy.models.find(m=>m.id===id),pick=o.models?.[kind]?.[model.provider];if(!pick||seen.has(model.provider))return id;seen.add(model.provider);return pick;});ids=[...new Set(ids)];}
 const models=policy.models.filter(m=>m.capabilities.includes(kind));
 return {ladder:ids.map(id=>({...models.find(m=>m.id===id),effort:o.efforts?.[id]||policy.profiles[profile].efforts?.[id]||null})),pin:o.pins?.[kind]||(kind==='text'?o.pin:null)||null,
   providers:policy.vendors.map(v=>({...v,model:models.find(m=>m.provider===v.id)?.model,efforts:models.find(m=>m.provider===v.id)?.efforts||[]})).filter(v=>v.model),
   registryModels:models,manageRungs:true,...(workload?{inherit:!o.rungs?.[kind]&&!o.models?.[kind]}:{})};
}
// All desks reuse the same dropdown and persist only explicit overrides.
export function mountSharedLadder(host,workload,kind='text'){
 let policy=cachedPolicy,picker;
 function bindPicker(pol){
   policy=pol;
   if(!picker){
     picker=mountLadderPicker(host,async next=>{
       const p=copy(policy);
       if(workload){const old=p.overrides[workload]||{},o={...old,rungs:{...(old.rungs||{})},models:{...(old.models||{})}};
         o.efforts={...old.efforts};for(const m of p.models)if(m.capabilities.includes(kind))delete o.efforts[m.id];
         if(next.inherit){delete o.rungs[kind];delete o.models[kind];}else {
           const defaults=p.profiles[kind==='text'?'sessions':'media'][kind].map(id=>p.models.find(m=>m.id===id)),sameOrder=defaults.length===next.ladder.length&&new Set(defaults.map(r=>r.provider)).size===defaults.length&&defaults.every((r,i)=>r.provider===next.ladder[i].provider);
           if(sameOrder){delete o.rungs[kind];o.models[kind]=Object.fromEntries(next.ladder.filter((r,i)=>r.id!==defaults[i].id).map(r=>[r.provider,r.id]));}
           else {o.rungs[kind]=next.ladder.map(r=>r.id);delete o.models[kind];}
           Object.assign(o.efforts,Object.fromEntries(next.ladder.filter(r=>r.effort).map(r=>[r.id,r.effort])));
         }
         if(!Object.keys(o.models).length)delete o.models;
         if(!Object.keys(o.efforts).length)delete o.efforts;
         o.pins={...o.pins};if(next.pin)o.pins[kind]=next.pin;else delete o.pins[kind];if(kind==='text')delete o.pin;if(!Object.keys(o.pins).length)delete o.pins;
         if(!Object.keys(o.rungs).length)delete o.rungs;
         if(Object.keys(o).length)p.overrides[workload]=o;else delete p.overrides[workload];
       }else {const profile=p.profiles[kind==='text'?'sessions':'media'];const ordered=next.pin?[...next.ladder.filter(r=>r.provider===next.pin),...next.ladder.filter(r=>r.provider!==next.pin)]:next.ladder;profile[kind]=ordered.map(r=>r.id);profile.efforts={...profile.efforts,...Object.fromEntries(next.ladder.map(r=>[r.id,r.effort]).filter(([,e])=>e))};for(const r of next.ladder)if(!r.effort)delete profile.efforts[r.id];}
       policy=await write(p);return pickerState(policy,kind,workload);
     });
   }
   picker.update(pickerState(policy,kind,workload));
 }
 if(policy){try{bindPicker(policy);}catch{host.textContent='Reading shared defaults…';}}
 else host.textContent='Reading shared defaults…';
 async function load(){try{
   const fresh=await read();if(!host.isConnected)return;
   bindPicker(fresh);
 }catch(e){if(!policy)host.textContent=e.message;}}
 load();return {update(){},reload:load};
}
export function mountSharedDefaults(host){
 let policy;
 host.innerHTML=`<details class="as-banner" id="shared-defaults"><summary>Shared LLM defaults · chat, images and video</summary><p>Change a default here and every connected agent or job inheriting it follows on its next request. An agent’s existing powers and guard checks still decide which rungs it can use.</p><label>Default to edit <select data-kind aria-label="Default ladder profile"><option value="text">Chat and work</option><option value="image">Media · images</option><option value="video">Media · video</option></select></label><div data-default-picker></div><details><summary>Manage vendors and models</summary><p>Add catalogue entries here, then add them to a default above. A new vendor also needs an installed subscription adapter; listing it cannot grant machine access.</p><form data-add-model><label>Vendor ID <input name="provider" required pattern="[a-z][a-z0-9._:-]*" placeholder="muse"></label><label>Vendor name <input name="vendorName" required placeholder="Meta (Muse)"></label><label>Model entry ID <input name="id" required pattern="[a-z][a-z0-9._:-]*" placeholder="muse-next"></label><label>Display name <input name="name" required></label><label>Model ID <input name="model" required></label><label>Installed adapter ID <input name="adapter" required placeholder="muse or muse-image"></label><label>Produces <select name="capability"><option value="text">Text and work</option><option value="image">Images</option><option value="video">Video</option></select></label><button class="btn" type="submit">Add catalogue model</button></form><p data-catalogue-note role="status"></p><div data-catalogue-list></div></details><p data-revision></p></details>`;
 const target=host.querySelector('[data-default-picker]');let mounted;
 function draw(){const kind=host.querySelector('[data-kind]').value;mounted=mountSharedLadder(target,null,kind);}
 async function refreshCatalogue(){const snapshot=await api('/api/llm-policy');if(!snapshot.ok)throw Error(snapshot.error||'Shared defaults unavailable');policy=snapshot.policy;saveCachedPolicy(policy);if(!host.isConnected)return;host.querySelector('[data-revision]').textContent=`Shared revision ${policy.revision}. Subscription/free routes only. New entries are not a claim of a working connection.`;
  let coverage=host.querySelector('[data-policy-coverage]');if(!coverage){coverage=document.createElement('details');coverage.dataset.policyCoverage='';host.querySelector('#shared-defaults').append(coverage);}
  coverage.innerHTML=`<summary>Last policy requests · ${(snapshot.connections||[]).length}</summary><p>This proves a runtime requested its policy, not that a model answered. Entries absent here are not yet proven connected.</p>${(snapshot.connections||[]).map(c=>`<p><b>${esc(c.workload)}</b> · ${esc(c.kind)} · revision ${esc(c.revision)} · ${esc(c.checkedAt)}${c.skipped?.length?'<br>Skipped: '+c.skipped.map(s=>esc(s.provider+': '+s.reason)).join('; '):''}</p>`).join('')}`;
  host.querySelector('[data-catalogue-list]').innerHTML=policy.models.map(m=>`<p><b>${esc(m.name)}</b> · ${esc(m.provider)} · ${esc(m.model)} · ${esc(m.capabilities.join(', '))} · ${m.enabled?'Enabled':'Disabled'} <button type="button" class="btn" data-edit="${esc(m.id)}">Edit</button> <button type="button" class="btn" data-toggle="${esc(m.id)}">${m.enabled?'Disable':'Enable'}</button></p>`).join('');
  host.querySelectorAll('[data-edit]').forEach(b=>b.onclick=()=>{const m=policy.models.find(m=>m.id===b.dataset.edit),form=host.querySelector('form');for(const [key,value]of Object.entries({...m,vendorName:policy.vendors.find(v=>v.id===m.provider)?.name,capability:m.capabilities.includes('image')?'image':m.capabilities.includes('video')?'video':'text'}))if(form.elements[key])form.elements[key].value=value;form.dataset.edit=m.id;form.querySelector('button').textContent='Save catalogue model';form.scrollIntoView({block:'nearest'});});
  host.querySelectorAll('[data-toggle]').forEach(b=>b.onclick=async()=>{const note=host.querySelector('[data-catalogue-note]');try{const p=await read(),m=p.models.find(m=>m.id===b.dataset.toggle);m.enabled=!m.enabled;await write(p);await refreshCatalogue();draw();note.textContent='Catalogue updated. Connected workloads re-read it on their next request.';}catch(e){note.textContent=e.message;}});
 }
 host.querySelector('[data-kind]').onchange=draw;draw();refreshCatalogue().catch(()=>{});
 host.querySelector('form').onsubmit=async e=>{e.preventDefault();const note=host.querySelector('[data-catalogue-note]');try{
  const fields=Object.fromEntries(new FormData(e.target)),p=await read();
  if(!p.vendors.some(v=>v.id===fields.provider))p.vendors.push({id:fields.provider,name:fields.vendorName,billing:'subscription'});
  const existing=p.models.findIndex(m=>m.id===e.target.dataset.edit),old=p.models[existing];
  const model={id:old?.id||fields.id,name:fields.name,provider:fields.provider,model:fields.model,adapter:fields.adapter,capabilities:old&&old.capabilities.includes(fields.capability)?old.capabilities:[fields.capability],efforts:old?.efforts||[],enabled:old?.enabled!==false};
  if(existing>=0)p.models[existing]=model;else p.models.push(model);
  await write(p);note.textContent='Catalogue saved. New models can be added to a default above.';e.target.reset();delete e.target.dataset.edit;e.target.querySelector('button').textContent='Add catalogue model';await refreshCatalogue();draw();
 }catch(err){note.textContent=err.message;}};
}
