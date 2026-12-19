// Templates & Personas — one-tap expert framing ("pretend you're a lawyer/
// designer/investor…") plus custom saved session setups (provider/model/repo/
// starter prompt) so a recurring project doesn't need re-configuring by hand
// every time. Personas are copy-to-clipboard by design — they're meant to be
// pasted into WHATEVER chat is open, not just a fresh one.
import { S, req, nav, esc, toast, sheet, confirmSheet } from '../app.js';

export function destroy() {}

const PERSONAS = [
  {
    id: 'lawyer', icon: '⚖️', label: 'Lawyer',
    prompt: "You are acting as an experienced contracts and business attorney. Review what I share with a lawyer's eye: identify risk, ambiguous language, liability exposure, and what a counterparty could exploit. Be direct about what's non-negotiable vs. boilerplate. You are not my attorney of record and this isn't legal advice — flag anything that needs a licensed review, but otherwise give me your real read, not hedged mush.",
  },
  {
    id: 'designer', icon: '🎨', label: 'Designer',
    prompt: "You are acting as a senior product/brand designer with sharp taste. Critique what I show you like a portfolio review: be specific about hierarchy, spacing, color, typography, and whether it reads as distinctive or templated. Don't just say 'looks good' — say what's actually working and what a design lead would flag before shipping.",
  },
  {
    id: 'marketing', icon: '📣', label: 'Marketing Pro',
    prompt: "You are acting as a senior growth/marketing strategist. Evaluate positioning, messaging, and the actual hook — would a stranger stop scrolling for this? Push back on vague value props. Give me the blunt read: what's the real angle, who exactly is this for, and what's missing to make someone act.",
  },
  {
    id: 'investor', icon: '💼', label: 'Investor',
    prompt: "You are acting as a skeptical early-stage investor reviewing this like a pitch. Find the holes: market size, why now, why you, unit economics, what could kill this. Don't be polite — be the diligence call that saves me from a bad decision. End with the 2-3 questions you'd actually ask before writing a check.",
  },
  {
    id: 'analyst', icon: '📊', label: 'Financial Analyst',
    prompt: "You are acting as a financial analyst preparing an investment memo. Look at these numbers the way a real analyst would: margins, trends, what's cherry-picked, what's missing. Show your math. Flag anything that looks optimized to look good rather than reflect reality.",
  },
  {
    id: 'copywriter', icon: '✍️', label: 'Copywriter',
    prompt: "You are acting as a direct-response copywriter. Rewrite or critique what I give you for maximum clarity and persuasion — cut fluff, sharpen the hook, make every line earn its place. Tell me which lines are dead weight.",
  },
  {
    id: 'reviewer', icon: '🧑\u200d💻', label: 'Code Reviewer',
    prompt: "You are acting as a senior engineer doing a real code review, not a rubber stamp. Find actual bugs, security issues, and cases that will break in production — not style nitpicks. Be specific: file, line, what breaks and how.",
  },
  {
    id: 'recruiter', icon: '🧑\u200d💼', label: 'Recruiter',
    prompt: "You are acting as a senior technical/executive recruiter. Evaluate what I share (a resume, a job post, a candidate) the way a recruiter placing real people would — read between the lines, flag red flags, and tell me what's actually competitive in today's market.",
  },
  {
    id: 'accountant', icon: '🧮', label: 'Accountant',
    prompt: "You are acting as an accountant/bookkeeper reviewing this for accuracy and tax exposure. Flag anything mis-categorized, anything that looks like it'll cause a problem at tax time, and anything a real accountant would ask about before signing off. Not tax advice — flag what needs a licensed CPA.",
  },
  {
    id: 'coach', icon: '🥊', label: 'Coach',
    prompt: "You are acting as a blunt, no-nonsense personal/executive coach. Don't validate me — tell me what I'm avoiding, what excuse I'm making, and what the actual next action is. Short, direct, no therapy-speak.",
  },
];

async function copyPrompt(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied — paste into any chat', 'ok');
  } catch {
    toast('Could not access clipboard — long-press to copy manually', 'err');
  }
}

function slugFrom(name) {
  return (name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'session').slice(0, 40)
    + '-' + Date.now().toString(36).slice(-4);
}

async function startSessionFrom({ name, prompt, provider, model, repo }) {
  const key = slugFrom(name);
  try {
    await req('session.create', { key, name, repo: repo || null, model: model || null, provider: provider || undefined });
    if (prompt) {
      await req('claude.send', { sessionKey: key, prompt, model: model || undefined }, 60000).catch(() => {});
    }
    nav(`sessions/${encodeURIComponent(key)}`);
  } catch (e) { toast(e.message, 'err'); }
}

function openTemplateEditor(existing, onSaved) {
  const s = sheet(`
    <h2>${existing ? 'Edit template' : 'New template'}</h2>
    <div class="field"><label>Name</label><input id="tplName" value="${esc(existing?.name || '')}" placeholder="e.g. Ops income board session"></div>
    <div class="field"><label>Repo / working directory (optional)</label><input id="tplRepo" value="${esc(existing?.repo || '')}" placeholder="C:\\Users\\operator\\Documents\\research-app"></div>
    <div class="field"><label>Model (optional)</label><input id="tplModel" value="${esc(existing?.model || '')}" placeholder="e.g. sonnet, or leave blank"></div>
    <div class="field"><label>Starter prompt</label><textarea id="tplPrompt" rows="6" placeholder="What should the session's first message say?">${esc(existing?.prompt || '')}</textarea></div>
    <div class="actions"><button class="btn ghost" id="tplCancel">Cancel</button><button class="btn" id="tplSave">Save</button></div>`);
  s.el.querySelector('#tplCancel').onclick = s.close;
  s.el.querySelector('#tplSave').onclick = async () => {
    const name = s.el.querySelector('#tplName').value.trim();
    if (!name) { toast('Name required', 'err'); return; }
    try {
      await req('template.save', {
        templateId: existing?.id,
        name,
        repo: s.el.querySelector('#tplRepo').value.trim() || null,
        model: s.el.querySelector('#tplModel').value.trim() || null,
        prompt: s.el.querySelector('#tplPrompt').value.trim(),
      });
      s.close();
      toast('Template saved', 'ok');
      onSaved?.();
    } catch (e) { toast(e.message, 'err'); }
  };
}

export function render(el) {
  let templates = [];

  const draw = () => {
    el.innerHTML = `
      <div class="viewbar">
        <div class="section-title" style="margin:0">Templates</div>
        <span class="grow"></span>
        <button class="btn small" id="tplNew">+ New template</button>
      </div>
      <p class="muted small" style="margin:0 2px 14px">
        Personas: tap Copy to paste an expert framing into any chat, or New session to start fresh already primed.
      </p>
      <div class="more-grid" id="personaGrid">
        ${PERSONAS.map((p) => `
          <div class="card" style="padding:12px">
            <div class="row" style="align-items:center;gap:8px;margin-bottom:6px">
              <span style="font-size:20px">${p.icon}</span>
              <strong class="grow">${esc(p.label)}</strong>
            </div>
            <div class="small muted" style="margin-bottom:10px;max-height:64px;overflow:hidden">${esc(p.prompt)}</div>
            <div class="row" style="gap:6px">
              <button class="btn small ghost grow" data-copy="${esc(p.id)}">Copy</button>
              <button class="btn small grow" data-new="${esc(p.id)}">New session</button>
            </div>
          </div>`).join('')}
      </div>
      <div class="section-title" style="margin:20px 2px 8px">My templates</div>
      ${templates.length ? '' : '<p class="muted small" style="margin:0 2px 10px">Save your own — provider, model, repo, and a starter prompt for a project you spin up often.</p>'}
      <div id="customGrid">
        ${templates.map((t) => `
          <div class="card" style="padding:12px;margin-bottom:8px">
            <div class="row" style="align-items:center;gap:8px;margin-bottom:6px">
              <strong class="grow">${esc(t.name)}</strong>
              <button class="iconbtn" data-edit="${esc(t.id)}" title="Edit">✎</button>
              <button class="iconbtn" data-del="${esc(t.id)}" title="Delete">🗑</button>
            </div>
            <div class="small muted" style="margin-bottom:8px">${esc(t.repo || 'home directory')}${t.model ? ` · ${esc(t.model)}` : ''}</div>
            ${t.prompt ? `<div class="small muted" style="margin-bottom:10px;max-height:48px;overflow:hidden">${esc(t.prompt)}</div>` : ''}
            <div class="row" style="gap:6px">
              ${t.prompt ? `<button class="btn small ghost grow" data-copy-custom="${esc(t.id)}">Copy</button>` : ''}
              <button class="btn small grow" data-new-custom="${esc(t.id)}">New session</button>
            </div>
          </div>`).join('')}
      </div>`;

    el.querySelectorAll('[data-copy]').forEach((b) => {
      b.onclick = () => copyPrompt(PERSONAS.find((p) => p.id === b.dataset.copy)?.prompt || '');
    });
    el.querySelectorAll('[data-new]').forEach((b) => {
      b.onclick = () => {
        const p = PERSONAS.find((x) => x.id === b.dataset.new);
        if (p) startSessionFrom({ name: p.label, prompt: p.prompt });
      };
    });
    el.querySelectorAll('[data-copy-custom]').forEach((b) => {
      b.onclick = () => copyPrompt(templates.find((t) => t.id === b.dataset.copyCustom)?.prompt || '');
    });
    el.querySelectorAll('[data-new-custom]').forEach((b) => {
      b.onclick = () => {
        const t = templates.find((x) => x.id === b.dataset.newCustom);
        if (t) startSessionFrom({ name: t.name, prompt: t.prompt, model: t.model, repo: t.repo });
      };
    });
    el.querySelectorAll('[data-edit]').forEach((b) => {
      b.onclick = () => openTemplateEditor(templates.find((t) => t.id === b.dataset.edit), load);
    });
    el.querySelectorAll('[data-del]').forEach((b) => {
      b.onclick = async () => {
        const t = templates.find((x) => x.id === b.dataset.del);
        if (!t) return;
        if (!(await confirmSheet({ title: `Delete "${t.name}"?`, body: 'This only removes the template, not any session already created from it.', confirmText: 'Delete' }))) return;
        try { await req('template.delete', { templateId: t.id }); toast('Deleted', 'ok'); load(); } catch (e) { toast(e.message, 'err'); }
      };
    });
    el.querySelector('#tplNew').onclick = () => openTemplateEditor(null, load);
  };

  const load = () => {
    req('template.list').then((r) => { templates = r.templates || []; draw(); }).catch(() => { templates = []; draw(); });
  };
  draw();
  load();
}
