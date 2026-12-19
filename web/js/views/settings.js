// Settings — token, model default, speak voices, chat themes, snippets, scheduler, install kit.
import { allThemes, appThemeId, setAppTheme, followApp, setFollowApp } from '../chat-themes.js?v=3';
import { RATES as VOICE_RATES, voiceRate, setVoiceRate, paintRateButtons } from '../voice-rate.js?v=1';
import {
  S, esc, toast, confirmSheet, install, req, nav, hubDigest,
  speak, SPEAK_TIERS,
  getSpeakEngine, setSpeakEngine, getSpeakEngineFor, setSpeakEngineFor, ensureSpeakTierPrefs,
  getKokoroVoice, setKokoroVoice, getKokoroVoiceFor, setKokoroVoiceFor, KOKORO_VOICES, speakTierSummary,
  getQuickReplyMode, setQuickReplyMode, clearQuickReplySurfaces,
  CHAT_THEMES, getChatThemeId, getChatThemeColors, applyChatTheme, setChatTheme,
  setCustomChatColors, getCustomChatColors,
  chromeControlsHtml, bindChromeControls,
  CHAT_FONTS, getChatChrome, setChatChrome,
  getTabCatalog, getTabbarPins, setTabbarPins, resetTabbarPins,
  enablePush, api,
} from '../app.js';
import { portraitHtml } from './agents.js?v=7';
import { canonModelId, modelOptionsHtml, reconcileProviders } from '../registry.js?v=1';

export function destroy() {}

/* ── Sections ──
   The page is one long template (kept that way so every handler below keeps
   working), then carved into tappable sections: the index lists them, tapping
   one shows only that section with a back bar. Deep-links as #/settings/<slug>.
   Lenny 2026-08-19: "way too long and not helpful — sections I can click into". */
const SECTION_META = {
  'app':            { ico: '🛸', title: 'App',                 hint: 'Install Mothership · how it works' },
  'notices':        { ico: '🔔', title: 'Phone notices',       hint: 'Carl: what reaches your phone, CARL waking himself' },
  'morning':        { ico: '🌅', title: 'Morning brief',       hint: 'Voices · Morning Brief stage cards' },
  'speak':          { ico: '🔊', title: 'Speak voices',        hint: 'Which Kokoro voice reads which button' },
  'quick':          { ico: '⚡', title: 'Quick replies',       hint: 'Where the quick-reply pills live' },
  'app-theme':      { ico: '🌈', title: 'App theme',           hint: 'Colours for the whole of Mothership' },
  'chat-look':      { ico: '🎨', title: 'Chat look',           hint: 'Bubble theme, colours, fonts' },
  'general':        { ico: '⚙️', title: 'General',             hint: 'Default model · hub token' },
  'bottom-bar':     { ico: '📱', title: 'Bottom bar',          hint: 'Which tabs ride the strip, in what order' },
  'providers':      { ico: '🤖', title: 'LLM providers',       hint: 'Claude, GPT, XAI, Anti-Gravity, OpenCode, keys' },
  'claude-sub':     { ico: '🔌', title: 'Claude subscription', hint: 'Stack-wide cutoff for the Claude-sub lane' },
  'bridge':         { ico: '🛰️', title: 'Install bridge',      hint: 'Add another machine to the fleet' },
  'schedules':      { ico: '⏰', title: 'Standing orders',     hint: 'Scheduled Claude runs' },
  'snippets':       { ico: '✂️', title: 'Custom snippets',     hint: 'Reusable text for the composer' },
  'modes':          { ico: '✦', title: 'Mode prompts',         hint: 'Named profession / viewpoint prompts' },
};
const TITLE_TO_SLUG = [
  [/^App$/i, 'app'], [/morning/i, 'morning'], [/speak voices/i, 'speak'], [/quick replies/i, 'quick'],
  [/app theme/i, 'app-theme'], [/chat look/i, 'chat-look'], [/^Settings$/i, 'general'], [/bottom bar/i, 'bottom-bar'], [/llm providers/i, 'providers'],
  [/install bridge/i, 'bridge'], [/standing orders/i, 'schedules'], [/snippets/i, 'snippets'], [/mode prompts/i, 'modes'],
  [/claude subscription/i, 'claude-sub'], [/phone notices/i, 'notices'],
];
const slugFor = (title) => {
  for (const [re, slug] of TITLE_TO_SLUG) if (re.test(title)) return slug;
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'misc';
};
function sectionize(el, openSlug) {
  const kids = [...el.children];
  const sections = [];
  let cur = null;
  let footer = null;
  for (const k of kids) {
    if (k.classList.contains('section-title')) {
      const title = k.textContent.trim();
      cur = { slug: slugFor(title), rawTitle: title, nodes: [k] };
      sections.push(cur);
    } else if (k === kids[kids.length - 1] && k.classList.contains('muted')) {
      footer = k;
    } else if (cur) cur.nodes.push(k);
    else { cur = { slug: 'app', rawTitle: 'App', nodes: [k] }; sections.push(cur); }
  }
  // wrap each section so it can be shown/hidden as one unit (handlers survive — nodes move, not clone)
  const wraps = new Map();
  for (const sec of sections) {
    let wrap = wraps.get(sec.slug);
    if (!wrap) {
      wrap = document.createElement('section');
      wrap.className = 'st-sec';
      wrap.dataset.slug = sec.slug;
      wraps.set(sec.slug, wrap);
      el.appendChild(wrap);
    }
    for (const n of sec.nodes) { if (n.classList.contains('section-title')) n.classList.add('st-sec-title'); wrap.appendChild(n); }
  }
  const order = [...wraps.keys()];
  const meta = (slug, raw) => SECTION_META[slug] || { ico: '•', title: raw.replace(/^[^\p{L}\p{N}]+/u, '').trim(), hint: '' };

  const index = document.createElement('div');
  index.className = 'st-index';
  index.innerHTML = `
    <div class="viewbar"><div class="section-title" style="margin:0">⚙️ Settings</div></div>
    <div class="st-list">
      ${order.map((slug) => { const m = meta(slug, sections.find((x) => x.slug === slug).rawTitle); return `
        <button type="button" class="st-row" data-go="${esc(slug)}">
          <span class="st-ico">${m.ico}</span>
          <span class="st-txt"><strong>${esc(m.title)}</strong>${m.hint ? `<small>${esc(m.hint)}</small>` : ''}</span>
          <span class="st-chev">›</span>
        </button>`; }).join('')}
    </div>`;
  el.insertBefore(index, el.firstChild);
  if (footer) index.appendChild(footer);

  const bar = document.createElement('div');
  bar.className = 'st-bar viewbar';
  bar.innerHTML = `<button type="button" class="btn small ghost st-back">‹ Settings</button><div class="section-title st-bar-title" style="margin:0 0 0 8px"></div>`;
  el.insertBefore(bar, index.nextSibling);

  const show = (slug) => {
    const on = slug && wraps.has(slug) ? slug : null;
    index.hidden = !!on;
    bar.hidden = !on;
    wraps.forEach((w, k) => { w.hidden = k !== on; });
    if (on) {
      const m = meta(on, sections.find((x) => x.slug === on).rawTitle);
      bar.querySelector('.st-bar-title').textContent = `${m.ico} ${m.title}`;
      try { sessionStorage.setItem('ms_settings_sec', on); } catch {}
    } else { try { sessionStorage.removeItem('ms_settings_sec'); } catch {} }
    el.scrollTop = 0;
  };
  index.querySelectorAll('[data-go]').forEach((b) => { b.onclick = () => nav(`settings/${b.dataset.go}`); });
  bar.querySelector('.st-back').onclick = () => nav('settings');
  show(openSlug);
}

export function render(el, parts = []) {
  let model = localStorage.getItem('ms_model') || '';
  // Floating aliases are pinned to the registry id they run as (registry.js, the same map sessions.js uses).
  const pinned = canonModelId(model);
  if (pinned !== model) { model = pinned; localStorage.setItem('ms_model', model); }
  const installCmd = [
    `cd $env:USERPROFILE; iwr ${location.origin}/bridge.zip -OutFile ms-bridge.zip;`,
    `Expand-Archive ms-bridge.zip -DestinationPath mothership-bridge -Force;`,
    `cd mothership-bridge; .\\install.ps1 -HubUrl ${location.origin} -Machine <name>`,
  ].join(' ');

  const installState = install.isStandalone ? 'installed'
    : install.available() ? 'ready' : 'menu';

  el.innerHTML = `
    <div class="section-title">App</div>
    <div class="card">
      <div class="row">
        <div class="grow"><h3>Install Mothership</h3>
          <div class="sub">${installState === 'installed' ? 'Running as an installed app ✓'
            : installState === 'ready' ? 'Add to your home screen for full-screen + notifications'
            : 'Use your browser menu → Install app / Add to Home Screen'}</div></div>
        ${installState === 'installed' ? '<span class="chip green">installed</span>'
          : `<button class="btn small" id="installBtn">⬇ Install</button>`}
      </div>
    </div>

    <div class="card">
      <div class="row">
        <div class="grow"><h3>How Mothership works</h3>
          <div class="sub">The white paper — relay architecture, sessions, fleet, infographics</div></div>
        <a class="btn ghost small" href="/how-it-works" target="_blank">Read 🛸</a>
      </div>
    </div>

    <div class="section-title">🔔 Phone notices</div>
    <div class="card" id="scNotices">
      <p class="sub" style="white-space:normal">Carl sends a notice to this phone when something needs your yes, a session is waiting on you, something failed, or a worker CARL started is done. A chat you are in the middle of never sends "finished": its reply is already in front of you. Routine jobs stay quiet. When the app (or that chat) is open in front of you, nothing is pushed.</p>
      <div class="row" style="margin-top:10px"><div class="grow"><h3>Notifications on this phone</h3><div class="sub" id="scPushState">Checking…</div></div><button class="btn small" id="scPushOn">Turn on</button></div>
      <div class="row" style="margin-top:10px"><div class="grow"><h3>Send notices</h3><div class="sub">Off = nothing reaches the phone or Telegram</div></div><input type="checkbox" id="scNotify" aria-label="Send notices" style="width:24px;height:24px;flex:0 0 auto;margin-left:12px"></div>
      <div class="row" style="margin-top:10px"><div class="grow"><h3>CARL wakes when a worker finishes</h3><div class="sub" id="scWakeSub">He reads the result and tells you</div></div><input type="checkbox" id="scWake" aria-label="CARL wakes when a worker finishes" style="width:24px;height:24px;flex:0 0 auto;margin-left:12px"></div>
      <div class="row" style="margin-top:10px"><div class="grow"><h3>Quiet hours</h3><div class="sub">Only requests for your yes come through, silently</div></div><input type="checkbox" id="scQuiet" aria-label="Quiet hours on" style="width:24px;height:24px;flex:0 0 auto;margin-left:12px"></div>
      <div class="row" style="margin-top:6px;gap:8px;align-items:center"><select id="scQStart" aria-label="Quiet hours start" style="width:auto;flex:1 1 0"></select><span class="sub">to</span><select id="scQEnd" aria-label="Quiet hours end" style="width:auto;flex:1 1 0"></select></div>
      <div class="row" style="margin-top:10px"><div class="grow"><h3>Telegram</h3><div class="sub">On CARL's bot</div></div></div>
      <div class="row" style="margin-top:6px"><select id="scTg" aria-label="Telegram" style="width:100%"><option value="fallback">Only if the phone missed it</option><option value="always">Always too</option><option value="off">Never</option></select></div>
      <div class="row" style="margin-top:10px"><div class="grow"><h3>Sessions you chat with</h3><div class="sub">Fieldagent and every other chat. Workers CARL starts always report.</div></div></div>
      <div class="row" style="margin-top:6px"><select id="scChat" aria-label="Sessions you chat with" style="width:100%"><option value="decisions">Only decisions and failures</option><option value="all">Also when long work finishes while I'm away</option></select></div>
      <div class="sub" id="scMuted" style="margin-top:10px;white-space:normal"></div>
      <div class="row" style="margin-top:10px"><button class="btn small ghost" id="scTest">Send a test notice</button></div>
    </div>

    <div class="section-title">🌅 Morning brief voices</div>
    <div class="card">
      <p class="sub" style="white-space:normal">Each project in the Morning brief has two play buttons: <strong>🔉 Summary</strong> (the one-line state + next action) and <strong>📖 Full read</strong> (the whole page, word for word). Both use the free Workstation Kokoro plant — never the phone voices. Pick which voice reads which.</p>
      <button type="button" class="btn small" id="morningVoicesBtn" style="margin-top:8px">🔊 Choose morning voices</button>
      <p class="sub" style="white-space:normal;margin-top:14px"><strong>🎬 Morning Brief stage</strong> — the full-screen swipe-through (one card per project, its own colour + voice visual). Change any card's colour, voice or effect below, or tap the chips under its name on the stage. Workstation writes it every morning on free Grok/Antigravity; Mothership hosts it, so every phone sees the same cards. Install it as its own home-screen app from <code>/brief</code>.</p>
      <div class="row" style="gap:8px;flex-wrap:wrap;margin-top:8px">
        <button type="button" class="btn small" id="morningCardsBtn">🎬 Cards: order, colours &amp; voices</button>
        <button type="button" class="btn small ghost" id="morningBriefPage">⬇ Install Morning Brief</button>
      </div>
    </div>

    <div class="section-title">🔊 Speak voices</div>
    <div class="card" id="voiceCard">
      <div class="vr-row" id="voiceRateRow" role="group" aria-label="Voice speed"><span class="vr-lbl">Speed</span>${VOICE_RATES.map((r) => `<button type="button" class="vr-btn" data-rate="${r}" aria-pressed="${r === voiceRate()}" aria-label="Voice speed ${r} times">${r}×</button>`).join('')}</div>
      <p class="sub small muted" style="white-space:normal;margin:6px 0 12px">One speed for every read-aloud — the orb, Read it to me, the notice strip's player and the speak buttons. Remembered on this device; the voice keeps its pitch.</p>
      <p class="sub" style="white-space:normal">Chat buttons: <strong>🔈 Summary</strong> · <strong>🔊 Long summary</strong> · <strong>📖 Full reply</strong> · <strong>🔉 2nd opinion short</strong> · <strong>🎧 2nd opinion full</strong>. Each row is independent — changing one does not change the others. Same controls live under <strong>🎙 Speak</strong> in the chat header. Quick replies are a separate <strong>⚡ Quick</strong> pill.</p>
      <p class="sub small muted" style="white-space:normal;margin:6px 0 12px">
        Everything reads through the <strong>🎙 Workstation-Voice-Factory</strong> (Kokoro: Marcus, Lily, June, Charles and Scott) — free, on the box.
        Phone/OS voices were removed 2026-08-18; there is nothing to choose between any more.
      </p>
      <div id="kokoroSettings">
        <p class="sub" style="white-space:normal;margin-bottom:8px">Default Kokoro voice when a tier is set to Kokoro but has no override. Plant health:</p>
        <select id="kokoroVoiceSel" class="voice-tier-sel">
          ${KOKORO_VOICES.map((v) => `<option value="${esc(v.id)}"${getKokoroVoice() === v.id ? ' selected' : ''}>${esc(v.label)} — ${esc(v.desc)}</option>`).join('')}
        </select>
        <div class="row" style="margin-top:8px;gap:8px;flex-wrap:wrap">
          <button class="btn small ghost" id="kokoroPreview">▶ Preview default</button>
          <button class="btn small ghost" id="kokoroHealth">Check plant</button>
        </div>
        <p class="sub small muted" id="kokoroHealthOut" style="white-space:normal;margin-top:8px"></p>
      </div>
      <div class="section-title" style="margin:16px 0 8px;padding:0">Per-button voices</div>
      <div id="voiceTierPicks"><div class="skeleton"></div></div>
      <div class="row" style="margin-top:12px;gap:8px;flex-wrap:wrap">
        <button class="btn small ghost" id="voiceReset">Reset all tiers</button>
      </div>
    </div>

    <div class="section-title">⚡ Quick replies</div>
    <div class="card">
      <p class="sub" style="white-space:normal"><strong>Not audio — separate from Speak.</strong> When a reply ends with a real question + numbered options (or Yes/No), Mothership can paint one-tap chips that fill the composer. Same control lives under <strong>⚡ Quick</strong> in the chat header.</p>
      <select id="quickReplyMode" class="voice-tier-sel">
        <option value="off"${getQuickReplyMode() === 'off' ? ' selected' : ''}>Off — never show (default)</option>
        <option value="inline"${getQuickReplyMode() === 'inline' ? ' selected' : ''}>Inline under the message</option>
        <option value="sticky"${getQuickReplyMode() === 'sticky' ? ' selected' : ''}>Sticky dock above composer (dismissible)</option>
      </select>
      <p class="sub small muted" style="white-space:normal;margin-top:8px">Sticky sat on the composer and ate the screen — that's why default is <strong>off</strong>. Sticky has ✕ + “Never”. Typing/focusing the composer also dismisses the dock.</p>
    </div>

    <div class="section-title">🌈 App theme</div>
    <div class="card" id="appThemeCard">
      <p class="sub" style="white-space:normal">Colours for the <strong>whole</strong> of Mothership — every page, the top bar, the bottom bar, cards and lists. Pick any chat theme, or one of your own from the colour editor. "Default" is the navy it has always been.</p>
      <div class="at-row" id="appThemeRow" role="group" aria-label="App theme"></div>
      <label class="at-follow"><input type="checkbox" id="appThemeFollow"> Chats follow the app theme (off: chats keep their own theme)</label>
    </div>

    <div class="section-title">🎨 Chat look</div>
    <div class="card" id="themeCard">
      <p class="sub" style="white-space:normal">Font and color of <strong>your</strong> messages and of <strong>replies</strong>. Borders on or off. Left-align or a center column of little bubbles — like Claude. Color packs below are optional starters; Custom is the real control.</p>
      <div id="themeChromeHost"></div>
      <div class="theme-grid" id="themeGrid"></div>
      <div class="theme-custom-panel" id="themeCustomPanel" hidden>
        <div class="section-title" style="margin:0 0 10px;padding:0">Custom colors</div>
        <div class="theme-swatch-grid">
          <div class="theme-swatch"><label>Your bubble</label><input type="color" id="tcUserBg" data-k="userBg"></div>
          <div class="theme-swatch"><label>Your border</label><input type="color" id="tcUserBorder" data-k="userBorder"></div>
          <div class="theme-swatch"><label>Your text</label><input type="color" id="tcUserText" data-k="userText"></div>
          <div class="theme-swatch"><label>Reply bubble</label><input type="color" id="tcAiBg" data-k="aiBg"></div>
          <div class="theme-swatch"><label>Reply border</label><input type="color" id="tcAiBorder" data-k="aiBorder"></div>
          <div class="theme-swatch"><label>Reply text</label><input type="color" id="tcAiText" data-k="aiText"></div>
        </div>
        <div class="theme-live-preview" id="themeLivePreview" aria-hidden="true">
          <div class="tlp-user">You — preview</div>
          <div class="tlp-ai">Reply — preview</div>
        </div>
        <div class="row" style="margin-top:10px;gap:8px;flex-wrap:wrap">
          <button class="btn small" id="themeCustomSave">Save custom</button>
          <button class="btn small ghost" id="themeCustomReset">Reset custom defaults</button>
        </div>
      </div>
    </div>

    <div class="section-title">Settings</div>

    <div class="card">
      <div class="field"><label>Default model for new prompts</label>
        <select id="setModel" data-registry-generated="claude">${modelOptionsHtml('claude', '', 'Account default')}</select></div>
      <div class="field"><label>Hub token (pre-load now; enforced when the hub secret is armed)</label>
        <input id="setToken" type="password" placeholder="not set" autocomplete="off"></div>
    </div>

    <div class="section-title">📱 Bottom bar</div>
    <div class="card">
      <p class="sub" style="white-space:normal">On the phone, <strong>More</strong> stays fixed on the right and this list is who rides the scroll strip. Desktop (≥1100px) shows every More tile as a tab and hides More — pins here still apply on the phone. Reorder with ↑↓.</p>
      <div id="tabPinList" class="tab-pin-list"></div>
      <div class="row" style="gap:8px;margin-top:10px;flex-wrap:wrap">
        <button class="btn ghost small" id="tabPinReset">Reset defaults</button>
        <button class="btn ghost small" id="agRoster">Open roster</button>
      </div>
    </div>

    <div class="section-title">🤖 LLM providers</div>
    <div class="card">
      <p class="sub" style="white-space:normal">Same cascade everywhere: <strong>Claude Max → Grok → Antigravity → Codex → opencode</strong>, then paid APIs only if Extra usage is on. Paid APIs (OpenAI, Gemini) buy through the <strong>Workstation-llm-gate</strong> — no vendor key lives on this machine, and every call leaves a receipt in the gate's meter. Kill a provider and every live + archived session on it moves to the next one you pick. Vault sorter, Harry, and new sessions all honor this file.</p>
      <div class="row" style="padding:8px 0 12px;border-bottom:1px solid rgba(255,255,255,.06);gap:10px;align-items:flex-start">
        <div class="grow"><h3>Extra usage</h3>
          <div class="sub" style="white-space:normal">Off = subscriptions only. On = after those fail, OpenAI / Gemini (via the Workstation-llm-gate) may fire.</div></div>
        <button type="button" class="btn small ghost" id="extraUsageBtn">Off</button>
      </div>
      <div id="provList"><div class="skeleton"></div></div>
      <div class="field" style="margin-top:12px"><label>Move everyone to</label>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <select id="rehomeTo" class="voice-tier-sel" style="flex:1;min-width:140px"><option value="grok">Grok</option></select>
          <button type="button" class="btn small" id="rehomeAll">Rehome everyone</button>
        </div>
        <p class="sub small muted" style="white-space:normal;margin-top:6px">Flips every session (including archived) onto that helm. Same move the kill switch does, without turning the old one off.</p>
      </div>
      <div class="field" style="margin-top:10px"><label>Default LLM for new sessions</label>
        <select id="setProvider"><option value="anthropic">Claude</option></select></div>
    </div>

    <div class="section-title">🔌 Claude subscription</div>
    <div class="card">
      <h3>Claude subscription switch</h3>
      <div class="sub" id="claudeSubStatus" style="white-space:normal">Checking…</div>
      <button type="button" class="btn" id="claudeSubBtn" style="width:100%;margin-top:12px;font-weight:600">…</button>
      <p class="sub small muted" style="white-space:normal;margin-top:8px">Subscription lane only — a future API-credit Claude is a different switch.</p>
    </div>

    <div class="section-title">Install bridge on another machine</div>
    <div class="card">
      <p class="sub" style="white-space:normal">Run this in PowerShell on the target machine (Workstation, work Dell…). Just set the machine name.</p>
      <pre class="mono small" style="white-space:pre-wrap; background:#0b1018; padding:10px; border-radius:10px" id="installCmd">${esc(installCmd)}</pre>
      <button class="btn ghost small" id="copyInstall">Copy command</button>
    </div>

    <div class="section-title">⏰ Standing orders — scheduled Claude runs</div>
    <div class="card">
      <p class="sub" style="white-space:normal">Runs fire on ${esc(S.machine || 'the machine')} even while the app is closed — you get the push + spoken recap when they finish.</p>
      <div id="schedList"><div class="skeleton"></div></div>
      <div class="field" style="margin-top:10px"><label>Name</label><input id="scName" placeholder="Morning fleet check"></div>
      <div class="row" style="gap:8px">
        <div class="field grow"><label>Time</label><input id="scTime" type="time" value="07:30"></div>
        <div class="field grow"><label>Days</label>
          <select id="scDays">
            <option value="">Every day</option>
            <option value="12345" selected>Weekdays</option>
            <option value="06">Weekends</option>
          </select></div>
      </div>
      <div class="field"><label>Working folder (blank = home, full memory)</label><input id="scRepo" placeholder=""></div>
      <div class="field"><label>Prompt</label><textarea id="scPrompt" rows="3" placeholder="Run the morning fleet check: Sentinel status, overnight cron failures, summarize in 10 lines."></textarea></div>
      <button class="btn small" id="scAdd">＋ Add standing order</button>
    </div>

    <div class="section-title">Custom snippets</div>
    <div class="card">
      <p class="sub" style="white-space:normal">Shown in the / palette. One per line: <span class="mono">label :: prompt text</span></p>
      <textarea id="setSnips" rows="5" class="mono small"></textarea>
      <button class="btn ghost small" style="margin-top:8px" id="saveSnips">Save snippets</button>
    </div>

    <div class="section-title">✦ Mode prompts</div>
    <div class="card">
      <p class="sub" style="white-space:normal">Named profession / viewpoint prompts. In any chat, tap <strong>✦</strong> in the header → pick a name → <em>Prompt copied to clipboard</em> → paste into the composer. Edit below; use <strong>Assist</strong> to have an LLM rewrite a prompt.</p>
      <div id="modeList"><div class="skeleton"></div></div>
      <div class="field" style="margin-top:12px"><label>New / edit name</label><input id="mpName" placeholder="Expert Coder"></div>
      <div class="field"><label>Emoji</label><input id="mpEmoji" placeholder="💻" maxlength="4" style="max-width:80px"></div>
      <div class="field"><label>Prompt text</label><textarea id="mpText" rows="5" placeholder="You are an expert…"></textarea></div>
      <div class="field"><label>Assist instruction (optional)</label><input id="mpAssist" placeholder="Make it sharper and more concrete"></div>
      <div class="row" style="gap:8px;flex-wrap:wrap;margin-top:8px">
        <button class="btn small" id="mpSaveOne">Save mode</button>
        <button class="btn ghost small" id="mpAssistBtn">✨ Assist with LLM</button>
        <button class="btn ghost small" id="mpReset">Reset defaults</button>
      </div>
      <input type="hidden" id="mpId" value="">
    </div>

    <div class="small muted" style="text-align:center; padding:12px">Mothership Access Hub · ${esc(location.host)}</div>`;

  const installBtn = el.querySelector('#installBtn');
  if (installBtn) installBtn.onclick = () => install.prompt();

  /* ── Bottom bar pins (scroll strip + fixed More) ── */
  const pinList = el.querySelector('#tabPinList');
  const paintPinList = () => {
    const pins = getTabbarPins();
    const onSet = new Set(pins);
    const catalog = getTabCatalog();
    // On first: pins in order; then the rest in catalog order.
    const ordered = [
      ...pins.map((id) => catalog.find((t) => t.id === id)).filter(Boolean),
      ...catalog.filter((t) => !onSet.has(t.id)),
    ];
    pinList.innerHTML = ordered.map((t) => {
      const on = onSet.has(t.id);
      const idx = on ? pins.indexOf(t.id) : -1;
      const ico = t.kind === 'agent' && t.agent
        ? portraitHtml(t.agent, 28)
        : (t.icoHtml || `<span>${esc(t.ico || '·')}</span>`);
      return `<div class="tab-pin-row${on ? '' : ' off'}" data-id="${esc(t.id)}">
        <label class="row" style="gap:10px;align-items:center;flex:1;min-width:0;cursor:pointer;margin:0">
          <input type="checkbox" class="tab-pin-ck" ${on ? 'checked' : ''} data-id="${esc(t.id)}">
          <span class="tab-pin-ico">${ico}</span>
          <span class="tab-pin-meta">
            <span class="tab-pin-name">${esc(t.label)}</span>
            <span class="tab-pin-sub">${esc(t.sub || (t.kind === 'agent' ? 'Agent' : 'Desk'))}</span>
          </span>
        </label>
        <span class="tab-pin-ops">
          <button type="button" class="btn ghost small tab-pin-up" data-id="${esc(t.id)}" ${!on || idx <= 0 ? 'disabled' : ''} title="Move up">↑</button>
          <button type="button" class="btn ghost small tab-pin-dn" data-id="${esc(t.id)}" ${!on || idx < 0 || idx >= pins.length - 1 ? 'disabled' : ''} title="Move down">↓</button>
        </span>
      </div>`;
    }).join('');

    pinList.querySelectorAll('.tab-pin-ck').forEach((ck) => {
      ck.onchange = () => {
        const id = ck.dataset.id;
        let next = getTabbarPins().slice();
        if (ck.checked) {
          if (!next.includes(id)) next.push(id);
        } else {
          next = next.filter((x) => x !== id);
          if (!next.length) {
            ck.checked = true;
            return toast('Keep at least one pin on the bar', 'err');
          }
        }
        setTabbarPins(next);
        toast(ck.checked ? `Pinned ${id}` : `Unpinned ${id}`, 'ok');
        paintPinList();
      };
    });
    pinList.querySelectorAll('.tab-pin-up').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.id;
        const next = getTabbarPins().slice();
        const i = next.indexOf(id);
        if (i <= 0) return;
        [next[i - 1], next[i]] = [next[i], next[i - 1]];
        setTabbarPins(next);
        paintPinList();
      };
    });
    pinList.querySelectorAll('.tab-pin-dn').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.id;
        const next = getTabbarPins().slice();
        const i = next.indexOf(id);
        if (i < 0 || i >= next.length - 1) return;
        [next[i], next[i + 1]] = [next[i + 1], next[i]];
        setTabbarPins(next);
        paintPinList();
      };
    });
  };
  paintPinList();
  el.querySelector('#tabPinReset').onclick = () => {
    resetTabbarPins();
    toast('Bottom bar reset to defaults', 'ok');
    paintPinList();
  };
  el.querySelector('#agRoster').onclick = () => nav('agents');

  /* ── Chat look / bubble themes ── */
  const themeGrid = el.querySelector('#themeGrid');
  const themeCustomPanel = el.querySelector('#themeCustomPanel');
  const themeLivePreview = el.querySelector('#themeLivePreview');
  const colorKeys = ['userBg', 'userBorder', 'userText', 'aiBg', 'aiBorder', 'aiText'];
  const colorInputs = Object.fromEntries(
    colorKeys.map((k) => {
      const input = el.querySelector(`[data-k="${k}"]`);
      return [k, input];
    }),
  );

  /** color input needs #rrggbb — coerce rgba/named to a usable hex when possible. */
  const toColorInput = (val, fallback = '#131a26') => {
    const s = String(val || '').trim();
    if (/^#[0-9a-fA-F]{6}$/.test(s)) return s;
    if (/^#[0-9a-fA-F]{3}$/.test(s)) {
      return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
    }
    const m = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (m) {
      const hex = (n) => Number(n).toString(16).padStart(2, '0');
      return `#${hex(m[1])}${hex(m[2])}${hex(m[3])}`;
    }
    return fallback;
  };

  const paintLivePreview = (colors) => {
    if (!themeLivePreview) return;
    const chrome = getChatChrome();
    const fontOf = (id) => (CHAT_FONTS.find((f) => f.id === id) || CHAT_FONTS[0]).css;
    const u = themeLivePreview.querySelector('.tlp-user');
    const a = themeLivePreview.querySelector('.tlp-ai');
    themeLivePreview.dataset.chatAlign = chrome.align;
    themeLivePreview.dataset.chatBubbles = chrome.bubbles ? '1' : '0';
    themeLivePreview.dataset.chatBorders = chrome.borders ? '1' : '0';
    if (u) {
      u.style.background = colors.userBg;
      u.style.borderColor = chrome.borders ? colors.userBorder : 'transparent';
      u.style.color = colors.userText;
      u.style.boxShadow = chrome.borders ? (colors.userGlow || 'none') : 'none';
      u.style.fontFamily = fontOf(chrome.userFont);
      u.style.borderRadius = chrome.bubbles ? '16px 16px 4px 16px' : '4px';
      u.style.alignSelf = chrome.align === 'center' ? 'center' : 'flex-end';
    }
    if (a) {
      a.style.background = colors.aiBg;
      a.style.borderColor = chrome.borders ? colors.aiBorder : 'transparent';
      a.style.color = colors.aiText;
      a.style.boxShadow = chrome.borders ? (colors.aiGlow || 'none') : 'none';
      a.style.fontFamily = fontOf(chrome.aiFont);
      a.style.borderRadius = chrome.bubbles ? '16px 16px 16px 6px' : '4px';
      a.style.alignSelf = chrome.align === 'center' ? 'center' : 'flex-start';
    }
  };

  const loadCustomInputs = () => {
    const c = getCustomChatColors();
    if (colorInputs.userBg) colorInputs.userBg.value = toColorInput(c.userBg, '#2b3548');
    if (colorInputs.userBorder) colorInputs.userBorder.value = toColorInput(c.userBorder, '#3d4a61');
    if (colorInputs.userText) colorInputs.userText.value = toColorInput(c.userText, '#f4f6fa');
    if (colorInputs.aiBg) colorInputs.aiBg.value = toColorInput(c.aiBg, '#141a24');
    if (colorInputs.aiBorder) colorInputs.aiBorder.value = toColorInput(c.aiBorder, '#2a3344');
    if (colorInputs.aiText) colorInputs.aiText.value = toColorInput(c.aiText, '#e8edf5');
  };

  const readInputs = () => ({
    userBg: colorInputs.userBg?.value || '#2b3548',
    userBorder: colorInputs.userBorder?.value || '#3d4a61',
    userText: colorInputs.userText?.value || '#f4f6fa',
    aiBg: colorInputs.aiBg?.value || '#141a24',
    aiBorder: colorInputs.aiBorder?.value || '#2a3344',
    aiText: colorInputs.aiText?.value || '#e8edf5',
  });

  const paintChromeHost = () => {
    const host = el.querySelector('#themeChromeHost');
    if (!host) return;
    host.innerHTML = chromeControlsHtml();
    bindChromeControls(host, { onChange: () => paintLivePreview(getChatThemeColors()) });
  };
  paintChromeHost();

  const drawThemeGrid = () => {
    const active = getChatThemeId();
    const cards = [
      {
        id: 'custom',
        name: 'Custom',
        emoji: '🎨',
        desc: 'Your fonts, colors, borders, layout',
        isCustom: true,
        ...getChatThemeColors('custom'),
      },
      ...CHAT_THEMES.map((t) => ({ ...t, isCustom: false })),
    ];
    themeGrid.innerHTML = cards.map((t) => `
      <button type="button" class="theme-card${active === t.id ? ' on' : ''}" data-theme="${esc(t.id)}" aria-pressed="${active === t.id}">
        <div class="theme-name"><span>${t.emoji || ''} ${esc(t.name)}</span>${active === t.id ? '<span class="chip mini green">on</span>' : ''}</div>
        <div class="theme-desc">${esc(t.desc)}</div>
        <div class="theme-preview${t.id === 'bare-ink' ? ' bare' : ''}" aria-hidden="true">
          <div class="tp-user" style="background:${esc(t.userBg)};border-color:${esc(t.userBorder)};color:${esc(t.userText)};box-shadow:${esc(t.userGlow || 'none')}">You</div>
          <div class="tp-ai" style="background:${esc(t.aiBg)};border-color:${esc(t.aiBorder)};color:${esc(t.aiText)};box-shadow:${esc(t.aiGlow || 'none')}">AI reply</div>
        </div>
      </button>`).join('');

    themeGrid.querySelectorAll('.theme-card').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.theme;
        setChatTheme(id);
        if (id === 'custom') {
          themeCustomPanel.hidden = false;
          loadCustomInputs();
          paintLivePreview(getChatThemeColors('custom'));
        } else {
          themeCustomPanel.hidden = true;
        }
        drawThemeGrid();
        toast(`${id === 'custom' ? 'Custom' : CHAT_THEMES.find((x) => x.id === id)?.name || id} theme on`, 'ok');
      };
    });

    themeCustomPanel.hidden = active !== 'custom';
    if (active === 'custom') {
      loadCustomInputs();
      paintLivePreview(getChatThemeColors('custom'));
    }
  };

  drawThemeGrid();

  /* ── App theme (2026-10-22): one pick recolours every page through the design-system vars ── */
  const atRow = el.querySelector('#appThemeRow');
  const atFollow = el.querySelector('#appThemeFollow');
  const drawAppRow = () => {
    if (!atRow) return;
    const cur = appThemeId();
    atRow.innerHTML = `<button type="button" class="at-sw at-def" data-app="" aria-pressed="${!cur}" title="Default · the navy"><i style="background:#0a0e14;box-shadow:inset 0 0 0 4px #5b9dff"></i><span>Default</span></button>`
      + allThemes().map((t) => `<button type="button" class="at-sw" data-app="${esc(t.id)}" aria-pressed="${cur === t.id}" title="${esc(t.label)} · ${t.custom ? 'yours' : t.light ? 'light' : 'dark'}" style="background:${esc(t.v.bg)};border-color:${esc(t.v.line2)}"><i style="background:${esc(t.v.accent)}"></i><span style="color:${esc(t.v.text)}">${esc(t.label)}</span></button>`).join('')
      + `<button type="button" class="at-sw at-add" id="appThemeCustom" title="Custom colours…">＋ Custom</button>`;
    if (atFollow) atFollow.checked = followApp();
  };
  drawAppRow();
  if (atRow) atRow.onclick = (e) => {
    if (e.target.closest('#appThemeCustom')) {
      import('../theme-editor.js?v=2').then((m) => m.openThemeEditor({ themeId: /^cu-/.test(appThemeId()) ? appThemeId() : null, onApply: (id) => { setAppTheme(id); drawAppRow(); drawThemeGrid(); } })).catch(() => toast('The colour editor could not load', 'err'));
      return;
    }
    const b = e.target.closest('.at-sw[data-app]');
    if (!b) return;
    setAppTheme(b.dataset.app);
    drawAppRow(); drawThemeGrid();
    toast(b.dataset.app ? `${b.title.split(' · ')[0]} on the whole app` : 'Default colours', 'ok');
  };
  if (atFollow) atFollow.onchange = () => { setFollowApp(atFollow.checked); drawThemeGrid(); toast(atFollow.checked ? 'Chats follow the app theme' : 'Chats keep their own theme', 'ok'); };

  const markCustomSelected = () => {
    themeGrid.querySelectorAll('.theme-card').forEach((b) => {
      const on = b.dataset.theme === 'custom';
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
      const name = b.querySelector('.theme-name');
      if (!name) return;
      let chip = name.querySelector('.chip');
      if (on && !chip) {
        name.insertAdjacentHTML('beforeend', '<span class="chip mini green">on</span>');
      } else if (!on && chip) {
        chip.remove();
      }
    });
    // Refresh custom card mini-preview colors
    const customCard = themeGrid.querySelector('.theme-card[data-theme="custom"]');
    if (customCard) {
      const t = getChatThemeColors('custom');
      const u = customCard.querySelector('.tp-user');
      const a = customCard.querySelector('.tp-ai');
      if (u) {
        u.style.background = t.userBg;
        u.style.borderColor = t.userBorder;
        u.style.color = t.userText;
        u.style.boxShadow = t.userGlow || 'none';
      }
      if (a) {
        a.style.background = t.aiBg;
        a.style.borderColor = t.aiBorder;
        a.style.color = t.aiText;
        a.style.boxShadow = t.aiGlow || 'none';
      }
    }
  };

  Object.values(colorInputs).forEach((input) => {
    if (!input) return;
    input.oninput = () => {
      // Persist + live-apply on every drag so it sticks if they leave Settings mid-tweak
      const painted = setCustomChatColors(readInputs());
      paintLivePreview(painted);
      markCustomSelected();
      themeCustomPanel.hidden = false;
    };
  });

  el.querySelector('#themeCustomSave').onclick = () => {
    setCustomChatColors(readInputs());
    drawThemeGrid();
    toast('Custom theme saved', 'ok');
  };
  el.querySelector('#themeCustomReset').onclick = () => {
    const defaults = {
      userBg: '#2b3548',
      userBorder: '#3d4a61',
      userText: '#f4f6fa',
      aiBg: '#141a24',
      aiBorder: '#2a3344',
      aiText: '#e8edf5',
    };
    setCustomChatColors(defaults);
    setChatChrome({ userFont: 'inter', aiFont: 'inter', userText: '', aiText: '', borders: true, align: 'center', bubbles: true });
    loadCustomInputs();
    paintLivePreview(getChatThemeColors('custom'));
    drawThemeGrid();
    paintChromeHost();
    toast('Custom reset to Claude-desk starter', 'ok');
  };

  /* ── Morning brief voices (Kokoro only — the sheet lives with the view) ── */
  const morningVoicesBtn = el.querySelector('#morningVoicesBtn');
  if (morningVoicesBtn) {
    morningVoicesBtn.onclick = async () => {
      const m = await import('./morning.js?v=108');
      m.openMorningVoiceSheet();
    };
  }
  const morningBriefPage = el.querySelector('#morningBriefPage');
  if (morningBriefPage) morningBriefPage.onclick = () => { location.href = '/brief'; };
  const morningCardsBtn = el.querySelector('#morningCardsBtn');
  if (morningCardsBtn) {
    morningCardsBtn.onclick = async () => {
      const b = await import('./brief.js?v=11');
      let digest = null;
      try { digest = await hubDigest(); } catch {}
      if (!digest?.projects?.length) try { digest = await req('digest.get', {}, 15000); } catch {}
      b.openBriefSettings(digest || { projects: [] });
    };
  }

  /* ── Speak voices (Workstation Kokoro only — phone TTS removed 2026-08-18) ── */
  const paintEngineUI = () => {}; // engine is constant now; kept as a no-op for callers
  // Carl's voice speed (2026-10-23): one device-wide setting (voice-rate.js).
  const vrRow = el.querySelector('#voiceRateRow');
  if (vrRow) vrRow.onclick = (e) => {
    const b = e.target.closest('.vr-btn'); if (!b) return;
    const r = setVoiceRate(Number(b.dataset.rate));
    paintRateButtons(vrRow, r);
    toast(`Voice speed ${r}×`, 'ok');
  };
  const kokoroSel = el.querySelector('#kokoroVoiceSel');
  if (kokoroSel) {
    kokoroSel.onchange = () => {
      setKokoroVoice(kokoroSel.value);
      toast(`Default Kokoro → ${KOKORO_VOICES.find((x) => x.id === kokoroSel.value)?.label || kokoroSel.value}`, 'ok');
      drawVoices();
    };
  }
  el.querySelector('#kokoroPreview')?.addEventListener('click', (e) => {
    const v = KOKORO_VOICES.find((x) => x.id === getKokoroVoice()) || KOKORO_VOICES[0];
    speak(v.sample, e.currentTarget, { engine: 'kokoro', kokoroVoice: v.id });
  });
  el.querySelector('#kokoroHealth')?.addEventListener('click', async () => {
    const out = el.querySelector('#kokoroHealthOut');
    if (out) out.textContent = 'Checking…';
    try {
      const r = await req('tts.health', {}, 5000);
      if (out) {
        if (r?.available || r?.ok) {
          out.textContent = `Online · ${r.health?.gpu_name || r.health?.device || 'ok'} · engine ${r.health?.engine || 'kokoro'} · lean ${(r.health?.lean || []).join(', ')}`;
        } else {
          out.textContent = r?.error || 'Workstation-Voice-Factory offline (serve_tts.py on Workstation is not answering)';
        }
      }
    } catch (err) {
      if (out) out.textContent = err.message || 'Bridge offline';
    }
  });
  const qr = el.querySelector('#quickReplyMode');
  if (qr) {
    qr.onchange = () => {
      setQuickReplyMode(qr.value);
      if (qr.value === 'off') clearQuickReplySurfaces(document);
      toast(qr.value === 'off' ? 'Quick replies off' : qr.value === 'sticky' ? 'Quick replies: sticky dock' : 'Quick replies: inline', 'ok');
    };
  }

  const voiceTierPicks = el.querySelector('#voiceTierPicks');
  // KOKORO ONLY. The phone dropdown, the per-tier Phone/Kokoro toggle and the
  // whole OS voice catalog were removed 2026-08-18 — every tier reads through
  // the Workstation plant, so the only choice left is WHICH Kokoro voice.
  const drawVoices = () => {
    if (!voiceTierPicks) return;
    ensureSpeakTierPrefs();
    voiceTierPicks.innerHTML = SPEAK_TIERS.map((t) => {
      const kCur = getKokoroVoiceFor(t.id);
      const kOpts = KOKORO_VOICES.map((v) =>
        `<option value="${esc(v.id)}"${kCur === v.id ? ' selected' : ''}>${esc(v.label)} — ${esc(v.desc)}</option>`).join('');
      return `
        <div class="voice-tier speak-tier-card">
          <div class="row" style="align-items:center;gap:8px;margin-bottom:6px">
            <strong class="grow">${t.icon} ${esc(t.label)}</strong>
            <button class="btn small ghost voice-tier-play" data-tier="${esc(t.id)}" title="Preview this button">▶ Preview</button>
          </div>
          <p class="sub small muted" style="margin:0 0 8px;white-space:normal">${esc(t.sub || '')}</p>
          <select class="voice-tier-sel" data-tier="${esc(t.id)}" data-kind="kokoro">${kOpts}</select>
          <div class="sub small muted voice-tier-cur">Now: ${esc(speakTierSummary(t.id))}</div>
        </div>`;
    }).join('');

    voiceTierPicks.querySelectorAll('.voice-tier-sel').forEach((sel) => {
      sel.onchange = () => {
        const tier = sel.dataset.tier;
        setKokoroVoiceFor(tier, sel.value);
        toast(`${SPEAK_TIERS.find((t) => t.id === tier)?.icon || ''} voice saved`, 'ok');
        drawVoices();
      };
    });
    voiceTierPicks.querySelectorAll('.voice-tier-play').forEach((btn) => {
      btn.onclick = () => {
        const tier = SPEAK_TIERS.find((t) => t.id === btn.dataset.tier);
        if (!tier) return;
        speak(tier.sample, btn, { voice: tier.id, kokoroVoice: getKokoroVoiceFor(tier.id) });
      };
    });
  };

  drawVoices();
  el.querySelector('#voiceReset')?.addEventListener('click', async () => {
    if (!(await confirmSheet({
      title: 'Reset speak voices?',
      body: 'All four buttons clear their per-tier engine + voice overrides (back to defaults).',
      confirmText: 'Reset',
    }))) return;
    SPEAK_TIERS.forEach((t) => {
      setVoicePref(t.id, '');
      setKokoroVoiceFor(t.id, '');
      setSpeakEngineFor(t.id, '');
    });
    drawVoices();
    toast('Tiers reset to defaults', 'ok');
  });

  const sel = el.querySelector('#setModel');
  sel.value = model;
  if (sel.selectedIndex < 0) sel.value = '';
  sel.onchange = () => { localStorage.setItem('ms_model', sel.value); toast('Model saved', 'ok'); };

  const tok = el.querySelector('#setToken');
  tok.value = S.token || '';
  tok.onchange = () => {
    S.token = tok.value.trim();
    if (S.token) localStorage.setItem('ms_token', S.token); else localStorage.removeItem('ms_token');
    toast('Token saved — reload to reconnect with it', 'ok');
  };

  el.querySelector('#copyInstall').onclick = async () => {
    try { await navigator.clipboard.writeText(installCmd); toast('Copied', 'ok'); } catch { toast('Copy blocked', 'err'); }
  };

  /* LLM providers + kill switches */
  const provList = el.querySelector('#provList');
  const extraBtn = el.querySelector('#extraUsageBtn');
  const rehomeTo = el.querySelector('#rehomeTo');
  let lastPolicy = { extraUsage: false, killed: {}, models: {} };
  // ms-v191: no catalog here — the bridge serves every brain's list (see
  // sessions.js modelsFor). Settings renders what providers.list returns.
  // (a second, unused copy of the alias-pin map used to live here — dead code,
  // and a second place the two files' labels could drift; removed, see PIN above.)
  const usageChip = (p) => {
    const u = p && p.usage;
    if (!u) return '';
    if (u.capped === true) return ' <span class="chip mini red">capped</span>';
    const bits = [];
    if (u.pct5h != null) bits.push(`5h ${Math.round(u.pct5h)}%`);
    if (u.pct7d != null) bits.push(`7d ${Math.round(u.pct7d)}%`);
    if (u.extraUsage) bits.push('extra on');
    return bits.length ? ` <span class="chip mini">${esc(bits.join(' · '))}</span>` : '';
  };
  const getReq = (p) => {
    if (p.id === 'anthropic') return 'Claude CLI';
    if (p.id === 'anthropiccredits') return 'Claude CLI + Sub API Credits login';
    if (p.id === 'codex') return 'Codex CLI + ChatGPT login';
    if (p.id === 'grok') return 'grok CLI + SuperGrok login';
    if (p.id === 'antigravity') return 'agy CLI + Google AI Pro login';
    if (p.id === 'opencode') return 'opencode CLI';
    if (p.id === 'openai' || p.id === 'gemini') return 'Workstation-llm-gate (paid, metered)';
    return p.keyEnv || 'key';
  };
  const shortName = (p) => p.short || p.label || p.id;
  const paintExtra = () => {
    extraBtn.textContent = lastPolicy.extraUsage ? 'On' : 'Off';
    extraBtn.classList.toggle('ghost', !lastPolicy.extraUsage);
  };
  const liveOptions = (provs) => provs.filter((p) => p.available && !p.killed && !p.metered);
  const fillSelects = (provs) => {
    const ps = el.querySelector('#setProvider');
    ps.innerHTML = provs.map((p) => {
      const suffix = p.killed ? ' · killed' : (!p.available ? ' · off' : (p.metered ? ' 💸' : ''));
      return `<option value="${esc(p.id)}" ${p.killed || !p.available ? 'disabled' : ''}>${esc(shortName(p))}${suffix}</option>`;
    }).join('');
    const want = localStorage.getItem('ms_provider') || 'grok';
    ps.value = provs.some((p) => p.id === want && !p.killed && p.available) ? want : (liveOptions(provs)[0]?.id || 'grok');
    ps.onchange = () => { localStorage.setItem('ms_provider', ps.value); toast('Default LLM saved', 'ok'); };
    const dests = liveOptions(provs);
    rehomeTo.innerHTML = dests.map((p) => `<option value="${esc(p.id)}">${esc(shortName(p))}</option>`).join('')
      || '<option value="">(none live)</option>';
  };
  const drawProviders = (provsRaw, policy) => {
    const provs = reconcileProviders(provsRaw); // R2: model menus come from the registry
    lastPolicy = policy || lastPolicy;
    paintExtra();
    fillSelects(provs);
    // Settings → default Claude model for NEW sessions: same list the bridge serves.
    try {
      const claude = provs.find((p) => p.id === 'anthropic');
      const sel = el.querySelector('#setModel');
      if (sel && claude && Array.isArray(claude.models) && claude.models.length) {
        const cur = sel.value;
        sel.innerHTML = [['', 'Account default'], ...claude.models.map((m) => [m.id, m.name])]
          .map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join('');
        sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
      }
    } catch { /* keep the static options */ }
    provList.innerHTML = provs.map((p) => {
      const killed = !!p.killed;
      const live = (p.models || []).map(m => [m.id, m.name]);
      const defRow = (p.models || []).find(m => m.id === p.defaultModel);
      const models = live.length ? [['', defRow ? `Default (${defRow.name})` : (p.id === 'anthropic' ? 'Account default' : 'Default')], ...live] : [['', 'Default']];
      const curModel = (lastPolicy.models && lastPolicy.models[p.id]) || '';
      const selected = (p.models || []).find(m => m.id === (curModel || p.defaultModel));
      return `
      <div class="prov-kill-row ${killed ? 'is-killed' : ''}" data-pid="${esc(p.id)}">
        <div class="grow">
          <strong>${esc(shortName(p))}</strong>${p.metered ? ' <span class="chip mini amber">💸</span>' : ''}${usageChip(p)}
          ${killed ? ' <span class="chip mini red">killed</span>' : (p.available ? ' <span class="chip mini blue">ready</span>' : ' <span class="chip mini">off</span>')}
          ${p.available ? '' : `<div class="sub small muted">needs <span class="mono">${esc(getReq(p))}</span></div>`}
        </div>
        <select class="voice-tier-sel prov-model" aria-label="${esc(shortName(p))} model" data-pid="${esc(p.id)}" ${killed || !models.length ? 'disabled' : ''}>
          ${models.map(([id, name]) => `<option value="${esc(id)}" ${curModel === id ? 'selected' : ''}>${esc(name)}</option>`).join('')}
        </select>
        ${selected?.efforts?.length ? `<select class="voice-tier-sel prov-effort" aria-label="${esc(shortName(p))} reasoning effort" data-pid="${esc(p.id)}" ${killed ? 'disabled' : ''}>
          ${selected.efforts.map(e => `<option value="${esc(e)}" ${e === (lastPolicy.efforts?.[p.id] || selected.defaultEffort) ? 'selected' : ''}>${esc(e === 'xhigh' ? 'Extra High' : e[0].toUpperCase() + e.slice(1))}</option>`).join('')}
        </select>` : ''}
        <button type="button" class="btn small ${killed ? '' : 'ghost'} prov-kill" data-pid="${esc(p.id)}">${killed ? 'Unkill' : 'Kill'}</button>
      </div>`;
    }).join('');
    provList.querySelectorAll('.prov-kill').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.pid;
        const p = provs.find((x) => x.id === id);
        if (!p) return;
        if (p.killed) {
          try {
            const r = await req('providers.unkill', { provider: id });
            toast(`Unkilled ${shortName(p)}`, 'ok');
            reloadProviders(r);
          } catch (e) { toast(e.message, 'err'); }
          return;
        }
        const dests = liveOptions(provs).filter((x) => x.id !== id);
        const to = dests[0]?.id || '';
        const ok = await confirmSheet({
          title: `Kill ${shortName(p)}?`,
          body: to
            ? `Every session currently on ${shortName(p)} moves to ${dests[0].short || dests[0].id}. New chats cannot pick it until you unkill.`
            : `Kill ${shortName(p)} as an option. No other live helm to move sessions onto.`,
          confirmText: 'Kill it',
        });
        if (!ok) return;
        try {
          const r = await req('providers.kill', { provider: id, to });
          toast(r.moved ? `Killed · moved ${r.moved} to ${r.to}` : `Killed ${shortName(p)}`, 'ok');
          reloadProviders(r);
        } catch (e) { toast(e.message, 'err'); }
      };
    });
    provList.querySelectorAll('.prov-model').forEach((sel) => {
      sel.onchange = async () => {
        try {
          const r = await req('providers.policy.set', { models: { [sel.dataset.pid]: sel.value } });
          lastPolicy = r.policy || lastPolicy;
          reloadProviders(r);
          toast('Model saved', 'ok');
        } catch (e) { toast(e.message, 'err'); }
      };
    });
    provList.querySelectorAll('.prov-effort').forEach(sel => {
      sel.onchange = async () => {
        try {
          const r = await req('providers.policy.set', { efforts: { [sel.dataset.pid]: sel.value } });
          reloadProviders(r);
          toast('Reasoning effort saved', 'ok');
        } catch (e) { toast(e.message, 'err'); }
      };
    });
  };
  const reloadProviders = (r) => {
    if (r && r.policy) lastPolicy = r.policy;
    req('providers.list').then((x) => {
      if (x.policy) lastPolicy = x.policy;
      drawProviders(x.providers || [], lastPolicy);
    }).catch((e) => { provList.innerHTML = `<div class="sub">${esc(e.message || 'failed')}</div>`; });
  };
  extraBtn.onclick = async () => {
    try {
      const r = await req('providers.policy.set', { extraUsage: !lastPolicy.extraUsage });
      lastPolicy = r.policy || lastPolicy;
      paintExtra();
      toast(lastPolicy.extraUsage ? 'Extra usage ON — Console/APIs may fire as backup' : 'Extra usage OFF — subscriptions only', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  };
  el.querySelector('#rehomeAll').onclick = async () => {
    const to = rehomeTo.value;
    if (!to) return toast('Pick a live helm first', 'err');
    const ok = await confirmSheet({
      title: 'Rehome everyone?',
      body: `Every session (live + archived) moves to ${to}. Same move as a kill switch, without killing the old provider.`,
      confirmText: 'Move them',
    });
    if (!ok) return;
    try {
      const r = await req('providers.rehome', { to });
      toast(`Moved ${r.moved || 0} sessions → ${to}`, 'ok');
    } catch (e) { toast(e.message, 'err'); }
  };
  if (S.online) req('providers.list').then((r) => {
    lastPolicy = r.policy || lastPolicy;
    drawProviders(r.providers || [], lastPolicy);
  }).catch(() => { provList.innerHTML = '<div class="sub">Machine offline</div>'; });
  else provList.innerHTML = '<div class="sub">Machine offline</div>';

  /* ── Claude subscription switch (bridge/data/claude-sub-switch.json) ──
     Targets ONLY the Claude-sub CLI lane (Max login). Nothing is persisted
     client-side — every render re-reads state from the bridge handler. */
  let claudeSubOff = false;
  const claudeSubBtn = el.querySelector('#claudeSubBtn');
  const claudeSubStatus = el.querySelector('#claudeSubStatus');
  const paintClaudeSub = () => {
    claudeSubStatus.textContent = claudeSubOff
      ? 'Claude subscription CUT — sessions ride Grok → next available'
      : 'Normal — Claude subscription available; walk-up can return to it';
    claudeSubBtn.textContent = claudeSubOff ? '🔌 Turn Claude subscription back ON' : '🔌 Cut Claude subscription';
    claudeSubBtn.classList.toggle('danger', claudeSubOff);
    claudeSubBtn.classList.toggle('ghost', !claudeSubOff);
  };
  if (claudeSubBtn && claudeSubStatus) {
    if (S.online) {
      req('claude.subswitch', {}).then((r) => { claudeSubOff = !!r.off; paintClaudeSub(); })
        .catch(() => { claudeSubStatus.textContent = 'Could not read switch state'; });
    } else {
      claudeSubStatus.textContent = 'Machine offline';
      claudeSubBtn.disabled = true;
    }
    claudeSubBtn.onclick = async () => {
      const prev = claudeSubOff;
      claudeSubOff = !claudeSubOff; // optimistic flip
      paintClaudeSub();
      try {
        const r = await req('claude.subswitch', { set: claudeSubOff });
        claudeSubOff = !!r.off;
        paintClaudeSub();
        toast(claudeSubOff ? 'Claude subscription CUT stack-wide' : 'Claude subscription back on', 'ok');
      } catch (e) {
        claudeSubOff = prev; // revert on error
        paintClaudeSub();
        toast(e.message || 'Failed to flip switch', 'err');
      }
    };
  }

  /* standing orders */
  const schedList = el.querySelector('#schedList');
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const drawScheds = (schedules) => {
    schedList.innerHTML = (schedules || []).length ? schedules.map((sc) => `
      <div class="row" style="padding:6px 0;border-top:1px solid rgba(255,255,255,.06)">
        <div class="grow"><strong>${esc(sc.name || sc.id)}</strong>
          <div class="sub small">${esc(sc.time)} · ${(sc.days || []).length ? sc.days.map((d) => dayNames[d]).join(' ') : 'daily'} · ${esc(String(sc.prompt || '').slice(0, 60))}</div></div>
        <button class="btn small ghost" data-del="${esc(sc.id)}">🗑</button>
      </div>`).join('') : '<div class="sub">No standing orders yet.</div>';
    schedList.querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
      try { const r = await req('sched.delete', { schedId: b.dataset.del }); drawScheds(r.schedules); toast('Deleted', 'ok'); }
      catch (e) { toast(e.message, 'err'); }
    });
  };
  if (S.online) req('sched.list').then((r) => drawScheds(r.schedules)).catch(() => { schedList.innerHTML = '<div class="sub">Machine offline</div>'; });
  else schedList.innerHTML = '<div class="sub">Machine offline</div>';
  el.querySelector('#scAdd').onclick = async () => {
    const days = (el.querySelector('#scDays').value || '').split('').map(Number);
    try {
      const r = await req('sched.save', { schedule: {
        name: el.querySelector('#scName').value.trim() || 'standing order',
        time: el.querySelector('#scTime').value,
        days,
        repo: el.querySelector('#scRepo').value.trim() || null,
        prompt: el.querySelector('#scPrompt').value.trim(),
      } });
      drawScheds(r.schedules);
      el.querySelector('#scPrompt').value = '';
      toast('Standing order saved ⏰', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  };

  const snipEl = el.querySelector('#setSnips');
  try {
    snipEl.value = (JSON.parse(localStorage.getItem('ms_snippets') || '[]')).map((s) => `${s.label} :: ${s.text}`).join('\n');
  } catch {}
  el.querySelector('#saveSnips').onclick = () => {
    const arr = snipEl.value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const i = l.indexOf('::');
      return i > 0 ? { label: l.slice(0, i).trim(), text: l.slice(i + 2).trim() } : { label: l.slice(0, 30), text: l };
    });
    localStorage.setItem('ms_snippets', JSON.stringify(arr));
    toast(`${arr.length} snippets saved`, 'ok');
  };

  /* ── Mode prompts editor ── */
  let modes = [];
  const modeList = el.querySelector('#modeList');
  const mpId = el.querySelector('#mpId');
  const mpName = el.querySelector('#mpName');
  const mpEmoji = el.querySelector('#mpEmoji');
  const mpText = el.querySelector('#mpText');
  const drawModes = () => {
    modeList.innerHTML = modes.length ? modes.map((p) => `
      <div class="row mode-row" style="padding:8px 0;border-top:1px solid rgba(255,255,255,.06);align-items:flex-start">
        <div class="grow">
          <strong>${esc(p.emoji || '✦')} ${esc(p.name)}</strong>
          <div class="sub small" style="white-space:normal;margin-top:2px">${esc(String(p.text || '').slice(0, 120))}${String(p.text || '').length > 120 ? '…' : ''}</div>
        </div>
        <button class="btn small ghost" data-edit="${esc(p.id)}">Edit</button>
        <button class="btn small ghost" data-del="${esc(p.id)}">🗑</button>
      </div>`).join('') : '<div class="sub">No modes yet.</div>';
    modeList.querySelectorAll('[data-edit]').forEach((b) => {
      b.onclick = () => {
        const p = modes.find((x) => x.id === b.dataset.edit);
        if (!p) return;
        mpId.value = p.id;
        mpName.value = p.name || '';
        mpEmoji.value = p.emoji || '';
        mpText.value = p.text || '';
        mpName.focus();
      };
    });
    modeList.querySelectorAll('[data-del]').forEach((b) => {
      b.onclick = async () => {
        if (!(await confirmSheet({ title: 'Delete mode?', body: 'Remove this named prompt from the machine.', confirmText: 'Delete' }))) return;
        modes = modes.filter((x) => x.id !== b.dataset.del);
        try {
          const r = await req('prompts.save', { prompts: modes });
          modes = r.prompts || modes;
          drawModes();
          toast('Deleted', 'ok');
        } catch (e) { toast(e.message, 'err'); }
      };
    });
  };
  const loadModes = async () => {
    if (!S.online) { modeList.innerHTML = '<div class="sub">Machine offline</div>'; return; }
    try {
      const r = await req('prompts.list');
      modes = r.prompts || [];
      drawModes();
    } catch {
      modeList.innerHTML = '<div class="sub">Could not load modes</div>';
    }
  };
  loadModes();
  el.querySelector('#mpSaveOne').onclick = async () => {
    const name = mpName.value.trim();
    const text = mpText.value.trim();
    if (!name || !text) return toast('Name + text required', 'err');
    const id = mpId.value || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48);
    const emoji = mpEmoji.value.trim() || '✦';
    const i = modes.findIndex((x) => x.id === id);
    const row = { id, name, emoji, text };
    if (i >= 0) modes[i] = row; else modes.push(row);
    try {
      const r = await req('prompts.save', { prompts: modes });
      modes = r.prompts || modes;
      mpId.value = ''; mpName.value = ''; mpEmoji.value = ''; mpText.value = '';
      drawModes();
      toast('Mode saved', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  };
  el.querySelector('#mpAssistBtn').onclick = async () => {
    const name = mpName.value.trim() || 'Mode';
    const text = mpText.value.trim();
    if (!text) return toast('Paste or write a prompt first', 'err');
    if (!S.online) return toast('Machine offline', 'err');
    const instruction = el.querySelector('#mpAssist').value.trim() || 'Tighten and improve this system prompt for an AI agent.';
    toast('Assisting…', '');
    try {
      const r = await req('prompts.assist', { name, text, instruction }, 100000);
      if (r.error) return toast(r.error, 'err');
      if (r.text) {
        mpText.value = r.text;
        toast(`Assisted via ${r.provider || 'LLM'}`, 'ok');
      }
    } catch (e) { toast(e.message, 'err'); }
  };
  el.querySelector('#mpReset').onclick = async () => {
    if (!(await confirmSheet({ title: 'Reset mode prompts?', body: 'Replace all modes with the built-in defaults.', confirmText: 'Reset' }))) return;
    try {
      const r = await req('prompts.reset');
      modes = r.prompts || [];
      drawModes();
      toast('Defaults restored', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  };

  wireNotices(el);
  sectionize(el, parts[0] || '');
}

// SuperCARL phone notices (2026-10-15): Lenny's switches live on the bridge
// (data/supercarl/settings.json) so every device and Telegram follow one set.
async function wireNotices(el) {
  const box = el.querySelector('#scNotices');
  if (!box) return;
  const $ = (id) => box.querySelector(id);
  const hours = Array.from({ length: 24 }, (_, h) => `<option value="${h}">${((h + 11) % 12) + 1} ${h < 12 ? 'AM' : 'PM'}</option>`).join('');
  $('#scQStart').innerHTML = hours;
  $('#scQEnd').innerHTML = hours;
  const pushState = async () => {
    const st = $('#scPushState');
    try {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) { st.textContent = 'This browser cannot receive notifications. Install the app from Chrome first.'; $('#scPushOn').hidden = true; return; }
      const reg = await Promise.race([navigator.serviceWorker.ready, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 4000))]);
      const sub = await reg.pushManager.getSubscription();
      const perm = typeof Notification !== 'undefined' ? Notification.permission : 'default';
      st.textContent = sub && perm === 'granted' ? 'On for this phone ✓'
        : perm === 'denied' ? 'Blocked: allow notifications for Mothership in the browser’s site settings.' : 'Off for this phone';
      $('#scPushOn').textContent = sub && perm === 'granted' ? 'Renew' : 'Turn on';
    } catch { st.textContent = 'Could not read this phone’s notification state.'; }
  };
  pushState();
  $('#scPushOn').onclick = async () => { if (await enablePush()) pushState(); };
  $('#scTest').onclick = async () => {
    try {
      const r = await api('/api/push/test', { method: 'POST' });
      toast(r.sent ? `Sent to ${r.sent} device(s)` : 'No device took it: turn on notifications above', r.sent ? 'ok' : 'err');
    } catch (e) { toast(e.message, 'err'); }
  };
  const paint = (r) => {
    const cur = r.settings;
    $('#scNotify').checked = cur.notify.enabled;
    $('#scWake').checked = cur.wake.enabled;
    $('#scQuiet').checked = cur.quietHours.enabled;
    $('#scQStart').value = String(cur.quietHours.start);
    $('#scQEnd').value = String(cur.quietHours.end);
    $('#scTg').value = cur.telegram;
    $('#scWakeSub').textContent = `He reads the result and tells you; at most ${cur.wake.maxPerHour} times an hour, and he pauses after ${cur.wake.maxChain} in a row without a word from you${r.paused ? ` · paused now: ${r.paused.reason}` : ''}`;
    if ($('#scChat')) $('#scChat').value = cur.chatMode === 'all' ? 'all' : 'decisions';
    const muted = Object.keys(cur.muted || {});
    const label = (k) => (k.startsWith('name:') ? k.slice(5) : k);
    const modes = Object.entries(cur.modes || {});
    const lines = [];
    if (muted.length) lines.push(`Muted: ${muted.join(', ')}`);
    const all = modes.filter(([, v]) => v === 'all').map(([k]) => label(k));
    const dec = modes.filter(([, v]) => v === 'decisions').map(([k]) => label(k));
    if (all.length) lines.push(`Also long finishes from: ${all.join(', ')}`);
    if (dec.length) lines.push(`Only decisions and failures from: ${dec.join(', ')}`);
    $('#scMuted').textContent = lines.join(' · ');
  };
  const set = async (patch) => {
    try {
      const r = await req('supercarl.settings.set', { patch });
      if (r && r.ok) { paint(r); toast('Saved', 'ok'); } else toast((r && r.reason) || 'Not saved', 'err');
    } catch (e) { toast(e.message, 'err'); }
  };
  try {
    const r = await req('supercarl.settings', {});
    if (!r || !r.ok) throw new Error((r && r.reason) || 'no answer');
    paint(r);
  } catch (e) {
    for (const id of ['#scNotify', '#scWake', '#scQuiet', '#scQStart', '#scQEnd', '#scTg', '#scChat']) $(id).disabled = true;
    $('#scMuted').textContent = /unknown type/i.test((e && e.message) || '')
      ? 'The bridge on this machine predates Carl notices: tap Update on the Machine page.'
      : `Bridge settings not readable: ${(e && e.message) || 'no answer'}`;
    return;
  }
  $('#scNotify').onchange = (e) => set({ notify: { enabled: e.target.checked } });
  $('#scWake').onchange = (e) => set({ wake: { enabled: e.target.checked } });
  $('#scQuiet').onchange = (e) => set({ quietHours: { enabled: e.target.checked } });
  $('#scQStart').onchange = (e) => set({ quietHours: { start: Number(e.target.value) } });
  $('#scQEnd').onchange = (e) => set({ quietHours: { end: Number(e.target.value) } });
  $('#scTg').onchange = (e) => set({ telegram: e.target.value });
  $('#scChat').onchange = (e) => set({ chatMode: e.target.value });
}
