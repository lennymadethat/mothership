// The one owner-managed catalogue and routing policy. No credentials, prompts,
// tools, permissions or provider execution belong in this document.
export const POLICY_KEY = 'llm-policy:v1';
const clone = value => JSON.parse(JSON.stringify(value));
const idPattern = /^[a-z][a-z0-9._:-]{0,99}$/;
const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9./_:[\]-]{0,119}$/;
const textModel = (id, name, model, efforts = []) => ({id, name, model, efforts, capabilities:['text','vision','tools'], adapter:id, enabled:true});
export const DEFAULT_POLICY = {
  schemaVersion:1, revision:1, updatedAt:null,
  vendors:[
    {id:'anthropic',name:'Claude',billing:'subscription'},
    {id:'codex',name:'GPT (ChatGPT)',billing:'subscription'},
    {id:'muse',name:'Meta (Muse)',billing:'subscription'},
    {id:'grok',name:'Grok',billing:'subscription'},
    {id:'antigravity',name:'Gemini (Antigravity)',billing:'subscription'},
    {id:'opencode',name:'OpenCode',billing:'free'},
  ],
  models:[
    {...textModel('claude-sonnet','Claude Sonnet','sonnet',['low','medium','high']),provider:'anthropic',adapter:'anthropic'},
    // 2026-11-03 (Agent Core slice 41, LK3): GPT Astra retired (OpenAI dropped it from the ChatGPT plan 10-28; the registry
    // no longer lists it). The registry's current Codex default is GPT-6 Luna, with the efforts the registry gives it.
    {...textModel('codex-luna','GPT-6 Luna','gpt-6-luna',['low','medium','high','xhigh','max']),provider:'codex',adapter:'codex'},
    {...textModel('muse-wonder','Muse Wonder','muse-wonder-full-1.0',['low','medium','high','xhigh','max','ultra']),provider:'muse',adapter:'muse'},
    {...textModel('grok-build','Grok Build','grok-4.7'),provider:'grok',adapter:'grok'},
    {...textModel('gemini-flash','Gemini Flash High','gemini-3.8-flash-high'),provider:'antigravity',adapter:'antigravity'},
    {id:'opencode-free',name:'OpenCode free route',provider:'opencode',model:'opencode/space-bunny-free',adapter:'opencode',efforts:[],capabilities:['text','tools'],enabled:true},
    {id:'codex-picture',name:'ChatGPT images',provider:'codex',model:'gpt-6-luna',adapter:'codex-image',efforts:[],capabilities:['image'],enabled:true},
    {id:'muse-picture',name:'Muse images',provider:'muse',model:'muse-wonder-full-1.0',adapter:'muse-image',efforts:[],capabilities:['image'],enabled:true},
    {id:'gemini-picture',name:'Gemini images',provider:'antigravity',model:'gemini-3.8-flash-high',adapter:'antigravity-image',efforts:[],capabilities:['image'],enabled:true},
    {id:'grok-picture',name:'Grok images',provider:'grok',model:'grok-4.7',adapter:'grok-image',efforts:[],capabilities:['image'],enabled:true},
    {id:'grok-movie',name:'Grok Imagine video',provider:'grok',model:'grok-imagine',adapter:'grok-video',efforts:[],capabilities:['video'],enabled:true},
  ],
  profiles:{sessions:{name:'Chat and work',text:['claude-sonnet','codex-luna','muse-wonder','grok-build','gemini-flash','opencode-free'],efforts:{}},media:{name:'Media creation',image:['codex-picture','muse-picture','gemini-picture','grok-picture'],video:['grok-movie'],efforts:{}}},
  overrides:{},
};

export function validatePolicy(input) {
  if (!input || input.schemaVersion!==1) throw Error('Unsupported policy format');
  if (!Array.isArray(input.vendors)||!input.vendors.length||input.vendors.length>40) throw Error('Keep between 1 and 40 vendors');
  const vendors=new Set();
  for(const v of input.vendors){
    if(!idPattern.test(v.id)||vendors.has(v.id)||typeof v.name!=='string'||!v.name.trim()||v.name.length>100)throw Error('Invalid or duplicate vendor');
    if(!['subscription','free'].includes(v.billing))throw Error('Only subscriptions and free routes are allowed');
    vendors.add(v.id);
  }
  if(!Array.isArray(input.models)||!input.models.length||input.models.length>200)throw Error('Keep between 1 and 200 models');
  const models=new Map();
  for(const m of input.models){
    if(!idPattern.test(m.id)||models.has(m.id)||!vendors.has(m.provider)||!modelPattern.test(m.model)||!idPattern.test(m.adapter))throw Error('Invalid model, vendor or adapter');
    if(m.adapter!==m.provider&&!m.adapter.startsWith(m.provider+'-'))throw Error('A model must use its own vendor’s subscription adapter');
    if(typeof m.name!=='string'||!m.name.trim()||m.name.length>120)throw Error('Give every model a name');
    if(!Array.isArray(m.capabilities)||!m.capabilities.length||m.capabilities.some(c=>!['text','vision','tools','image','video'].includes(c)))throw Error('Invalid model capability');
    if(!Array.isArray(m.efforts)||m.efforts.some(e=>!['none','minimal','low','medium','high','xhigh','max','ultra'].includes(e)))throw Error('Invalid effort');
    // The installed OpenCode adapter is only approved for this free route.
    if(m.adapter==='opencode'&&m.model!=='opencode/space-bunny-free')throw Error('OpenCode work is restricted to its approved free route');
    models.set(m.id,m);
  }
  const check=(ids,kind)=>{
    if(!Array.isArray(ids)||!ids.length||ids.length>100||new Set(ids).size!==ids.length)throw Error('A ladder needs unique model entries');
    for(const id of ids)if(!models.get(id)?.capabilities.includes(kind))throw Error(`The ${kind} ladder contains an incompatible model`);
  };
  check(input.profiles?.sessions?.text,'text');check(input.profiles?.media?.image,'image');check(input.profiles?.media?.video,'video');
  const efforts=value=>{const out={};for(const [id,e]of Object.entries(value||{})){if(!models.has(id)||!models.get(id).efforts.includes(e))throw Error('Effort is not supported by this model');out[id]=e;}return out;};
  if(!input.overrides||typeof input.overrides!=='object'||Array.isArray(input.overrides)||Object.keys(input.overrides).length>1000)throw Error('Invalid workload overrides');
  for(const [id,o]of Object.entries(input.overrides)){
    if(!/^[a-z0-9][a-z0-9:._/-]{0,159}$/.test(id)||!o||typeof o!=='object')throw Error('Invalid workload identity');
    if(o.pin!=null&&!vendors.has(o.pin))throw Error('Unknown starting vendor');
    if(o.pins)for(const [kind,pin]of Object.entries(o.pins))if(!['text','image','video'].includes(kind)||!vendors.has(pin))throw Error('Unknown starting vendor or media kind');
    if(o.rungs)for(const [kind,ids]of Object.entries(o.rungs)){if(!['text','image','video'].includes(kind))throw Error('Invalid override kind');check(ids,kind);}
    if(o.models)for(const [kind,picks]of Object.entries(o.models)){
      if(!['text','image','video'].includes(kind)||!picks||typeof picks!=='object'||Array.isArray(picks))throw Error('Invalid model preference kind');
      for(const [provider,id]of Object.entries(picks))if(!vendors.has(provider)||models.get(id)?.provider!==provider||!models.get(id)?.capabilities.includes(kind))throw Error('Model preference must match its vendor and capability');
    }
    efforts(o.efforts);
  }
  // Copy only the policy schema; never persist arbitrary objects/secret fields.
  return {schemaVersion:1,revision:Number(input.revision)||1,updatedAt:input.updatedAt||null,
    vendors:input.vendors.map(v=>({id:v.id,name:v.name.trim(),billing:v.billing})),
    models:input.models.map(m=>({id:m.id,name:m.name.trim(),provider:m.provider,model:m.model,adapter:m.adapter,capabilities:[...new Set(m.capabilities)],efforts:[...new Set(m.efforts)],enabled:m.enabled!==false})),
    profiles:{sessions:{name:'Chat and work',text:[...input.profiles.sessions.text],efforts:efforts(input.profiles.sessions.efforts)},media:{name:'Media creation',image:[...input.profiles.media.image],video:[...input.profiles.media.video],efforts:efforts(input.profiles.media.efforts)}},
    overrides:Object.fromEntries(Object.entries(input.overrides).map(([id,o])=>[id,{...(o.pin?{pin:o.pin}:{}),...(o.pins?{pins:clone(o.pins)}:{}),...(o.rungs?{rungs:clone(o.rungs)}:{}),...(o.models?{models:clone(o.models)}:{}),...(o.efforts?{efforts:efforts(o.efforts)}:{})}]))};
}

export function resolvePolicy(policy, request={}) {
  const kind=request.kind||'text';if(!['text','image','video'].includes(kind))throw Error('Choose text, image or video');
  const workload=String(request.workload||'sessions');if(!/^[a-z0-9][a-z0-9:._/-]{0,159}$/.test(workload))throw Error('Invalid workload identity');
  const override=policy.overrides[workload]||{},profile=kind==='text'?'sessions':'media';
  const ids=override.rungs?.[kind]||policy.profiles[profile][kind],byId=new Map(policy.models.map(m=>[m.id,m]));
  let ordered=ids.map(id=>byId.get(id));
  // A model preference replaces the first slot for that vendor while its
  // position and every other vendor continue inheriting the shared order.
  if(!override.rungs?.[kind]){const picked=new Set();ordered=ordered.map(m=>{const id=override.models?.[kind]?.[m.provider];if(!id||picked.has(m.provider))return m;picked.add(m.provider);return byId.get(id);});}
  const known=new Set(policy.vendors.map(v=>v.id)),aliases={claude:'anthropic',gemini:'antigravity',agy:'antigravity',openai:'codex',meta:'muse',xai:'grok'};
  const canonical=id=>known.has(id)?id:aliases[id]&&known.has(aliases[id])?aliases[id]:null;
  const requestedPin=override.pins?.[kind]||(kind==='text'?override.pin:null)||request.startProvider||null;
  const pin=requestedPin?canonical(requestedPin):null;if(requestedPin&&!pin)throw Error('Unknown starting vendor');
  // A starting vendor moves to the front; it never discards the other backups.
  if(pin)ordered=[...ordered.filter(m=>m.provider===pin),...ordered.filter(m=>m.provider!==pin)];
  const supported=Array.isArray(request.adapters)?new Set(request.adapters):null,excluded=new Set(),required=new Set(request.requires||[]);
  for(const id of request.excludeProviders||[]){const c=canonical(id);if(!c)throw Error('Unknown excluded vendor');excluded.add(c);}
  const skipped=[],rungs=[],seenModels=new Set();
  for(const m of ordered){
    if(seenModels.has(m.id))continue;seenModels.add(m.id);
    const effort=override.efforts?.[m.id]||policy.profiles[profile].efforts?.[m.id]||request.efforts?.[m.provider]||null;
    let reason=!m.enabled?'Disabled in catalogue':excluded.has(m.provider)?'Excluded by this workload':supported&&!supported.has(m.adapter)?'Adapter not installed or guarded here':[...required].some(c=>!m.capabilities.includes(c))?'Required capability unavailable':null;
    if(!reason&&effort&&Array.isArray(request.effortAdapters)&&!request.effortAdapters.includes(m.adapter))reason='This runtime cannot honour the requested effort';
    if(reason){skipped.push({id:m.id,provider:m.provider,reason});continue;}
    rungs.push({id:m.id,provider:m.provider,model:m.model,adapter:m.adapter,effort:m.efforts.includes(effort)?effort:null,capabilities:m.capabilities});
  }
  return {ok:true,schemaVersion:1,revision:policy.revision,updatedAt:policy.updatedAt,workload,profile,kind,source:override.rungs?.[kind]?'override':'default',modelSource:override.models?.[kind]?'override':'default',pin,rungs,skipped,billing:'subscription-only'};
}

const reply=(body,status=200)=>Response.json(body,{status,headers:{'cache-control':'no-store, private'}});
// C2 step 8 (Nov 17, 2026): the rev-24 document is FROZEN as the read-only
// archive of record. Model choice now lives in the counting gate's ladder
// (Rev 36); this policy empties as its last callers migrate (C3 option 3)
// and takes no new revisions. GET and POST /resolve — the serving paths
// every remaining consumer uses — are unchanged. Unfreeze = revert the
// commit that added this block.
export const POLICY_ARCHIVED = { at: '2026-11-17', by: 'C2 step 8', note: 'Read-only archive of record. Model choice lives in the counting gate ladder now; this document takes no new revisions.' };
// Called only on the fixed singleton Durable Object, behind the Worker's gate.
export async function policyStorage(request,storage) {
  const url=new URL(request.url),stored=await storage.get(POLICY_KEY),policy=stored||clone(DEFAULT_POLICY);
  if(request.method==='GET'){const rows=storage.list?await storage.list({prefix:'seen:',limit:1000}):new Map();return reply({ok:true,archived:POLICY_ARCHIVED,policy,connections:[...rows.values()]});}
  if(request.method==='POST'&&url.pathname.endsWith('/resolve')){
    try{const plan=resolvePolicy(policy,await request.json());await storage.put('seen:'+plan.workload+':'+plan.kind,{workload:plan.workload,kind:plan.kind,revision:plan.revision,checkedAt:new Date().toISOString(),rungs:plan.rungs.map(r=>r.id),skipped:plan.skipped});return reply(plan);}catch(e){return reply({error:e.message},400);}
  }
  if(request.method==='PUT'){
    // Frozen (C2 step 8): no new revisions. The document stays byte-identical
    // at its current revision for every remaining resolve consumer.
    return reply({error:'Archived: the shared llm-policy is frozen as a read-only archive of record (C2 step 8, Nov 17, 2026) and takes no new revisions. Model choice lives in the counting gate ladder.',archived:POLICY_ARCHIVED,revision:policy.revision},410);
  }
  return reply({error:'method not allowed'},405);
}

export async function policyRoute(request,env,owner) {
  if(!owner&&request.method!=='GET'&&!(request.method==='POST'&&new URL(request.url).pathname.endsWith('/resolve')))return reply({error:'read-only credential'},403);
  if(Number(request.headers.get('content-length'))>128000)return reply({error:'Policy too large'},413);
  const id=env.MACHINES.idFromName('__shared-llm-policy');
  const body=request.method==='GET'?null:await request.text();if(body&&new TextEncoder().encode(body).byteLength>128000)return reply({error:'Policy too large'},413);
  return env.MACHINES.get(id).fetch(new Request('https://do/policy'+(new URL(request.url).pathname.endsWith('/resolve')?'/resolve':''),{method:request.method,headers:{'content-type':'application/json','X-MS-Role':'llm-policy'},...(body===null?{}:{body})}));
}
