/* Aloud core — the whole player as one mountable module.
 *
 * TWIN FILE. The canonical copy lives in the aloud repo (public/core.js); the
 * Mothership carries a byte-identical copy at web/js/aloud-core.js so its
 * #/aloud tab IS the app, not a lookalike. Change one, copy to the other in
 * the same pass.
 *
 * Shape:
 *   const a = createAloud({ api, embedded, storageKey });
 *   a.mount(rootEl);      // builds the UI into rootEl, paints current state
 *   a.load(text);         // clean → chunk → prefetch → play
 *   a.unmount();          // tears the DOM down, audio keeps playing
 *
 * State (segments, the two <audio> elements, caches) belongs to the instance,
 * not the DOM, so a host can unmount a tab and remount it mid-sentence.
 *
 * Why it feels instant: text is split at sentence boundaries into deliberately
 * uneven chunks — TARGETS — the first tiny so it returns in ~600ms and yields
 * ~12s of audio while the rest prefetch in parallel. A virtual timeline
 * stitched over the chunks gives the scrub bar, ±15s and lock-screen controls.
 *
 * Aura + karaoke never touch the audio path. Each chunk's blob is decoded ONCE
 * (OfflineAudioContext, off the playing element) into an RMS envelope; the orb
 * reads amplitude from that array and the karaoke word timeline is anchored to
 * the silences in it. No AnalyserNode, no MediaElementSource — nothing that
 * could mute playback on a platform with fussy audio sessions.
 *
 * 2.7 — the text is BROWSABLE. Drag or wheel the carousel anywhere in the read
 * (it no longer steps one sentence per gesture); auto-follow stops while you
 * browse and a floating "Jump to now" pill rises above the scrub bar, exactly
 * the way Spotify's lyrics behave. Double-tap any word — past or future — and
 * playback seeks to that word. Single tap does nothing, so you can read and
 * select without moving the voice.
 */

export const ALOUD_VERSION = '2.19.0';

const CHARS_PER_SEC = 14.0;        // estimate only: Kokoro/Marcus 149 chars → 11.15s
// 2.18 (Lenny: "start reading the instant someone clicks copy"): the first
// chunk is ~one clause. Render time is ~linear in length (167 chars = 0.85 s on
// Workstation, ~90 = ~0.45 s) and the first sound waits for all of it. Chunk 1
// (~300 chars) renders in ~1 s, well inside chunk 0's ~6 s of audio.
const TARGETS = [90, 300, 700, 1000];  // chunk sizes: one clause first, then bigger
const HEAD_MAX = 120;                  // a first sentence longer than this is cut at a clause
const LOOKAHEAD = 3;
const SKIP = 15;
const ENV_HZ = 50;                 // envelope samples per second
const RATES = [1, 1.25, 1.5, 1.75, 2, 2.5, 3];
// Cold Workstation (2.17, 2026-11-01). The voice box unloads its model after 10
// idle minutes; the first read after that took 13-32 s and the old 15 s Worker
// cap answered 502 -> "Workstation is asleep" while Lenny sat at the machine.
// Now: the Worker waits 50 s, a failed chunk is retried before anything is
// said, and opening / returning to Aloud warms the model in the background.
const RETRY_DELAYS = [1500, 4000];       // two more tries for a 5xx / dropped connection
const WAKE_HINT_MS = 3000;               // first chunk slower than this -> "Waking Workstation..."
const WARM_EVERY_MS = 4 * 60 * 1000;     // < the plant's 10 min idle unload
let lastWarm = 0;                        // module-wide: several instances on a page warm once

const DEF = {
  engine: 'workstation', voice: 'marcus', voiceName: 'Marcus',
  rate: 1.25, code: 'skip', auto: 1, watch: 0, fx: 1, karaoke: 1,
  theme: 'ember', custom: { h: 32, s: 90, light: 0 }
};

/* ───────────────────────────────────────────────────────── css */

const CSS = `
.aloud{
  --al-bg:#0A0806; --al-s1:var(--al-sheet); --al-s2:var(--al-row); --al-line:#2E2519;
  --al-text:#F6EFE4; --al-dim:#9C9184; --al-dimmer:#665C50;
  --al-acc:#FF8A3D; --al-acc2:#FFC35E; --al-glow:255,166,78;
  --al-ink:#1A0B04; --al-sheet:#16110C; --al-row:#211A12; --al-tint:255,220,180; --al-bgfx:none;
  --al-pad:max(16px,env(safe-area-inset-left));
  --al-bottom:env(safe-area-inset-bottom,0px);
  --al-serif:"Charter","Iowan Old Style","Palatino Linotype","Book Antiqua",Georgia,"Noto Serif",serif;
  --al-sans:"Outfit","Inter",system-ui,-apple-system,"Segoe UI Variable Text","Segoe UI",Roboto,sans-serif;
  position:relative;display:flex;flex-direction:column;height:100%;min-height:0;
  background:var(--al-bgfx),var(--al-bg);color:var(--al-text);
  font:400 16px/1.5 var(--al-sans);
  -webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent;
  isolation:isolate;overflow:hidden;
}
.aloud.embedded{
  background:var(--al-bgfx),radial-gradient(120% 70% at 50% -10%,rgba(var(--al-glow),.10),transparent 60%);
  --al-s1:rgba(var(--al-tint),.05);--al-s2:rgba(var(--al-tint),.09);--al-line:rgba(var(--al-tint),.12);
}
:where(.aloud) *{box-sizing:border-box}
:where(.aloud) button{font:inherit;color:inherit;background:none;border:0;cursor:pointer;padding:0;margin:0;border-radius:0;box-shadow:none}
.aloud .hide{display:none !important}

/* head */
.al-head{display:flex;align-items:center;gap:8px;padding:12px var(--al-pad) 6px;flex:0 0 auto;z-index:2}
.al-brand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:19px;letter-spacing:-.02em;margin-right:auto}
.al-brand svg{display:block}
.al-ib{width:40px;height:40px;border-radius:12px;background:var(--al-s1);display:grid;place-items:center;color:var(--al-dim);transition:transform .15s,background .15s,color .15s}
.al-ib:active{background:var(--al-s2);transform:scale(.92)}
.al-tog{height:40px;padding:0 12px;border-radius:12px;background:var(--al-s1);color:var(--al-dim);display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:700;letter-spacing:.01em;transition:transform .15s,background .2s,color .2s,box-shadow .2s}
.al-tog:active{transform:scale(.94)}
.al-tog[aria-pressed="true"]{color:var(--al-acc2);background:rgba(var(--al-glow),.12);box-shadow:inset 0 0 0 1px rgba(var(--al-glow),.35)}
.al-tog svg{display:block}

/* stage: the orb docked on top in its own zone, carousel text centered under it.
   The canvas still spans the whole stage so the halo can spill over the words;
   only the DRAW anchor sits in the zone. Aura off collapses the zone. */
.al-stage{position:relative;flex:1 1 auto;min-height:0;display:flex;flex-direction:column}
.al-orbzone{flex:0 0 auto;height:var(--al-orbh,clamp(110px,23vh,200px));transition:height .45s cubic-bezier(.32,.72,0,1)}
.aloud.fx-off .al-orbzone{height:0}
.aloud.al-nochrome .al-head,.aloud.al-nochrome .al-cta{display:none}
.aloud.al-minimal .al-scrub,.aloud.al-minimal .al-times,.aloud.al-minimal .al-chips{display:none}
.aloud.al-minimal .al-sheet,.aloud.al-minimal .al-scrim,.aloud.al-minimal .al-toast{display:none}
.aloud.al-minimal{overflow:visible}
.aloud.al-minimal .al-main{pointer-events:none}
.aloud.al-minimal .al-player{padding-top:0}
.aloud.al-minimal .al-seg{font-size:16.5px;line-height:1.55;padding:2px 6px}
.aloud.al-minimal .al-transport{padding:2px 0 0}
.aloud.al-nochrome .al-seg{font-size:17px;line-height:1.55}
.aloud.al-nochrome .al-doc{gap:12px}
.aloud.al-nochrome .al-play{width:56px;height:56px}
.aloud.al-nochrome .al-play svg{width:24px;height:24px}
.aloud.al-nochrome .al-skip{width:44px;height:44px}
.aloud.al-nochrome .al-skip svg{width:24px;height:24px}
.aloud.al-nochrome .al-transport{gap:18px;padding:4px 0 2px}
.aloud.al-nochrome .al-chips{padding-bottom:6px}
.al-fx{position:absolute;left:0;right:0;bottom:0;top:-64px;width:100%;height:calc(100% + 64px);pointer-events:none;z-index:0;opacity:0;transition:opacity .6s}
.al-fx.on{opacity:.95}
.al-main{position:relative;z-index:1;flex:1 1 auto;min-height:0;overflow:hidden;padding:0 var(--al-pad);touch-action:pan-y;
  -webkit-mask-image:linear-gradient(180deg,transparent 0,#000 10%,#000 90%,transparent 100%);
  mask-image:linear-gradient(180deg,transparent 0,#000 10%,#000 90%,transparent 100%)}
.al-empty{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;text-align:center;padding:24px;color:var(--al-dimmer)}
.al-empty h1{margin:0;font:700 32px/1.1 var(--al-sans);letter-spacing:-.035em;color:var(--al-text);max-width:10ch}
.al-empty p{margin:0;font-size:15px;max-width:32ch;line-height:1.55}
.al-empty .kbd{color:var(--al-dim);font-weight:600}
.al-doc{position:absolute;left:0;right:0;top:0;padding:0 4px;display:flex;flex-direction:column;gap:16px;
  will-change:transform;transition:transform .6s cubic-bezier(.32,.72,0,1)}
.al-seg{
  padding:6px 10px;margin:0;border-radius:14px;text-align:center;
  font:400 20px/1.6 var(--al-serif);letter-spacing:.002em;
  color:var(--al-dim);opacity:.26;transform:scale(.95);
  transition:color .45s,opacity .45s,transform .45s;
  -webkit-user-select:text;user-select:text;cursor:pointer
}
.al-seg.done{opacity:.4}
.al-seg.live{color:var(--al-text);opacity:1;transform:scale(1)}
.al-seg.live.kara{color:var(--al-dimmer)}
.al-seg .w{transition:color .12s;border-radius:4px}
.al-seg .w.done{color:var(--al-text)}
.al-seg .w.on{color:var(--al-acc2);text-shadow:0 0 14px rgba(var(--al-glow),.55);background:rgba(var(--al-glow),.10)}

/* browse mode: the column is dragged/wheeled freely so the read can be
   re-read. The gesture owns the vertical axis (touch-action:none) — .al-main
   has nothing to scroll of its own, and the dock (minimal) never gets it
   because its text is pointer-events:none display-only. */
.aloud:not(.al-minimal) .al-main{touch-action:none}
.al-doc.drag{transition:none}
.al-doc.browse{transition:transform .3s cubic-bezier(.22,.8,.2,1)}
/* the sync pill — floats just above the scrub bar, only while you are away
   from the spoken word; tapping it snaps the carousel back to that word. */
.al-sync{position:absolute;left:50%;bottom:4px;z-index:4;
  display:inline-flex;align-items:center;gap:7px;padding:9px 15px 9px 13px;border-radius:999px;
  font:650 13px/1 var(--al-sans);letter-spacing:.005em;color:var(--al-ink);white-space:nowrap;
  background:linear-gradient(180deg,var(--al-acc2),var(--al-acc));
  box-shadow:0 8px 26px rgba(0,0,0,.55),0 0 0 1px rgba(var(--al-glow),.4);
  opacity:0;transform:translate(-50%,10px) scale(.96);pointer-events:none;
  transition:opacity .22s,transform .26s cubic-bezier(.32,.72,0,1)}
.al-sync.on{opacity:1;transform:translate(-50%,0) scale(1);pointer-events:auto}
.al-sync.on:active{transform:translate(-50%,0) scale(.94)}
.al-sync svg{display:block}
.aloud.al-minimal .al-sync{display:none}

/* player — no background slab: the carousel is masked and bounded, nothing
   scrolls under this block, so it sits directly on the page like the text does */
.al-player{flex:0 0 auto;padding:2px var(--al-pad) 0;z-index:2}
.al-scrub{position:relative;height:28px;display:flex;align-items:center;touch-action:none;cursor:pointer}
.al-track{position:relative;height:5px;width:100%;border-radius:99px;background:var(--al-s2);overflow:hidden}
.al-buf,.al-fill{position:absolute;inset:0;transform-origin:0 50%;transform:scaleX(0);border-radius:99px;will-change:transform}
.al-buf{background:var(--al-line)}
.al-fill{background:linear-gradient(90deg,var(--al-acc2),var(--al-acc))}
.al-knob{position:absolute;top:50%;left:0;width:15px;height:15px;border-radius:50%;background:var(--al-text);
  transform:translate(-50%,-50%);box-shadow:0 1px 8px rgba(0,0,0,.6),0 0 0 4px rgba(var(--al-glow),.18);opacity:0;transition:opacity .2s;pointer-events:none;will-change:left}
.al-scrub.ready .al-knob{opacity:1}
.al-times{display:flex;justify-content:space-between;font-size:12.5px;font-weight:600;color:var(--al-dim);font-variant-numeric:tabular-nums;margin:-2px 2px 0}
.al-transport{display:flex;align-items:center;justify-content:center;gap:28px;padding:6px 0 4px}
.al-skip{width:58px;height:58px;border-radius:20px;display:grid;place-items:center;color:var(--al-text);position:relative;transition:transform .12s,background .12s}
.al-skip:active{background:var(--al-s1);transform:scale(.9)}
.al-skip span{position:absolute;font-size:9.5px;font-weight:800;letter-spacing:-.02em;margin-top:1.5px}
.al-play{width:76px;height:76px;border-radius:50%;display:grid;place-items:center;
  background:linear-gradient(150deg,var(--al-acc2),var(--al-acc));color:var(--al-ink);
  box-shadow:0 8px 30px -8px rgba(var(--al-glow),.75),inset 0 1px 0 rgba(255,255,255,.35);transition:transform .12s,box-shadow .3s}
.al-play:active{transform:scale(.93)}
.al-play.busy{background:var(--al-s2);color:var(--al-dim);box-shadow:none}
.aloud.speaking .al-play{box-shadow:0 10px 40px -6px rgba(var(--al-glow),.9),inset 0 1px 0 rgba(255,255,255,.35)}
.al-chips{display:flex;gap:8px;justify-content:center;padding-bottom:8px;flex-wrap:wrap}
.al-chip{padding:7px 14px;border-radius:99px;background:var(--al-s1);font-size:13px;font-weight:650;color:var(--al-dim);font-variant-numeric:tabular-nums;transition:transform .12s;white-space:nowrap}
.al-chip:active{transform:scale(.94)}
.al-chip b{color:var(--al-text);font-weight:700}

/* cta */
.al-cta{flex:0 0 auto;padding:2px var(--al-pad) calc(12px + var(--al-bottom));z-index:2}
.al-paste{width:100%;height:62px;border-radius:20px;background:linear-gradient(150deg,var(--al-acc2),var(--al-acc));color:var(--al-ink);
  font-size:17px;font-weight:800;letter-spacing:.005em;display:flex;align-items:center;justify-content:center;gap:10px;
  box-shadow:0 10px 32px -12px rgba(var(--al-glow),.8);transition:transform .12s,filter .12s}
.al-paste:active{transform:scale(.975);filter:brightness(.94)}
.al-paste.alt{background:var(--al-s1);color:var(--al-text);box-shadow:none}

/* sheets */
.al-scrim{position:fixed;inset:0;background:rgba(0,0,0,.62);backdrop-filter:blur(3px);opacity:0;pointer-events:none;transition:opacity .2s;z-index:60}
.al-scrim.open{opacity:1;pointer-events:auto}
.al-sheet{position:fixed;left:0;right:0;bottom:0;z-index:61;background:var(--al-sheet);color:var(--al-text);border-radius:26px 26px 0 0;
  padding:8px var(--al-pad) max(20px,env(safe-area-inset-bottom));max-height:86vh;max-height:86dvh;overflow-y:auto;
  transform:translateY(102%);transition:transform .26s cubic-bezier(.32,.72,0,1);max-width:640px;margin:0 auto;box-shadow:0 -20px 60px rgba(0,0,0,.5)}
.al-sheet.open{transform:translateY(0)}
.al-grab{width:38px;height:4px;border-radius:99px;background:var(--al-line);margin:6px auto 14px}
.al-sheet h2{margin:20px 4px 10px;font:750 12px/1.2 var(--al-sans);letter-spacing:.09em;text-transform:uppercase;color:var(--al-dimmer)}
.al-sheet h2:first-of-type{margin-top:4px}
.al-sheethead{position:sticky;top:0;z-index:2;background:var(--al-sheet);display:flex;align-items:center;justify-content:space-between;
  padding:2px 4px 12px;margin-top:-4px;font-size:19px;font-weight:750;letter-spacing:-.02em}
.al-done{padding:9px 20px;border-radius:99px;background:var(--al-acc);color:var(--al-ink);font-size:15px;font-weight:800;transition:transform .12s}
.al-done:active{transform:scale(.94)}
.al-row{display:flex;align-items:center;gap:12px;width:100%;text-align:left;padding:13px 14px;border-radius:15px;background:var(--al-row);margin-bottom:7px;transition:transform .12s,filter .12s;color:var(--al-text)}
.al-row:active{transform:scale(.985);filter:brightness(1.15)}
.al-row .nm{font-weight:650;font-size:15.5px}
.al-row .note{font-size:12.5px;color:var(--al-dim);margin-top:2px;line-height:1.35}
.al-row .body{flex:1;min-width:0}
.al-row .body .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.al-row .tick{color:var(--al-acc);opacity:0;flex:0 0 auto}
.al-row.sel .tick{opacity:1}
.al-row.sel{box-shadow:inset 0 0 0 1.5px rgba(var(--al-glow),.55)}
.al-row.off{opacity:.4}
.al-seg2{display:flex;gap:6px;background:var(--al-row);padding:5px;border-radius:15px;margin-bottom:7px;flex-wrap:wrap}
.al-seg2 button{flex:1 1 auto;padding:10px 6px;border-radius:11px;font-size:13.5px;font-weight:650;color:var(--al-dim);transition:background .12s,color .12s}
.al-seg2 button.sel{background:var(--al-acc);color:var(--al-ink)}
.al-hist .nm{font:500 14.5px/1.45 var(--al-serif);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:normal}
.al-meta{font-size:11.5px;color:var(--al-dimmer);margin-top:4px;font-variant-numeric:tabular-nums}
.al-fine{font-size:12px;color:var(--al-dimmer);line-height:1.5;padding:6px 4px 0}
.al-installbtn{width:100%;padding:15px;border-radius:16px;margin-bottom:4px;background:var(--al-row);color:var(--al-text);font-size:15px;font-weight:700;border:1.5px dashed var(--al-acc)}
.al-getapp{height:auto;padding:12px 16px;margin-top:6px;border:1.5px dashed rgba(var(--al-glow),.5);color:var(--al-acc2)}

/* colors — theme swatches + the custom hue/saturation pad */
.al-gl{font:650 11px/1 var(--al-sans);letter-spacing:.07em;text-transform:uppercase;color:var(--al-dimmer);margin:8px 4px 8px}
.al-gl:first-child{margin-top:0}
.al-themes{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:8px;margin-bottom:6px}
.al-sw{position:relative;height:76px;border-radius:15px;overflow:hidden;text-align:left;display:flex;flex-direction:column;justify-content:flex-end;padding:8px 10px;
  background:var(--sw-fx,none),var(--sw-bg);box-shadow:inset 0 0 0 1px rgba(255,255,255,.07);transition:transform .12s,box-shadow .15s}
.al-sw:active{transform:scale(.95)}
.al-sw::before{content:"";position:absolute;top:9px;right:9px;width:28px;height:28px;border-radius:50%;
  background:radial-gradient(circle at 35% 32%,var(--sw-b),var(--sw-a) 62%,rgba(0,0,0,.25) 100%);box-shadow:0 0 16px 1px var(--sw-a)}
.al-sw .nm{font-size:12.5px;font-weight:700;color:var(--sw-t);text-shadow:0 1px 4px rgba(0,0,0,.35)}
.al-sw.sel{box-shadow:inset 0 0 0 2px var(--al-acc),0 0 0 3px rgba(var(--al-glow),.28)}
.al-pad{position:relative;height:150px;border-radius:15px;overflow:hidden;touch-action:none;cursor:crosshair;margin-bottom:8px;
  background:linear-gradient(to bottom,rgba(128,128,128,0),rgba(128,128,128,1)),linear-gradient(90deg,#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,.08)}
.al-padk{position:absolute;left:0;top:0;width:24px;height:24px;border-radius:50%;border:3px solid #fff;background:var(--al-acc);
  box-shadow:0 0 0 1.5px rgba(0,0,0,.55),0 3px 10px rgba(0,0,0,.5);transform:translate(-50%,-50%);pointer-events:none}
.al-padrow{display:flex;align-items:center;gap:10px;margin-bottom:7px}
.al-padrow .al-seg2{flex:1;margin:0}
.al-hex{font:650 13px/1 var(--al-sans);font-variant-numeric:tabular-nums;letter-spacing:.04em;color:var(--al-dim);padding:0 6px;white-space:nowrap}

/* toast */
.al-toast{position:fixed;left:50%;bottom:calc(100px + var(--al-bottom));transform:translate(-50%,14px);z-index:70;
  background:var(--al-row);color:var(--al-text);border:1px solid var(--al-line);padding:11px 18px;border-radius:14px;
  font-size:13.5px;font-weight:600;max-width:88vw;text-align:center;opacity:0;pointer-events:none;transition:opacity .22s,transform .22s}
.al-toast.show{opacity:1;transform:translate(-50%,0)}
.al-toast.bad{border-color:#5B2320;background:#2A1412;color:#FFB4A8}

/* install screen (/?install=1) — one button, nothing else to find */
.al-install{position:fixed;inset:0;z-index:66;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;
  padding:32px var(--al-pad) calc(28px + var(--al-bottom));text-align:center;background:var(--al-bgfx),var(--al-bg);color:var(--al-text)}
.al-install .ico{width:96px;height:96px;border-radius:26px;display:grid;place-items:center;background:var(--al-s1);margin-bottom:6px;
  box-shadow:0 0 0 1px var(--al-line),0 20px 50px -20px rgba(var(--al-glow),.6)}
.al-install .ico svg{width:52px;height:52px}
.al-install h1{margin:0;font:800 30px/1.1 var(--al-sans);letter-spacing:-.035em}
.al-install p{margin:0;max-width:30ch;color:var(--al-dim);font-size:15px;line-height:1.45}
.al-install .al-paste{max-width:360px;margin-top:10px}
.al-install .al-paste[disabled]{background:var(--al-s2);color:var(--al-dim);box-shadow:none;cursor:default}
.al-install .al-fine{max-width:32ch;padding-top:2px}
.al-install .later{margin-top:6px;padding:10px 16px;color:var(--al-dimmer);font-size:14px;font-weight:600}

/* manual paste box */
.al-manual{position:fixed;inset:0;z-index:65;display:flex;flex-direction:column;background:var(--al-bg)}
.al-manual textarea{flex:1;width:100%;background:transparent;color:var(--al-text);border:0;padding:20px var(--al-pad);
  font:17px/1.6 var(--al-serif);outline:none;resize:none;-webkit-user-select:text;user-select:text}
.al-manual .al-cta{padding-top:8px}

@media (prefers-reduced-motion:reduce){ .aloud *{transition-duration:0s !important} }
@media (min-width:720px){ .al-doc{max-width:560px;margin:0 auto;width:100%} .al-player,.al-cta{max-width:560px;margin:0 auto;width:100%} }
`;

/** Host-side word tokenizer — IDENTICAL to the engine's own, so a host that
    splits a segment's text with this gets spans that map 1:1 onto onWord()
    events (same indices, same char ranges). */
export function planWords(text) { return wordPlan(text); }

/** The CARL-class orb renderer, exported for hosts that draw their own
    (e.g. the Mothership chat's top-of-thread orb). skin: 'ember' | 'ice'. */
export function createAloudAura(canvas, getAnchor, skin) {
  return createAura(canvas, getAnchor, AURA_PALETTES[skin] || AURA_PALETTES.ember);
}

let cssInjected = false;
function injectCss() {
  if (cssInjected || typeof document === 'undefined') return;
  if (document.getElementById('aloud-core-css')) { cssInjected = true; return; }
  const s = document.createElement('style');
  s.id = 'aloud-core-css';
  s.textContent = CSS;
  document.head.appendChild(s);
  cssInjected = true;
}

/* ───────────────────────────────────────────────────────── text → speech-ready */

export function cleanText(raw, codeMode = 'skip') {
  let t = String(raw || '').replace(/\r\n?/g, '\n');

  t = t.replace(/```[\w+#-]*\n?([\s\S]*?)```/g, (_m, code) => {
    if (codeMode === 'read') return '\n' + code + '\n';
    if (codeMode === 'announce') {
      const n = code.trim().split('\n').filter(Boolean).length;
      return `\n. Code block, ${n} line${n === 1 ? '' : 's'}. \n`;
    }
    return '\n';
  });

  t = t.replace(/`([^`\n]+)`/g, '$1');
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  t = t.replace(/<https?:\/\/[^>]+>/gi, ' link ');
  t = t.replace(/\bhttps?:\/\/\S+/gi, ' link ');
  t = t.replace(/\bwww\.[^\s]+/gi, ' link ');

  t = t.replace(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/gm, '$1.');
  t = t.replace(/^\s{0,3}([-*_])[ \t]*(\1[ \t]*){2,}$/gm, '');
  t = t.replace(/^\s{0,3}>[ \t]?/gm, '');
  t = t.replace(/^[ \t]*\[[ xX]\][ \t]*/gm, '');
  t = t.replace(/^[ \t]*[-*+•‣][ \t]+/gm, '');
  t = t.replace(/^[ \t]*\d+[.)][ \t]+/gm, '');

  // tables: drop separator rows, read cells as a clause
  t = t.replace(/^[ \t]*\|?[\s:|-]{6,}\|?[ \t]*$/gm, '');
  t = t.replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_m, row) =>
    row.split('|').map((s) => s.trim()).filter(Boolean).join(', ') + '.');

  t = t.replace(/(\*\*\*|\*\*|\*|___|__|~~)(?=\S)([\s\S]*?\S)\1/g, '$2');
  t = t.replace(/(\w)_(\w)/g, '$1 $2');
  t = t.replace(/[*_~`]/g, '');
  t = t.replace(/(^|\s)#(?=\w)/g, '$1number ');
  t = t.replace(/#/g, '');

  t = t.replace(/[→⇒⟶]/g, ' to ').replace(/[←⟵]/g, ' from ');
  t = t.replace(/[≈~]=?/g, ' about ').replace(/\s>=\s/g, ' at least ').replace(/\s<=\s/g, ' at most ');
  t = t.replace(/[✅✔️✓]/g, ' yes, ').replace(/[❌✗✘]/g, ' no, ');
  t = t.replace(/[ \t]*[·•‣][ \t]*/g, ', ');
  t = t.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{1F1E6}-\u{1F1FF}]/gu, ' ');

  t = t.replace(/[ \t]{2,}/g, ' ');
  t = t.split('\n').map((s) => s.trim()).join('\n');
  t = t.replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

// Split a line into sentences WITHOUT ever losing a character.
//
// This used to collect regex matches in a loop:
//
//   const re = /[^.!?]*[.!?]+(?=\s|$)|[^.!?]+$/g;
//   while ((m = re.exec(line))) out.push(m[0].trim());
//
// A full stop NOT followed by whitespace — a version like "1.9.14", a filename
// like "app.js", a domain like "lennymadethat.com", a decimal like "0.5" —
// makes that pattern fail where it stands. `exec` then scans FORWARD to the
// next place it CAN match, and everything it scanned past was never collected.
// It was deleted mid-sentence, with no error, and no gap in the karaoke to show
// it had happened — the read simply jumped to the digits after the decimal.
//
// Measured 2026-08-24. All four were spoken exactly as shown on the right:
//   "Update to version 1.9.14, then wait"  ->  "14, then wait"
//   "The bug is in app.js and it broke"    ->  "js and it broke"
//   "Go to lennymadethat.com and sign in"  ->  "com and sign in"
//   "It costs 0.5 cents per run"           ->  "5 cents per run"
//
// A matcher that is allowed to skip is a deleter. This walks the line and cuts
// at boundaries instead, so the pieces always join back to the input — which
// the tests assert as an invariant rather than sampling for.
function sentences(text) {
  const out = [];
  for (const block of text.split(/\n+/)) {
    const line = block.trim();
    if (!line) continue;
    let start = 0;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c !== '.' && c !== '!' && c !== '?') continue;
      let end = i;
      // Swallow a run of terminators so "?!" and "..." stay together.
      while (end + 1 < line.length
        && (line[end + 1] === '.' || line[end + 1] === '!' || line[end + 1] === '?')) end++;
      const after = line[end + 1];
      // A boundary only counts where the terminator ENDS a word. Inside
      // "1.9.14" or "app.js" the sentence simply carries on.
      if (after === undefined || /\s/.test(after)) {
        const s = line.slice(start, end + 1).trim();
        if (s) out.push(s);
        start = end + 1;
      }
      i = end;
    }
    const tail = line.slice(start).trim();
    if (tail) out.push(tail);
  }
  return out;
}

export function chunkText(text) {
  const sents = sentences(text);
  const out = [];
  let buf = '';
  const target = () => TARGETS[Math.min(out.length, TARGETS.length - 1)];

  const flushLong = () => {
    // Head: cut a long first sentence at its last clause mark (, ; : —) before
    // ~100 chars, else at a space before 90. Only slices, so no word is lost.
    while (!out.length && buf.length > HEAD_MAX) {
      const win = buf.slice(0, 101);
      let cut = -1;
      for (const m of win.matchAll(/[,;:—–)](?=\s)/g)) if (m.index >= 25) cut = m.index + 1;
      if (cut < 0) { cut = buf.lastIndexOf(' ', TARGETS[0]); if (cut < 25) cut = buf.indexOf(' ', TARGETS[0]); }
      if (cut <= 0) break;
      out.push(buf.slice(0, cut).trim());
      buf = buf.slice(cut).trim();
    }
    while (buf.length > target() * 1.7) {
      let cut = buf.lastIndexOf(' ', target());
      if (cut < 60) cut = Math.min(target(), buf.length);
      out.push(buf.slice(0, cut).trim());
      buf = buf.slice(cut).trim();
    }
  };

  for (const s of sents) {
    if (buf && buf.length + 1 + s.length > target()) { out.push(buf); buf = s; }
    else buf = buf ? buf + ' ' + s : s;
    flushLong();
  }
  if (buf.trim()) out.push(buf.trim());
  return out.filter((s) => /[a-z0-9]/i.test(s));
}

/* ───────────────────────────────────────────────────────── word timeline (karaoke) */

// Split a chunk into words with a relative weight: letters carry time, and a
// pause after punctuation carries more. Times are fractions of the chunk.
function wordPlan(text) {
  const words = [];
  let total = 0;
  const re = /\S+/g;
  let m;
  while ((m = re.exec(text))) {
    const w = m[0];
    let wt = w.replace(/[^\p{L}\p{N}]/gu, '').length + 0.6;
    if (/[.!?]["')\]]*$/.test(w)) wt += 5;
    else if (/[,;:—–]["')\]]*$/.test(w)) wt += 2.2;
    words.push({ s: m.index, e: m.index + w.length, wt, pause: /[.!?,;:—–]["')\]]*$/.test(w) });
    total += wt;
  }
  let acc = 0;
  for (const w of words) { w.t0 = acc / total; acc += w.wt; w.t1 = acc / total; }
  return words;
}

// Anchor the proportional plan to real silences in the envelope. Every word
// that ends with pause punctuation is expected to be followed by a dip; when a
// gap sits within ±0.6s of where the plan put it, the following word starts
// where the gap ends, and the words in between re-interpolate linearly.
function anchorWords(words, env, dur) {
  if (!env || !dur || words.length < 4) {
    for (const w of words) { w.a0 = w.t0 * dur; w.a1 = w.t1 * dur; }
    return;
  }
  // find gaps: runs of low energy >= 110ms
  const gaps = [];
  const thr = 0.08;
  let start = -1;
  for (let i = 0; i < env.length; i++) {
    const low = env[i] < thr;
    if (low && start < 0) start = i;
    if (!low && start >= 0) {
      if (i - start >= ENV_HZ * 0.11) gaps.push({ s: start / ENV_HZ, e: i / ENV_HZ });
      start = -1;
    }
  }
  const anchors = [{ i: 0, t: 0 }];
  let gi = 0;
  for (let k = 0; k < words.length - 1; k++) {
    if (!words[k].pause) continue;
    const want = words[k + 1].t0 * dur;
    while (gi < gaps.length && gaps[gi].e < want - 0.6) gi++;
    let best = null, bd = 0.6;
    for (let g = gi; g < gaps.length && gaps[g].s <= want + 0.6; g++) {
      const d = Math.abs(gaps[g].e - want);
      if (d < bd) { bd = d; best = gaps[g]; }
    }
    if (best && best.e > anchors[anchors.length - 1].t + 0.15) anchors.push({ i: k + 1, t: best.e });
  }
  anchors.push({ i: words.length, t: dur });
  for (let a = 0; a < anchors.length - 1; a++) {
    const A = anchors[a], B = anchors[a + 1];
    const f0 = words[A.i].t0, f1 = B.i < words.length ? words[B.i].t0 : 1;
    const span = Math.max(1e-6, f1 - f0);
    for (let k = A.i; k < B.i; k++) {
      words[k].a0 = A.t + ((words[k].t0 - f0) / span) * (B.t - A.t);
      words[k].a1 = A.t + ((words[k].t1 - f0) / span) * (B.t - A.t);
    }
  }
}

/* ───────────────────────────────────────────────────────── envelope */

let offCtx = null;
async function decodeEnvelope(blob) {
  // OfflineAudioContext decodes without a user gesture and never suspends.
  const ab = await blob.arrayBuffer();
  if (!offCtx) offCtx = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 24000, 24000);
  const buf = await new Promise((res, rej) => {
    const p = offCtx.decodeAudioData(ab.slice(0), res, rej);
    if (p && p.then) p.then(res, rej);
  });
  const ch = buf.getChannelData(0);
  const sr = buf.sampleRate, dur = buf.duration;
  const n = Math.ceil(dur * ENV_HZ);
  const env = new Float32Array(n);
  const win = Math.floor(sr / ENV_HZ);
  for (let i = 0; i < n; i++) {
    const a = i * win, b = Math.min(ch.length, a + win);
    let s = 0;
    for (let k = a; k < b; k += 2) s += ch[k] * ch[k];   // every other sample is plenty
    env[i] = Math.sqrt(s / Math.max(1, (b - a) / 2));
  }
  // normalise against a high percentile so one shout does not flatten the rest
  const sorted = Array.from(env).sort((x, y) => x - y);
  const p95 = sorted[Math.floor(sorted.length * 0.95)] || 1;
  for (let i = 0; i < n; i++) env[i] = Math.min(1, env[i] / (p95 || 1));
  return { env, dur };
}

/* ───────────────────────────────────────────────────────── aura (the orb) */

// Draw palettes. EMBER is Aloud's own; ICE is the CARL orb's cyan, verbatim
// from carl-orb.js (halo/rim 138,199,222 · core 228,244,255→46,84,110 ·
// membrane #0B0E14) — used when a host mounts the player as a blue dock.
const AURA_PALETTES = {
  ember: { glow: '255,166,78', rim: '255,184,92', core0: '255,241,220', core1: '255,184,92', core2: '120,60,18', hot: '#FFF1DC', cool: '#FFB85C', membrane: '#120C07' },
  ice:   { glow: '138,199,222', rim: '138,199,222', core0: '228,244,255', core1: '138,199,222', core2: '46,84,110', hot: '#E4F4FF', cool: '#8AC7DE', membrane: '#0B0E14' }
};
const SKIN_VARS = {
  ice: { '--al-acc': '#8AC7DE', '--al-acc2': '#E4F4FF', '--al-glow': '138,199,222', '--al-s1': 'rgba(180,220,255,.05)', '--al-s2': 'rgba(180,220,255,.09)', '--al-line': 'rgba(180,220,255,.14)' }
};

/* ───────────────────────────────────────────────────────── themes (Settings → Colors)
   A theme is paint only: the CSS custom properties on .aloud plus the orb's
   draw palette. Nothing about layout, audio, text or controls reads a theme.
   A host that passes opts.skin (the Mothership dock, agent-platform) keeps
   its skin — the Colors menu only exists when the app owns its own look. */
const hex2rgb = (h) => { h = h.replace('#', ''); if (h.length === 3) h = h.split('').map((c) => c + c).join(''); const n = parseInt(h, 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
const rgb2hex = (r, g, b) => '#' + [r, g, b].map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('').toUpperCase();
const trip = (h) => hex2rgb(h).join(',');
const mix = (a, b, t) => { const A = hex2rgb(a), B = hex2rgb(b); return rgb2hex(A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, A[2] + (B[2] - A[2]) * t); };
function hsl2hex(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return rgb2hex(f(0) * 255, f(8) * 255, f(4) * 255);
}
// The orb's palette from a theme's two accents — unless the theme brings its own.
function auraFrom(v, light) {
  const hot = mix(v.acc2, '#FFFFFF', light ? 0.2 : 0.7);
  return {
    glow: trip(v.acc), rim: trip(mix(v.acc, v.acc2, .4)),
    core0: trip(hot), core1: trip(v.acc2), core2: trip(mix(v.acc, light ? '#FFFFFF' : '#000000', .55)),
    hot, cool: v.acc2, membrane: mix(v.bg, '#000000', light ? .05 : .3)
  };
}
// A dark theme built from one hue. s = how saturated the accent is (0 = grey).
function tone(id, name, h, s, o = {}) {
  const l = o.l == null ? 62 : o.l;
  const sc = (f, cap) => Math.min(cap, s * f);
  return { id, name, group: o.group || 'colors', vars: {
    bg: hsl2hex(h, sc(.4, 40), 4), s1: hsl2hex(h, sc(.3, 30), 8), s2: hsl2hex(h, sc(.28, 28), 12), line: hsl2hex(h, sc(.24, 24), 17),
    text: hsl2hex(h, 20, 95), dim: hsl2hex(h, 10, 62), dimmer: hsl2hex(h, 8, 40),
    acc: hsl2hex(h, s, l), acc2: hsl2hex(h, s, Math.min(92, l + 18)), ink: hsl2hex(h, Math.min(60, s), 6),
    sheet: hsl2hex(h, sc(.3, 30), 8), row: hsl2hex(h, sc(.28, 28), 12), tint: trip(hsl2hex(h, s, 85)), bgfx: 'none'
  } };
}
// A light theme from one hue: the accent is the deeper stop, the highlight deeper still (it must read on paper).
function toneLight(id, name, h, s, o = {}) {
  return { id, name, group: o.group || 'colors', light: true, vars: {
    bg: hsl2hex(h, 30, 97), s1: hsl2hex(h, 25, 92), s2: hsl2hex(h, 22, 88), line: hsl2hex(h, 18, 82),
    text: hsl2hex(h, 30, 10), dim: hsl2hex(h, 10, 38), dimmer: hsl2hex(h, 8, 58),
    acc: hsl2hex(h, s, 42), acc2: hsl2hex(h, s, 30), ink: '#FFFFFF',
    sheet: hsl2hex(h, 25, 95), row: hsl2hex(h, 22, 90), tint: trip(hsl2hex(h, s, 30)), bgfx: 'none'
  } };
}
const THEMES = [
  // ── Aloud + the family ──
  { id: 'ember', name: 'Ember', group: 'aloud', vars: {
      bg: '#0A0806', s1: '#16110C', s2: '#211A12', line: '#2E2519', text: '#F6EFE4', dim: '#9C9184', dimmer: '#665C50',
      acc: '#FF8A3D', acc2: '#FFC35E', glow: '255,166,78', ink: '#1A0B04', sheet: '#16110C', row: '#211A12', tint: '255,220,180', bgfx: 'none' },
    aura: AURA_PALETTES.ember },
  // Ops: the platform's own tokens — --teal #8AC7DE is the cyan, verbatim, on the #0D1117 / #161B22 / #1E293B stack.
  { id: 'rir', name: 'Ops', group: 'aloud', vars: {
      bg: '#0D1117', s1: '#161B22', s2: '#1E293B', line: '#30363D', text: '#FFFFFF', dim: '#C9D1D9', dimmer: '#8B949E',
      acc: '#8AC7DE', acc2: '#E4F4FF', ink: '#0D1117', sheet: '#161B22', row: '#1E293B', tint: '138,199,222', bgfx: 'none' },
    aura: AURA_PALETTES.ice },
  // agents: mint primary, mint-soft highlight, gold in the orb's hot particles, mintInk on fills — DESIGN-TOKENS.md verbatim.
  { id: 'agenthub', name: 'AgentHub', group: 'aloud', vars: {
      bg: '#0D1117', s1: '#161B22', s2: '#1B2330', line: '#2A323D', text: '#FFFFFF', dim: '#C2CBD6', dimmer: '#8B97A6',
      acc: '#5FB089', acc2: '#7BC9A3', ink: '#06231B', sheet: '#161B22', row: '#1B2330', tint: '123,201,163', bgfx: 'none' },
    aura: { glow: '95,176,137', rim: '123,201,163', core0: '225,245,235', core1: '123,201,163', core2: '26,46,38', hot: '#F5B842', cool: '#7BC9A3', membrane: '#06231B' } },
  // ── plain colours ──
  tone('sapphire', 'Sapphire', 215, 90),
  tone('ocean', 'Ocean', 188, 70),
  tone('emerald', 'Emerald', 150, 60),
  tone('honey', 'Honey', 46, 92),
  tone('coral', 'Coral', 8, 88),
  tone('crimson', 'Crimson', 352, 82),
  tone('rose', 'Rose', 330, 70),
  tone('violet', 'Violet', 265, 82),
  tone('graphite', 'Graphite', 220, 6, { l: 70 }),
  toneLight('paper', 'Paper', 35, 80),
  toneLight('snow', 'Snow', 212, 75),
  // ── specials: layered light, two-hue accents ──
  { id: 'aurora', name: 'Aurora', group: 'special', vars: {
      bg: '#050B14', s1: 'rgba(120,255,230,.06)', s2: 'rgba(120,255,230,.10)', line: 'rgba(120,255,230,.15)', text: '#E8FFFB', dim: '#9FB8B3', dimmer: '#5C716D',
      acc: '#5EEAD4', acc2: '#C084FC', ink: '#061410', sheet: '#0A1420', row: '#101C2B', tint: '150,240,230',
      bgfx: 'radial-gradient(60% 45% at 18% 8%,rgba(94,234,212,.22),transparent 62%),radial-gradient(50% 40% at 86% 22%,rgba(192,132,252,.24),transparent 62%),radial-gradient(75% 50% at 50% 104%,rgba(59,130,246,.22),transparent 62%)' },
    aura: { glow: '110,240,220', rim: '180,150,255', core0: '236,255,250', core1: '192,132,252', core2: '30,90,110', hot: '#ECFFFA', cool: '#C084FC', membrane: '#040910' } },
  { id: 'vapor', name: 'Vapor', group: 'special', vars: {
      bg: '#12071F', s1: 'rgba(255,180,240,.06)', s2: 'rgba(255,180,240,.11)', line: 'rgba(255,180,240,.16)', text: '#FDF2FF', dim: '#C2A6CC', dimmer: '#7A5F86',
      acc: '#FF71CE', acc2: '#01CDFE', ink: '#1A0524', sheet: '#180A28', row: '#221238', tint: '255,180,240',
      bgfx: 'linear-gradient(180deg,rgba(1,205,254,.12),transparent 42%),radial-gradient(55% 40% at 82% 92%,rgba(255,113,206,.30),transparent 62%),radial-gradient(45% 35% at 12% 68%,rgba(185,103,255,.26),transparent 62%)' },
    aura: { glow: '255,113,206', rim: '1,205,254', core0: '255,240,252', core1: '1,205,254', core2: '110,20,90', hot: '#FFF0FC', cool: '#01CDFE', membrane: '#10051C' } },
  { id: 'magma', name: 'Magma', group: 'special', vars: {
      bg: '#0A0303', s1: 'rgba(255,150,90,.06)', s2: 'rgba(255,150,90,.11)', line: 'rgba(255,150,90,.16)', text: '#FFF1E8', dim: '#B39A8E', dimmer: '#6E5449',
      acc: '#FF3D1F', acc2: '#FFC21A', ink: '#1A0500', sheet: '#170807', row: '#22100D', tint: '255,150,90',
      bgfx: 'radial-gradient(70% 55% at 50% 112%,rgba(255,60,20,.38),transparent 64%),radial-gradient(40% 30% at 18% 28%,rgba(255,160,0,.16),transparent 62%),radial-gradient(38% 30% at 86% 12%,rgba(150,0,40,.40),transparent 62%)' },
    aura: { glow: '255,90,30', rim: '255,194,26', core0: '255,245,210', core1: '255,194,26', core2: '120,20,5', hot: '#FFF5D2', cool: '#FF3D1F', membrane: '#0A0202' } },
  { id: 'slick', name: 'Oil Slick', group: 'special', vars: {
      bg: '#07070C', s1: 'rgba(220,200,255,.06)', s2: 'rgba(220,200,255,.10)', line: 'rgba(220,200,255,.15)', text: '#F3F1FF', dim: '#ABA6BF', dimmer: '#66617A',
      acc: '#E2B04A', acc2: '#7EE8FA', ink: '#120B02', sheet: '#0E0E16', row: '#16162A', tint: '220,200,255',
      bgfx: 'conic-gradient(from 200deg at 72% 18%,rgba(126,232,250,.18),rgba(226,176,74,.16),rgba(232,121,249,.18),rgba(52,211,153,.14),rgba(126,232,250,.18)),radial-gradient(60% 45% at 15% 95%,rgba(232,121,249,.22),transparent 62%)' },
    aura: { glow: '226,176,74', rim: '126,232,250', core0: '255,250,235', core1: '232,121,249', core2: '40,60,90', hot: '#FFFAEB', cool: '#7EE8FA', membrane: '#06060A' } }
];
const THEME_GROUPS = [['aloud', 'Aloud & family'], ['colors', 'Plain colors'], ['special', 'Specials'], ['custom', 'Yours']];
function customTheme(c) {
  c = c || {};
  const h = Math.max(0, Math.min(359, +c.h || 0)), s = Math.max(0, Math.min(100, c.s == null ? 90 : +c.s));
  return c.light ? toneLight('custom', 'Custom', h, s, { group: 'custom' }) : tone('custom', 'Custom', h, s, { group: 'custom' });
}
function themeById(id, custom) {
  if (id === 'custom') return customTheme(custom);
  return THEMES.find((t) => t.id === id) || THEMES[0];
}

// CARL's orb — core, membrane, convection, limb, corona, breath, figure-eight
// levitation — in Aloud's ember palette, with the speech envelope driving the
// corona, the halo and a ring emitted on each onset.
function createAura(canvas, getAnchor, pal) {
  pal = Object.assign({}, pal || AURA_PALETTES.ember);
  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const rand = (a, b) => a + Math.random() * (b - a);
  const REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const DPR = Math.min(1.5, window.devicePixelRatio || 1);
  const ctx = canvas.getContext('2d', { alpha: true });
  let W = 0, H = 0, R0 = 0, AX = 0, AY = 0;
  const inner = [];
  const rings = [];
  let level = 0, levelT = 0, breathT = 0, lastOnset = 0, vis = 0, visT = 0;

  function resize() {
    const r = canvas.getBoundingClientRect();
    W = Math.max(1, r.width); H = Math.max(1, r.height);
    canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
    const a = getAnchor ? getAnchor(W, H) : null;
    AX = a ? a.cx : W / 2;
    AY = a ? a.cy : H * 0.42;
    R0 = a ? a.r : Math.min(W, H) * 0.20;
    const n = REDUCED ? 0 : Math.round(clamp(R0 * 0.32, 14, 40));
    inner.length = 0;
    for (let i = 0; i < n; i++) inner.push({
      a: rand(.3, .92), b: rand(.3, .92), f1: rand(.10, .34), f2: rand(.10, .34),
      p1: rand(0, TAU), p2: rand(0, TAU), r: rand(1.2, 2.7) * (R0 / 54), hot: Math.random() < .3, al: rand(.18, .42)
    });
  }

  function draw(t, dt) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (vis <= 0.01) return;
    const breath = 0.5 - 0.5 * Math.cos(TAU * breathT);
    const lv = level;
    const k = R0 / 54;
    let dxx = 0, dy = 0;
    if (!REDUCED) {
      const th = TAU * t / 23;
      dxx = (3 * k) * Math.sin(TAU * t / 14.6 + 1.3) + (7 * k) * 0.5 * Math.sin(th);
      dy = (6 * k) * Math.sin(TAU * t / 9) + (5 * k) * 0.5 * Math.sin(2 * th);
    }
    const R = (R0 * (1 + lv * 0.10)) * DPR;
    const cx = (AX + dxx) * DPR, cy = (AY + dy) * DPR;
    ctx.globalAlpha = vis;

    /* rings emitted on onsets */
    for (let i = rings.length - 1; i >= 0; i--) {
      const g = rings[i];
      g.age += dt;
      if (g.age > 1.4) { rings.splice(i, 1); continue; }
      const f = g.age / 1.4;
      ctx.beginPath(); ctx.arc(cx, cy, R * (1.05 + f * 1.6), 0, TAU);
      ctx.strokeStyle = `rgba(${pal.rim},${((1 - f) * 0.35 * g.str).toFixed(3)})`;
      ctx.lineWidth = Math.max(1, (2.2 - f * 1.6) * DPR); ctx.stroke();
    }

    /* outer halo — swells with the voice */
    const hR = R * (1.9 + lv * 0.9);
    const hg = ctx.createRadialGradient(cx, cy, R * 0.8, cx, cy, hR);
    hg.addColorStop(0, `rgba(${pal.glow},${(0.09 + breath * 0.04 + lv * 0.22).toFixed(3)})`);
    hg.addColorStop(1, `rgba(${pal.glow},0)`);
    ctx.fillStyle = hg; ctx.beginPath(); ctx.arc(cx, cy, hR, 0, TAU); ctx.fill();

    /* membrane — near-black glass disc */
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU);
    ctx.fillStyle = pal.membrane; ctx.fill();

    /* core */
    const coreB = 0.66 + breath * 0.14 + lv * 0.45;
    const cg = ctx.createRadialGradient(cx, cy - R * 0.06, 0, cx, cy - R * 0.06, R * 0.96);
    cg.addColorStop(0, `rgba(${pal.core0},${clamp(coreB, 0, 1).toFixed(3)})`);
    cg.addColorStop(0.24, `rgba(${pal.core1},${clamp(coreB * 0.8, 0, 1).toFixed(3)})`);
    cg.addColorStop(0.58, `rgba(${pal.core2},${(0.34 + lv * 0.12).toFixed(3)})`);
    cg.addColorStop(1, `rgba(${pal.core2},0)`);
    ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.clip();
    ctx.fillStyle = cg; ctx.fillRect(cx - R, cy - R, R * 2, R * 2);

    /* interior convection — faster while speaking */
    if (inner.length) {
      ctx.globalCompositeOperation = 'lighter';
      const speed = 1 + lv * 1.6;
      for (const p of inner) {
        const lt = t * speed;
        const px = p.a * Math.sin(p.f1 * TAU * lt + p.p1);
        const py = p.b * Math.sin(p.f2 * TAU * lt + p.p2);
        ctx.globalAlpha = vis * p.al * (0.8 + breath * 0.3 + lv * 0.8);
        ctx.fillStyle = p.hot ? pal.hot : pal.cool;
        ctx.beginPath(); ctx.arc(cx + px * R * 0.72, cy + py * R * 0.72, Math.max(0.6, p.r * DPR), 0, TAU); ctx.fill();
      }
      ctx.globalAlpha = vis; ctx.globalCompositeOperation = 'source-over';
    }
    ctx.restore();

    /* specular arc at 10 o'clock */
    ctx.beginPath(); ctx.arc(cx, cy, R * 0.86, -2.62, -1.98);
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = Math.max(1, R * 0.055); ctx.lineCap = 'round'; ctx.stroke();

    /* limb + corona — luminance escalates with the voice, never hue */
    const rimA = clamp(0.28 + breath * 0.30 + lv * 0.55, 0.06, 1);
    ctx.save();
    ctx.shadowColor = `rgba(${pal.rim},${(rimA * 0.9).toFixed(3)})`;
    ctx.shadowBlur = (14 + breath * 10 + lv * 26) * DPR * k;
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU);
    ctx.strokeStyle = `rgba(${pal.rim},${rimA.toFixed(3)})`;
    ctx.lineWidth = Math.max(1, 2 * DPR * (R0 / 80)); ctx.stroke();
    ctx.restore();
    ctx.globalAlpha = 1;
  }

  let tLast = 0;
  return {
    resize,
    // swap the draw colours in place (a theme change) — same orb, new light
    setPalette(p) { Object.assign(pal, p || AURA_PALETTES.ember); },
    // level: 0..1 from the envelope; visible: fade target
    frame(ms, lv, visible) {
      const t = ms / 1000;
      const dt = clamp(t - tLast, 0, 0.05); tLast = t;
      levelT = clamp(lv, 0, 1);
      // fast attack, slow release — reads as speech, not a VU meter
      level = levelT > level ? lerp(level, levelT, Math.min(1, dt * 22)) : lerp(level, levelT, Math.min(1, dt * 6));
      if (levelT - level > 0.18 && t - lastOnset > 0.22 && !REDUCED) { rings.push({ age: 0, str: clamp(levelT, 0.3, 1) }); lastOnset = t; }
      visT = visible ? 1 : 0;
      vis = lerp(vis, visT, Math.min(1, dt * (visible ? 4 : 2.2)));
      const period = 4.2 - level * 1.4;
      breathT += dt / period;
      draw(t, dt);
      return vis > 0.01 || visT > 0;   // whether another frame is wanted
    },
    get reduced() { return REDUCED; }
  };
}

/* ───────────────────────────────────────────────────────── IndexedDB */

let dbP;
function db() {
  return (dbP ||= new Promise((res, rej) => {
    const r = indexedDB.open('aloud', 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('audio')) d.createObjectStore('audio');
      if (!d.objectStoreNames.contains('hist')) d.createObjectStore('hist', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
}
async function idb(store, mode, fn) {
  try {
    const d = await db();
    return await new Promise((res, rej) => {
      const tx = d.transaction(store, mode);
      const rq = fn(tx.objectStore(store));
      tx.oncomplete = () => res(rq && rq.result);
      tx.onerror = () => rej(tx.error);
    });
  } catch { return null; }
}
const cacheGet = (k) => idb('audio', 'readonly', (s) => s.get(k));
const cachePut = (k, v) => idb('audio', 'readwrite', (s) => s.put(v, k));
async function trimCache() {
  const d = await db().catch(() => null);
  if (!d) return;
  try {
    const tx = d.transaction('audio', 'readwrite');
    const st = tx.objectStore('audio');
    st.count().onsuccess = function () {
      const over = this.result - 600;
      if (over <= 0) return;
      let n = 0;
      st.openKeyCursor().onsuccess = function () {
        const c = this.result;
        if (c && n++ < over) { st.delete(c.key); c.continue(); }
      };
    };
  } catch { /* ignore */ }
}
async function sha256(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ───────────────────────────────────────────────────────── silence for unlock */

let SILENCE = null;
function silenceUrl() {
  if (SILENCE) return SILENCE;
  const n = 800, b = new Uint8Array(44 + n), dv = new DataView(b.buffer);
  const put = (o, s) => { for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i); };
  put(0, 'RIFF'); dv.setUint32(4, 36 + n, true); put(8, 'WAVE');
  put(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, 8000, true); dv.setUint32(28, 8000, true);
  dv.setUint16(32, 1, true); dv.setUint16(34, 8, true);
  put(36, 'data'); dv.setUint32(40, n, true); b.fill(0x80, 44);
  return (SILENCE = URL.createObjectURL(new Blob([b], { type: 'audio/wav' })));
}

const mmss = (s) => {
  s = Math.max(0, Math.round(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`
           : `${m}:${String(x).padStart(2, '0')}`;
};
const ago = (ts) => {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  return Math.floor(s / 86400) + 'd ago';
};

const ICONS = {
  brand: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="2" y="9" width="3" height="6" rx="1.5" style="fill:var(--al-acc2)"/><rect x="7" y="5" width="3" height="14" rx="1.5" style="fill:var(--al-acc)" opacity=".85"/><rect x="12" y="2" width="3" height="20" rx="1.5" style="fill:var(--al-acc)"/><rect x="17" y="7" width="3" height="10" rx="1.5" style="fill:var(--al-acc)" opacity=".6"/></svg>`,
  hist: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>`,
  gear: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 8.9 19.3a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.54 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.7 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.54h.08A1.7 1.7 0 0 0 10.1 3V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.08a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z"/></svg>`,
  aura: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>`,
  kara: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h10M4 12h16M4 17h7"/></svg>`,
  back: `<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 4.5 7 8l4.5 3.5"/><path d="M7 8h6.2A6.8 6.8 0 1 1 6.4 14.8"/></svg><span>15</span>`,
  fwd: `<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.5 4.5 17 8l-4.5 3.5"/><path d="M17 8h-6.2A6.8 6.8 0 1 0 17.6 14.8"/></svg><span>15</span>`,
  play: `<svg class="al-ico-play" width="34" height="34" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.2c0-.9 1-1.5 1.8-1l9 6.8c.7.5.7 1.5 0 2l-9 6.8c-.8.5-1.8-.1-1.8-1z"/></svg>
    <svg class="al-ico-pause hide" width="32" height="32" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4.5" width="4.4" height="15" rx="1.7"/><rect x="13.6" y="4.5" width="4.4" height="15" rx="1.7"/></svg>
    <svg class="al-ico-wait hide" width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 3a9 9 0 0 1 9 9" opacity=".9"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur=".8s" repeatCount="indefinite"/></path><circle cx="12" cy="12" r="9" opacity=".18"/></svg>`,
  paste: `<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="3" width="8" height="4" rx="1.4"/><path d="M16 5h1.8A2.2 2.2 0 0 1 20 7.2v12.6A2.2 2.2 0 0 1 17.8 22H6.2A2.2 2.2 0 0 1 4 19.8V7.2A2.2 2.2 0 0 1 6.2 5H8"/></svg>`,
  sync: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v9.5"/><path d="m7.6 9.6 4.4 4.4 4.4-4.4"/><path d="M5 19.5h14"/></svg>`,
  tick: `<svg class="tick" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m4 12.5 5.2 5.2L20 7"/></svg>`
};

const TEMPLATE = (embedded) => `
  <div class="al-head">
    <div class="al-brand">${ICONS.brand}<span>Aloud</span></div>
    <button class="al-tog" data-al="fx" aria-pressed="false" title="Speaking aura">${ICONS.aura}<span>Aura</span></button>
    <button class="al-tog" data-al="kara" aria-pressed="false" title="Word-by-word highlight">${ICONS.kara}<span>Karaoke</span></button>
    <button class="al-ib" data-al="hist" aria-label="Recent">${ICONS.hist}</button>
    <button class="al-ib" data-al="set" aria-label="Settings">${ICONS.gear}</button>
  </div>
  <div class="al-stage">
    <canvas class="al-fx" data-al="fxc" aria-hidden="true"></canvas>
    <div class="al-orbzone" data-al="orbzone" aria-hidden="true"></div>
    <div class="al-main" data-al="main">
      <div class="al-empty" data-al="empty">
        <h1>Tap. Listen.</h1>
        <p>Copy anything, then hit the button. It starts reading in well under a second.</p>
        <p class="kbd">${embedded ? 'Your own GPU voice, right here in the Mothership.' : 'Or share text straight into Aloud from any app.'}</p>
        ${embedded ? `<button class="al-tog al-getapp" data-al="getapp">${ICONS.brand}<span>Get the Aloud app on this phone</span></button>` : ''}
      </div>
      <div class="al-doc hide" data-al="doc"></div>
    </div>
    <button class="al-sync" type="button" data-al="sync" aria-label="Jump to the word being read">${ICONS.sync}<span>Jump to now</span></button>
  </div>
  <div class="al-player hide" data-al="player">
    <div class="al-scrub" data-al="scrub">
      <div class="al-track"><div class="al-buf" data-al="buf"></div><div class="al-fill" data-al="fill"></div></div>
      <div class="al-knob" data-al="knob"></div>
    </div>
    <div class="al-times"><span data-al="tCur">0:00</span><span data-al="tRem">–0:00</span></div>
    <div class="al-transport">
      <button class="al-skip" data-al="back" aria-label="Back 15 seconds">${ICONS.back}</button>
      <button class="al-play" data-al="play" aria-label="Play">${ICONS.play}</button>
      <button class="al-skip" data-al="fwd" aria-label="Forward 15 seconds">${ICONS.fwd}</button>
    </div>
    <div class="al-chips">
      <button class="al-chip" data-al="chipRate"><b data-al="rateTxt">1.25×</b></button>
      <button class="al-chip" data-al="chipVoice"><b data-al="voiceTxt">Marcus</b></button>
      <button class="al-chip" data-al="chipStat" hidden></button>
    </div>
  </div>
  <div class="al-cta"><button class="al-paste" data-al="paste">${ICONS.paste}<span data-al="pasteTxt">Paste &amp; Play</span></button></div>

  <div class="al-scrim" data-al="scrim"></div>
  <div class="al-sheet" data-sheet="set">
    <div class="al-grab"></div>
    <div class="al-sheethead"><span>Settings</span><button class="al-done" data-al="doneSet">Done</button></div>
    <div data-al="installRow" class="hide"><button class="al-installbtn" data-al="install">Add Aloud to your home screen</button><p class="al-fine" data-al="installHint"></p></div>
    <h2>Voice</h2>
    <div data-al="voiceList"></div>
    <h2>Default speed</h2>
    <div class="al-seg2" data-al="rateList"></div>
    <h2>While it speaks</h2>
    <div class="al-seg2" data-al="fxList">
      <button data-v="1">Aura on</button><button data-v="0">Aura off</button>
    </div>
    <div class="al-seg2" data-al="karaList">
      <button data-v="1">Karaoke on</button><button data-v="0">Karaoke off</button>
    </div>
    <p class="al-fine">Both are pure paint — they never touch the audio. Turn them off on a tired phone and the text still follows along by paragraph.</p>
    <div data-al="colorSec">
      <h2>Colors</h2>
      <div data-al="themeList"></div>
      <h2>Custom color</h2>
      <div class="al-pad" data-al="pad"><div class="al-padk" data-al="padk"></div></div>
      <div class="al-padrow">
        <div class="al-seg2" data-al="padBase"><button data-v="0">Dark</button><button data-v="1">Light</button></div>
        <span class="al-hex" data-al="padHex"></span>
      </div>
      <p class="al-fine">Drag on the pad — left to right is the hue, top to bottom fades it toward grey. Every color here is paint only; the voice, the text and the controls stay exactly where they are.</p>
    </div>
    <h2>Code blocks</h2>
    <div class="al-seg2" data-al="codeList">
      <button data-v="skip">Skip</button><button data-v="announce">Announce</button><button data-v="read">Read out</button>
    </div>
    ${embedded ? '' : `<h2>On open</h2>
    <div class="al-seg2" data-al="autoList">
      <button data-v="1">Auto-play clipboard</button><button data-v="0">Wait for tap</button>
    </div>`}
    <h2>Copy anywhere</h2>
    <div class="al-seg2" data-al="watchList">
      <button data-v="1">Watch the clipboard</button><button data-v="0">Off</button>
    </div>
    <p class="al-fine" data-al="watchFine"></p>
    <p class="al-fine" data-al="fine">Runs only on your own Workstation GPU — free, no cloud voices, no API. If Workstation is asleep, Aloud says so instead of spending money. Audio is cached on this device, so replays start instantly.</p>
  </div>
  <div class="al-sheet" data-sheet="hist">
    <div class="al-grab"></div>
    <div class="al-sheethead"><span>Recent</span><button class="al-done" data-al="doneHist">Done</button></div>
    <div data-al="histList"></div>
  </div>
  <div class="al-toast" data-al="toast"></div>
`;

/* ───────────────────────────────────────────────────────── the instance */

export function createAloud(opts = {}) {
  const API = (opts.api || '').replace(/\/$/, '');
  const embedded = !!opts.embedded;
  const storageKey = opts.storageKey || 'aloud';

  const cfg = Object.assign({}, DEF, safeJson(localStorage.getItem(storageKey)));
  // A minimal (dock) instance shares the stored prefs for rate/voice but the
  // orb and karaoke ARE the feature — always on, and nothing it does persists.
  if (opts.minimal) { cfg.fx = 1; cfg.karaoke = 1; }
  const save = () => { if (opts.minimal) return; try { localStorage.setItem(storageKey, JSON.stringify(cfg)); } catch { /* quota */ } };
  function safeJson(s) { try { return JSON.parse(s || '{}') || {}; } catch { return {}; } }

  /* state */
  const P = {
    segs: [], i: 0, playing: false, loaded: false, scrubbing: false,
    firstMs: 0, t0: 0, total: 0, gen: 0, seq: 0, lastRaw: '',
    lastMark: -1, karaIdx: -1, karaSeg: -1, envWanted: false
  };
  const inflight = new Map();
  const els = [new Audio(), new Audio()];
  let act = 0;
  let unlocked = false;
  let root = null, ui = null, aura = null, raf = null, ro = null, openSheet = null;
  let ENGINES = [];
  let installEvt = null;
  let forceInstall = !!opts.forceInstall;   // ?install=1 landing: show the row even without the prompt event
  const listeners = new Set();
  const emit = () => { for (const f of listeners) { try { f(snapshot()); } catch { /* ignore */ } } };
  const snapshot = () => ({ loaded: P.loaded, playing: P.playing, pos: globalPos(), total: totalTime(), title: P.segs[0]?.text || '' });

  for (const el of els) {
    el.preload = 'auto';
    el.playsInline = true;
    el.addEventListener('ended', () => { if (el === els[act]) advance(); });
    el.addEventListener('timeupdate', () => { if (el === els[act]) paint(); });
    el.addEventListener('progress', paintBuf);
    el.addEventListener('loadedmetadata', () => {
      const j = el.dataset.seg === '' || el.dataset.seg == null ? -1 : +el.dataset.seg;
      // The unlock silence has no seg; never let its 0.1s land on segment 0.
      if (j >= 0 && P.segs[j] && el.getAttribute('src') !== SILENCE && isFinite(el.duration) && el.duration > 0) {
        if (P.segs[j].dur == null || Math.abs(P.segs[j].dur - el.duration) > 0.05) { P.segs[j].dur = el.duration; offsets(); }
        paint();
      }
    });
    el.addEventListener('error', () => {
      if (el === els[act] && P.playing && P.segs.length) { toast('Audio glitch — skipping ahead', true); advance(); }
    });
  }

  /* ── toast ── */
  let toastT;
  function toast(msg, bad) {
    if (opts.toast && (!ui || opts.minimal)) { try { opts.toast(msg, bad); } catch { /* ignore */ } return; }
    if (!ui) return;
    const el = ui.toast;
    el.textContent = msg;
    el.classList.toggle('bad', !!bad);
    el.classList.add('show');
    clearTimeout(toastT);
    toastT = setTimeout(() => el.classList.remove('show'), bad ? 4200 : 1900);
  }

  /* ── unlock ── */
  function unlock() {
    if (unlocked) return;
    unlocked = true;
    const S = silenceUrl();
    for (const el of els) {
      if (el.getAttribute('src')) continue;
      const release = () => {
        el.muted = false;
        if (el.getAttribute('src') === S) { el.pause(); el.removeAttribute('src'); }
      };
      try {
        el.muted = true;
        el.setAttribute('src', S);
        const p = el.play();
        if (p && p.then) p.then(release).catch(release); else release();
      } catch { el.muted = false; }
    }
  }

  /* ── timeline ── */
  const segLen = (s) => (s.dur != null ? s.dur : s.est);
  function offsets() {
    let o = 0;
    for (const s of P.segs) { s.off = o; o += segLen(s); }
    P.total = o;
  }
  const totalTime = () => (P.total || 0) / cfg.rate;
  function localPos() { return els[act].currentTime || 0; }
  function globalPos() {
    const s = P.segs[P.i];
    if (!s) return 0;
    return (s.off + Math.min(localPos(), segLen(s))) / cfg.rate;
  }

  /* ── fetching ── */
  async function hashKey(text) { return sha256(`${cfg.engine}|${cfg.voice}|${text}`); }

  function ensure(j) {
    const seg = P.segs[j];
    if (!seg) return Promise.reject(new Error('no segment'));
    if (seg.url) return Promise.resolve(seg.url);
    if (inflight.has(j)) return inflight.get(j);
    const gen = P.gen;

    const p = (async () => {
      const key = await hashKey(seg.text);
      let blob = await cacheGet(key);
      let fromNet = false;
      // Desk shortcut (2.18): when the clipboard watcher on this PC is connected,
      // ask it first — on Workstation it renders on the local voice server and skips
      // the Cloudflare/tunnel round trip. Any failure falls through to /api/tts.
      if (!blob && !NATIVE && W.online === true) {
        try {
          const res = await fetch(`${WATCH_URL}/tts`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: seg.text, voice: cfg.voice }),
            signal: AbortSignal.timeout(20000)
          });
          if (res.ok) { const b = await res.blob(); if (b.size > 100) { blob = b; fromNet = true; } }
        } catch { /* watcher gone or slow: normal route */ }
        if (gen !== P.gen || P.segs[j] !== seg) throw new Error('stale');
      }
      if (!blob) {
        for (let attempt = 0; ; attempt++) {
          let res = null, err = null;
          try {
            res = await fetch(`${API}/api/tts`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ text: seg.text, engine: cfg.engine, voice: cfg.voice }),
              priority: j === 0 ? 'high' : 'auto'
            });
            if (res.ok) { blob = await res.blob(); break; }
            let d = {};
            try { d = await res.json(); } catch { /* non-json (an edge error page) */ }
            err = new Error(d.error || `HTTP ${res.status}`);
            err.status = res.status;
          } catch (e) { err = e; }   // dropped connection / tunnel blip
          // Retry what a cold or blinking Workstation produces (5xx, network). A 4xx
          // is a real answer about the request; a newer load() makes it moot.
          const transient = !err.status || err.status >= 500;
          if (!transient || attempt >= RETRY_DELAYS.length || gen !== P.gen) throw err;
          await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]));
          if (gen !== P.gen || P.segs[j] !== seg) throw new Error('stale');
        }
        fromNet = true;
      }
      if (gen !== P.gen || P.segs[j] !== seg) throw new Error('stale');
      if (fromNet) cachePut(key, blob);
      seg.blob = blob;
      seg.url = URL.createObjectURL(blob);
      analyse(seg, gen);
      paintBuf();
      return seg.url;
    })();

    inflight.set(j, p);
    p.catch(() => {}).finally(() => { if (inflight.get(j) === p) inflight.delete(j); });
    return p;
  }

  // Duration + (optionally) envelope. With aura or karaoke on we decode once
  // and get both exactly; otherwise a metadata probe is cheaper.
  const measuring = new Set();
  function analyse(seg, gen) {
    if (seg.env || seg.analysing) return;
    if (cfg.fx || cfg.karaoke) {
      seg.analysing = true;
      decodeEnvelope(seg.blob).then(({ env, dur }) => {
        seg.analysing = false;
        if (gen !== P.gen) return;
        seg.env = env; seg.dur = dur;
        if (seg.words) anchorWords(seg.words, env, dur);
        offsets(); paint(); paintBuf();
      }).catch(() => { seg.analysing = false; if (gen === P.gen && seg.dur == null) measure(seg); });
    } else if (seg.dur == null) measure(seg);
  }
  function measure(seg) {
    const a = new Audio();
    measuring.add(a);
    const done = () => {
      if (isFinite(a.duration) && a.duration > 0 && seg.dur == null) { seg.dur = a.duration; offsets(); paint(); }
      a.removeAttribute('src'); measuring.delete(a);
    };
    a.preload = 'metadata';
    a.addEventListener('loadedmetadata', done, { once: true });
    a.addEventListener('error', () => { a.removeAttribute('src'); measuring.delete(a); }, { once: true });
    a.src = seg.url;
  }

  function prefetch(from) {
    for (let j = from; j < Math.min(from + LOOKAHEAD, P.segs.length); j++) ensure(j).catch(() => {});
  }

  /* ── load / play ── */
  async function load(rawText, o = {}) {
    unlock();   // still inside the user-gesture task — before any await
    const text = cleanText(rawText, cfg.code);
    if (!text || text.length < 2) { toast('Nothing readable in that', true); return false; }
    stop();
    const parts = chunkText(text);
    if (!parts.length) { toast('Nothing readable in that', true); return false; }

    const segsNow = P.segs = parts.map((t) => ({ text: t, est: t.length / CHARS_PER_SEC, dur: null, url: null, blob: null, env: null, words: null }));
    P.i = 0; P.loaded = true; P.lastMark = -1; P.karaIdx = -1; P.karaSeg = -1;
    offsets();
    paintShell();
    renderDoc();
    // Chunk 0 ALONE first: Workstation renders one at a time, and chunks 1-3 asked
    // in the same instant could take the GPU before it (queued 0.4 s in the log).
    ensure(0).catch(() => {}).finally(() => { if (P.segs === segsNow) prefetch(1); });
    if (!o.noHistory) remember(rawText, parts[0]);
    emit();
    if (o.autoplay !== false) await play(true);
    return true;
  }

  async function play(first) {
    if (!P.loaded) return grab();
    unlock();
    if (P.segs.length && globalPos() >= totalTime() - 0.35) return startSeg(0, 0, true).catch(fail);
    busy(true);
    if (first) P.t0 = performance.now();
    const hintGen = P.gen;
    const hint = setTimeout(() => { if (P.gen === hintGen && !P.playing) toast('Waking Workstation — a few seconds…'); }, WAKE_HINT_MS);
    try {
      await startSeg(P.i, els[act].dataset.seg === String(P.i) ? els[act].currentTime : 0, true);
      if (first && !P.firstMs && ui) {
        P.firstMs = Math.round(performance.now() - P.t0);
        ui.chipStat.hidden = false;
        ui.chipStat.innerHTML = `<b>${P.firstMs}</b> ms`;
      }
    } catch (e) {
      busy(false);
      if (e && e.message === 'stale') return;
      if (e && e.name === 'NotAllowedError') { setPlaying(false); toast('Tap play'); return; }
      return fail(e);
    } finally { clearTimeout(hint); }
  }

  // Background warm-up: load the model on Workstation before the first play.
  // Fire-and-forget, throttled, silent on failure (play() still retries).
  function warm() {
    if (opts.warm === false || document.hidden || !navigator.onLine) return;
    const now = Date.now();
    if (now - lastWarm < WARM_EVERY_MS) return;
    lastWarm = now;
    fetch(`${API}/api/warm`, { method: 'POST', cache: 'no-store' }).catch(() => {});
  }

  async function startSeg(j, at, autoplay) {
    if (j < 0 || j >= P.segs.length) return;
    const seq = ++P.seq;               // a later seek wins over an earlier one still loading
    const gen = P.gen;
    P.i = j;
    markDoc();
    busy(true);

    // Android app: ask "was music on?" WHILE the audio downloads, not after.
    const armP = autoplay && !P.playing && NATIVE ? Promise.race([nativeCall('arm'), new Promise((r) => setTimeout(r, 300))]) : null;
    const url = await ensure(j);
    if (seq !== P.seq || gen !== P.gen) return;
    const el = els[act];
    if (el.dataset.seg !== String(j)) {
      el.dataset.seg = String(j);
      el.src = url;
      el.load();
    }
    applyRate(el);

    if (at > 0) {
      await new Promise((res) => {
        if (el.readyState >= 1) return res();
        el.addEventListener('loadedmetadata', res, { once: true });
        setTimeout(res, 2500);
      });
      if (seq !== P.seq || gen !== P.gen) return;
      try { el.currentTime = Math.max(0, Math.min(at, (el.duration || at) - 0.05)); } catch { /* ignore */ }
    } else {
      // at === 0 must actually rewind: the element may still sit at an old
      // position (its END, after a finished read; or mid-seg after a reuse).
      // The old at>0-only guard made ⟲15 in the first 15 seconds a no-op.
      try { if (el.currentTime > 0.05) el.currentTime = 0; } catch { /* not ready */ }
    }

    els[1 - act].pause();
    if (autoplay) {
      if (armP) await armP;
      await el.play();
      if (seq !== P.seq || gen !== P.gen) { el.pause(); return; }
      setPlaying(true);
    }
    busy(false);
    if (ui) ui.scrub.classList.add('ready');
    prefetch(j + 1);
    preloadNext(j + 1);
    paint();
    session(true);
  }

  function applyRate(el) {
    el.playbackRate = cfg.rate;
    el.preservesPitch = true;
    el.mozPreservesPitch = true;
    el.webkitPreservesPitch = true;
  }

  function preloadNext(j) {
    const seg = P.segs[j];
    const other = els[1 - act];
    if (!seg) { other.removeAttribute('src'); other.dataset.seg = ''; return; }
    const gen = P.gen;
    ensure(j).then((url) => {
      if (gen !== P.gen || P.i + 1 !== j) return;
      if (other.dataset.seg !== String(j)) {
        other.dataset.seg = String(j);
        other.src = url;
        applyRate(other);
        other.load();
      }
    }).catch(() => {});
  }

  async function advance() {
    const j = P.i + 1;
    if (j >= P.segs.length) return finish();
    const other = els[1 - act];
    const gen = P.gen;
    try {
      await ensure(j);
      if (gen !== P.gen) return;
      if (other.dataset.seg === String(j)) {
        act = 1 - act;
        P.i = j;
        const el = els[act];
        applyRate(el);
        try { el.currentTime = 0; } catch { /* ignore */ }
        await el.play();
        setPlaying(true);
        markDoc();
        prefetch(j + 1);
        preloadNext(j + 1);
        paint();
        session(true);
      } else {
        act = 1 - act;
        await startSeg(j, 0, true);
      }
    } catch (e) { if (!(e && e.message === 'stale')) fail(e); }
  }

  function finish() {
    setPlaying(false);
    P.i = P.segs.length - 1;
    const el = els[act];
    try { el.currentTime = el.duration || 0; } catch { /* ignore */ }
    paint();
    toast('Done');
  }

  function pause() {
    els[0].pause(); els[1].pause();
    setPlaying(false);
  }

  function stop() {
    P.gen++; P.seq++;
    for (const el of els) { el.pause(); el.removeAttribute('src'); el.dataset.seg = ''; }
    for (const s of P.segs) if (s.url) URL.revokeObjectURL(s.url);
    inflight.clear();
    P.segs = []; P.i = 0; P.firstMs = 0; P.lastMark = -1; P.karaIdx = -1; P.karaSeg = -1; P.total = 0;
    P._emitW = -2; P._emitS = -2; P.browseY = null;
    if (wordFns.size) for (const f of wordFns) { try { f({ seg: -1, word: -1, s: -1, e: -1 }); } catch { /* ignore */ } }
    setPlaying(false);
  }

  function seekTo(pos) {
    if (!P.segs.length) return;
    P.browseY = null;   // steering the voice always brings the text back with it
    if (ui) ui.doc.classList.remove('browse');
    const p = Math.max(0, Math.min(pos, totalTime() - 0.15)) * cfg.rate;
    let j = 0;
    while (j < P.segs.length - 1 && p >= P.segs[j].off + segLen(P.segs[j])) j++;
    const at = p - P.segs[j].off;
    if (j !== P.i) act = 1 - act;
    startSeg(j, at, P.playing).catch(fail);
  }
  const seekBy = (d) => seekTo(globalPos() + d);

  // Android shell (aloud/mobile) only. The WebView takes permanent audio focus
  // for any clip over ~5 s, so Spotify/YouTube stay paused after a read. The shell
  // notes whether music was on just before we speak (arm), keeps the process alive
  // with the screen off while we speak (take), and presses PLAY on the phone's
  // media button when we stop (release). Release is debounced so a skip or seek
  // doesn't hand the music back mid-read. A plain browser has no Capacitor: no-op.
  const NATIVE = window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform() && window.Capacitor.nativePromise ? window.Capacitor : null;
  const nativeCall = (m, a = {}) => (NATIVE ? NATIVE.nativePromise('AloudFocus', m, a).catch(() => {}) : Promise.resolve());
  let focusT;
  function nativeFocus(on) {
    if (!NATIVE) return;
    clearTimeout(focusT);
    if (on) nativeCall('take'); else focusT = setTimeout(() => nativeCall('release'), 400);
  }

  function setPlaying(on) {
    const was = P.playing;
    P.playing = on;
    if (on) P.lastPlayAt = Date.now();
    if (on !== was) { nativeFocus(on); kickWatch(); }   // the watcher's view of "speaking" stays current
    if (ui) {
      ui.icoPlay.classList.toggle('hide', on);
      ui.icoPause.classList.toggle('hide', !on);
      ui.play.setAttribute('aria-label', on ? 'Pause' : 'Play');
      root.classList.toggle('speaking', on);
    }
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = on ? 'playing' : 'paused';
    if (on) busy(false);
    if (on) startLoop(); else if (was) keepLoopForFade();
    emit();
  }
  function busy(on) {
    if (!ui) return;
    ui.icoWait.classList.toggle('hide', !on);
    ui.play.classList.toggle('busy', !!on);
    if (on) { ui.icoPlay.classList.add('hide'); ui.icoPause.classList.add('hide'); }
    else { ui.icoPlay.classList.toggle('hide', P.playing); ui.icoPause.classList.toggle('hide', !P.playing); }
  }

  function fail(e) {
    busy(false); setPlaying(false);
    const msg = String((e && e.message) || e);
    if (msg === 'stale') return;
    if (e && e.name === 'NotAllowedError') { toast('Tap play'); return; }
    if (!navigator.onLine) { toast('Offline — audio needs a connection', true); return; }
    // Only after three tries over ~50 s each: Workstation really is off or its tunnel is down.
    if (e && e.status >= 500) { toast('Workstation didn’t answer — check the PC is on, then tap play', true); return; }
    if (e && e.status === 429) { toast('Too many reads at once — tap play in a moment', true); return; }
    if (e && e.status) { toast(`Voice server said no (${e.status}) — tap play to retry`, true); return; }
    if (/failed to fetch|network|load failed/i.test(msg)) { toast('Can’t reach the voice server — tap play to retry', true); return; }
    toast('Something went wrong — tap play to retry', true);
  }

  /* ── doc + karaoke ── */
  function renderDoc() {
    if (!ui) return;
    const doc = ui.doc;
    doc.innerHTML = '';
    const frag = document.createDocumentFragment();
    P.segs.forEach((s, j) => {
      const p = document.createElement('p');
      p.className = 'al-seg';
      p.textContent = s.text;
      p.dataset.j = j;
      frag.appendChild(p);
    });
    doc.appendChild(frag);
    P.lastMark = -1; P.karaSeg = -1; P.karaIdx = -1; P.browseY = null;
    doc.classList.remove('browse', 'drag');
    markDoc();
    paintSync();
  }

  // The carousel: the column glides under a fixed vertical center (transform,
  // not scroll — one composited move). With karaoke on, the anchor is the
  // ACTIVE WORD's line, so the text scrolls up line by line as it is spoken —
  // the AgentHub treatment. Karaoke off (or not yet started), the anchor is
  // the live sentence block.
  //
  // `P.browseY` is the whole browse feature: null = the column follows the
  // voice, a number = it was dragged somewhere and the voice must not yank it
  // back. Everything that auto-follows goes through centerDoc(), which is a
  // no-op while browsing; the sync pill is the way back (so is any seek).
  function setDocY(y) {
    if (y === P._docY) return;
    P._docY = y;
    ui.doc.style.transform = `translateY(${y}px)`;
  }
  /** Where the column WANTS to be so the spoken word sits on the centre line. */
  function followY() {
    const live = ui.doc.children[P.i];
    if (!live) return null;
    const seg = P.segs[P.i];
    let anchor;
    if (cfg.karaoke && seg && seg._spans && seg._spans.length && P.karaSeg === P.i) {
      // note: the live <p> carries a transform (scale), which makes IT the
      // spans' offsetParent — so add the p's own offset within the column.
      const sp = seg._spans[Math.min(seg._spans.length - 1, Math.max(0, P.karaIdx))];
      anchor = live.offsetTop + sp.offsetTop + sp.offsetHeight / 2;
    } else {
      anchor = live.offsetTop + live.offsetHeight / 2;
    }
    return Math.round(ui.main.clientHeight / 2 - anchor);
  }
  /** How far the column may travel. The envelope is the FIRST LINE of the first
      sentence at the centre line down to the LAST LINE of the last one — not
      the paragraph centres, because with karaoke on the follow anchor is a word
      line inside the paragraph, and tighter bounds would put the live word out
      of reach (the pill could then never clear itself). */
  function docBounds() {
    const kids = ui.doc.children;
    if (!kids.length) return { min: 0, max: 0 };
    const first = kids[0], last = kids[kids.length - 1];
    const h = ui.main.clientHeight;
    return {
      max: Math.round(h / 2 - first.offsetTop),
      min: Math.round(h / 2 - (last.offsetTop + last.offsetHeight))
    };
  }
  function centerDoc(force) {
    if (!ui) return;
    if (P.browseY != null && !force) { paintSync(); return; }
    const y = followY();
    if (y == null) { ui.doc.style.transform = ''; return; }
    setDocY(y);
    paintSync();
  }
  /** Move the column by `dy` px and hold it there (enters browse mode). */
  function browseBy(dy) {
    if (!ui || !P.segs.length) return;
    const b = docBounds();
    const base = P.browseY != null ? P.browseY : (P._docY != null ? P._docY : (followY() || 0));
    P.browseY = Math.round(Math.max(b.min, Math.min(b.max, base + dy)));
    ui.doc.classList.add('browse');   // browsing is snappy; following is slow and smooth
    setDocY(P.browseY);
    paintSync();
  }
  /** Back to the voice. */
  function resync() {
    if (!ui) return;
    P.browseY = null;
    ui.doc.classList.remove('browse');
    centerDoc(true);
    paintSync();
  }
  // The pill only exists while you are actually away from the spoken word —
  // drift back onto it by hand and browse mode releases itself.
  function paintSync() {
    if (!ui || !ui.sync) return;
    let on = false;
    if (P.browseY != null && P.loaded && P.segs.length && !opts.minimal) {
      const want = followY();
      if (want == null) on = true;
      else if (Math.abs(want - P.browseY) < 14) { P.browseY = null; ui.doc.classList.remove('browse'); }
      else on = true;
    }
    ui.sync.classList.toggle('on', on);
  }

  function markDoc() {
    if (!ui) return;
    const kids = ui.doc.children;
    if (P.lastMark !== P.i) {
      P.lastMark = P.i;
      for (let j = 0; j < kids.length; j++) {
        const k = kids[j];
        const cls = 'al-seg' + (j < P.i ? ' done' : j === P.i ? ' live' : '');
        if (k.className !== cls && !(j === P.i && k.classList.contains('live'))) k.className = cls;
        if (j !== P.i && k.dataset.k === '1') { k.textContent = P.segs[j]?.text || ''; k.dataset.k = '0'; }
      }
      centerDoc();
      P.karaSeg = -1; P.karaIdx = -1;
    }
    if (cfg.karaoke) karaPrep();
    else {
      const live = kids[P.i];
      if (live && live.dataset.k === '1') { live.textContent = P.segs[P.i].text; live.dataset.k = '0'; live.classList.remove('kara'); }
    }
  }

  function karaPrep() {
    if (!ui) return;
    const seg = P.segs[P.i];
    const live = ui.doc.children[P.i];
    if (!seg || !live) return;
    if (!seg.words) { seg.words = wordPlan(seg.text); anchorWords(seg.words, seg.env, seg.dur); }
    if (P.karaSeg === P.i && live.dataset.k === '1') return;
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const w of seg.words) {
      if (w.s > last) frag.appendChild(document.createTextNode(seg.text.slice(last, w.s)));
      const sp = document.createElement('span');
      sp.className = 'w';
      sp.textContent = seg.text.slice(w.s, w.e);
      frag.appendChild(sp);
      last = w.e;
    }
    if (last < seg.text.length) frag.appendChild(document.createTextNode(seg.text.slice(last)));
    live.textContent = '';
    live.appendChild(frag);
    live.dataset.k = '1';
    live.classList.add('kara');
    P.karaSeg = P.i; P.karaIdx = -1;
    seg._spans = live.querySelectorAll('.w');
    centerDoc();
  }

  /** Character offset into a sentence <p> at a screen point (-1 = unknown).
      The karaoke DOM is text nodes + <span class=w> laid end to end, so the
      running length of the text nodes IS the index into seg.text. */
  function charOffsetAt(p, x, y) {
    let node = null, off = 0;
    try {
      if (document.caretRangeFromPoint) {
        const r = document.caretRangeFromPoint(x, y);
        if (r) { node = r.startContainer; off = r.startOffset; }
      } else if (document.caretPositionFromPoint) {
        const c = document.caretPositionFromPoint(x, y);
        if (c) { node = c.offsetNode; off = c.offset; }
      }
    } catch { /* ignore */ }
    if (!node || node.nodeType !== 3 || !p.contains(node)) return -1;
    const w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    let acc = 0, n;
    while ((n = w.nextNode())) {
      if (n === node) return acc + off;
      acc += n.nodeValue.length;
    }
    return -1;
  }

  /** Double-tap landed on `p` at (x,y): rewind / fast-forward to that word. */
  function seekToText(p, x, y) {
    const j = +p.dataset.j;
    const seg = P.segs[j];
    if (!seg) return;
    if (!seg.words) seg.words = wordPlan(seg.text);
    const dur = seg.dur || seg.est;
    if (seg.words[0].a0 == null || seg._anchoredFor !== dur) { anchorWords(seg.words, seg.env, dur); seg._anchoredFor = dur; }
    let at = 0;
    const off = charOffsetAt(p, x, y);
    if (off >= 0) {
      let k = -1;
      for (let i = 0; i < seg.words.length; i++) { if (seg.words[i].s <= off) k = i; else break; }
      if (k > 0) at = Math.max(0, seg.words[k].a0 - 0.05);
    }
    unlock();
    P.browseY = null;                 // you asked for it — go and watch it
    ui.doc.classList.remove('browse');
    if (j !== P.i) act = 1 - act;
    startSeg(j, at, true).catch(fail);
    paintSync();
  }

  const wordFns = new Set();
  function karaData() {
    const seg = P.segs[P.i];
    if (!seg) return null;
    if (!seg.words) { seg.words = wordPlan(seg.text); anchorWords(seg.words, seg.env, seg.dur); }
    const dur = seg.dur || seg.est;
    if (seg.words[0].a0 == null || seg._anchoredFor !== dur) { anchorWords(seg.words, seg.env, dur); seg._anchoredFor = dur; }
    const t = localPos();
    const ws = seg.words;
    let lo = 0, hi = ws.length - 1, idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (ws[mid].a0 <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return { seg, idx };
  }
  function karaAdvance() {
    const kd = karaData();
    if (!kd) return null;
    if (kd.idx !== P._emitW || P.i !== P._emitS) {
      P._emitW = kd.idx; P._emitS = P.i;
      if (wordFns.size) {
        const w = kd.idx >= 0 ? kd.seg.words[kd.idx] : null;
        const payload = { seg: P.i, word: kd.idx, s: w ? w.s : -1, e: w ? w.e : -1 };
        for (const f of wordFns) { try { f(payload); } catch { /* host's problem */ } }
      }
    }
    return kd;
  }
  function karaFrame() {
    const kd = karaAdvance();
    const seg = P.segs[P.i];
    if (!kd || !seg || !seg.words || P.karaSeg !== P.i || !seg._spans) return;
    const idx = kd.idx;
    if (idx === P.karaIdx) return;
    const sp = seg._spans;
    const prev = P.karaIdx;
    if (idx > prev) {
      for (let k = Math.max(0, prev); k < idx; k++) { sp[k].classList.remove('on'); sp[k].classList.add('done'); }
    } else {
      for (let k = idx + 1; k <= prev && k < sp.length; k++) { sp[k].classList.remove('on', 'done'); }
    }
    if (idx >= 0) { sp[idx].classList.add('on'); sp[idx].classList.remove('done'); }
    P.karaIdx = idx;
    centerDoc();   // follow the active line — no-op unless the line moved
  }

  /* ── paint loop: one rAF shared by aura + karaoke + smooth progress.
     The orb is the app's face at the top now, so it breathes whenever the aura
     is on and the tab is visible (idle = calm, speaking = driven by the
     envelope). Karaoke + progress still tick only while playing; aura off and
     paused = no loop at all. ── */
  function loopWanted() {
    if (document.hidden) return false;
    if (ui && (!!cfg.fx || (P.playing && cfg.karaoke))) return true;
    return P.playing && wordFns.size > 0;   // headless: a host is following the words
  }
  function startLoop() { if (!raf && !document.hidden && (ui || wordFns.size)) raf = requestAnimationFrame(tick); }
  function keepLoopForFade() { startLoop(); }
  function tick(ms) {
    raf = null;
    const wanted = loopWanted();
    let more = false;
    if (ui && cfg.fx && aura) {
      const seg = P.segs[P.i];
      let lv = 0;
      if (P.playing && seg) {
        if (seg.env) {
          const k = Math.floor(localPos() * ENV_HZ);
          lv = seg.env[Math.min(seg.env.length - 1, Math.max(0, k))] || 0;
        } else lv = 0.35 + 0.25 * Math.sin(ms / 180);   // envelope not decoded yet: a gentle murmur
      }
      more = aura.frame(ms, lv, true);
    }
    if (P.playing) {
      if (cfg.karaoke) { if (ui) karaFrame(); else karaAdvance(); }
      if (ui) paintProgress();
    }
    if (wanted || (more && ui && !document.hidden)) raf = requestAnimationFrame(tick);
  }

  /* ── painting ── */
  function paintShell() {
    if (!ui) return;
    const has = P.loaded && P.segs.length > 0;
    ui.empty.classList.toggle('hide', has);
    ui.doc.classList.toggle('hide', !has);
    ui.player.classList.toggle('hide', !has);
    ui.scrub.classList.toggle('ready', has && !!P.segs[P.i]?.url);
    ui.pasteTxt.textContent = has ? 'Paste something else' : 'Paste & Play';
    ui.paste.classList.toggle('alt', has);
    root.classList.toggle('speaking', P.playing);
    root.classList.toggle('fx-off', !cfg.fx);
    ui.fxc.classList.toggle('on', !!cfg.fx);
    ui.togFx.setAttribute('aria-pressed', cfg.fx ? 'true' : 'false');
    ui.togKara.setAttribute('aria-pressed', cfg.karaoke ? 'true' : 'false');
    ui.rateTxt.textContent = cfg.rate + '×';
    ui.voiceTxt.textContent = cfg.voiceName;
    if (P.firstMs) { ui.chipStat.hidden = false; ui.chipStat.innerHTML = `<b>${P.firstMs}</b> ms`; } else ui.chipStat.hidden = true;
    busy(false);
  }
  function paintProgress() {
    if (!ui || P.scrubbing || !P.segs.length) return;
    const pos = globalPos(), tot = totalTime();
    const f = tot ? Math.min(1, pos / tot) : 0;
    ui.fill.style.transform = `scaleX(${f})`;
    ui.knob.style.left = (f * 100) + '%';
  }
  let lastTimeTxt = '';
  function paint() {
    if (!ui || !P.segs.length || P.scrubbing) return;
    paintProgress();
    const pos = globalPos(), tot = totalTime();
    const txt = mmss(pos) + '|' + mmss(tot - pos);
    if (txt !== lastTimeTxt) { lastTimeTxt = txt; ui.tCur.textContent = mmss(pos); ui.tRem.textContent = '–' + mmss(tot - pos); }
    markDoc();
    session();
  }
  function paintBuf() {
    if (!ui || !P.segs.length) return;
    let done = 0;
    for (const s of P.segs) if (s.url) done += segLen(s);
    ui.buf.style.transform = `scaleX(${Math.min(1, done / (P.total || 1))})`;
  }

  let lastSession = 0, metaFor = null;
  function session(force) {
    if (!('mediaSession' in navigator) || !P.segs.length) return;
    const now = Date.now();
    if (!force && now - lastSession < 900) return;
    lastSession = now;
    const title = (P.segs[0].text || 'Aloud').slice(0, 70);
    if (metaFor !== P.segs) {
      metaFor = P.segs;
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title, artist: 'Aloud', album: cfg.voiceName,
          artwork: opts.artwork || [
            { src: `${API}/icon-192.png`, sizes: '192x192', type: 'image/png' },
            { src: `${API}/icon-512.png`, sizes: '512x512', type: 'image/png' }
          ]
        });
      } catch { /* ignore */ }
    }
    try {
      const tot = totalTime();
      if (tot > 0 && isFinite(tot)) navigator.mediaSession.setPositionState({ duration: tot, position: Math.min(globalPos(), tot), playbackRate: 1 });
    } catch { /* ignore */ }
  }
  if ('mediaSession' in navigator) {
    const ms = navigator.mediaSession;
    const set = (a, fn) => { try { ms.setActionHandler(a, fn); } catch { /* unsupported */ } };
    set('play', () => play());
    set('pause', pause);
    set('stop', pause);
    set('seekbackward', (d) => seekBy(-(d && d.seekOffset ? d.seekOffset : SKIP)));
    set('seekforward', (d) => seekBy(d && d.seekOffset ? d.seekOffset : SKIP));
    set('previoustrack', () => seekBy(-SKIP));
    set('nexttrack', () => seekBy(SKIP));
    set('seekto', (d) => { if (d && d.seekTime != null) seekTo(d.seekTime); });
  }

  /* ── clipboard watcher ("Copy anywhere", 2.12) ──
   * A page cannot see the clipboard while it is in the background: there is no
   * change event and readText() needs focus. scripts/clip-watch.ps1 runs on the
   * desk machine and hands every new copy over a loopback long-poll; this side
   * just connects to it while cfg.watch is on and plays whatever arrives. The
   * first answer only syncs the cursor, so turning it on never replays the last
   * thing copied. Minimal (dock) instances never watch — one voice per page. */
  const WATCH_URL = opts.watchUrl || 'http://127.0.0.1:47831';
  const W = { gen: 0, since: -1, online: null, ctl: null, wake: null, id: Math.random().toString(36).slice(2, 12) || 'page' };
  const isPhone = /Android|iPhone|iPad/i.test(navigator.userAgent);
  function watchSleep(ms) { return new Promise((res) => { const t = setTimeout(() => { W.wake = null; res(); }, ms); W.wake = () => { clearTimeout(t); W.wake = null; res(); }; }); }
  function paintWatch() {
    if (!ui || !ui.watchFine) return;
    let msg;
    if (NATIVE) msg = W.nat === 'old'
      ? 'Copy anywhere needs the latest Aloud Android app. Install it, then switch this on.'
      : !cfg.watch
        ? 'Turn it on and anything you copy in any app is read out, while the Aloud app stays open in the background. Needs one Android switch the first time.'
        : !W.nat ? 'Checking…'
        : W.nat.enabled
          ? (W.nat.battery === false
            ? '● On — one more: let Aloud run unrestricted so Android does not put it to sleep after an hour. Tap "Watch the clipboard" again and choose Allow. (Or Settings → Apps → Aloud → Battery → Unrestricted.)'
            : '● On. Copy in any app and Aloud reads it, as long as Aloud is open in the background — even if Android has quietly frozen the page, the app reads it itself. Android shows a small "pasted" note each time; that is this.')
          : 'One more step: Android → Accessibility → Installed apps → "Aloud: Copy anywhere" → On. Tap "Watch the clipboard" again to open that page. Greyed out ("Restricted setting")? Settings → Apps → Aloud → ⋮ (top right) → Allow restricted settings, then come back and switch it on.';
    else if (!cfg.watch) msg = isPhone
      ? 'Desktop only: a phone never lets an app read the clipboard in the background. Here, Share → Aloud, or just open Aloud — it reads what you copied.'
      : 'On the desk machine, Aloud plays everything you copy, in any app, while it sits in the background. Needs the clipboard watcher running (aloud/scripts/clip-watch.ps1 -Install).';
    else if (W.online === true) msg = '● Connected to the clipboard watcher on this PC. Copy anywhere and it plays here; if Chrome has put this window to sleep, the watcher reads the copy itself in the same voice (no karaoke) rather than lose it. Passwords copied from a password manager are skipped.'
      + (canNotify() && Notification.permission !== 'granted'
        ? ' To keep Aloud awake for hours in the background, allow notifications for this site (lock icon left of the address bar → Notifications → Allow): Chrome never puts such a page to sleep, and a copy it could not start plays from the notice instead.'
        : '');
    else if (W.online === false) msg = isPhone
      ? 'Nothing to connect to on a phone — this works on the desk machine only. Share → Aloud is the phone route.'
      : W.perm === 'denied'
        ? 'Chrome blocked Aloud from reaching this PC. Click the lock icon left of the address bar → Site settings → Local network access → Allow, then reload.'
        : W.perm === 'prompt'
          ? (document.hidden
            ? 'Chrome needs to ask once. Bring Aloud to the front and click Allow when it asks to let Aloud reach this PC.'
            : 'Chrome is asking to let Aloud reach this PC — click Allow (once).')
          : `No clipboard watcher answered on THIS PC (Chrome permission: ${W.perm || 'unknown'}). It runs per machine. Install it here in PowerShell: irm "https://example.com)" -OutFile "$env:TEMP\\clip-watch.ps1"; powershell -ExecutionPolicy Bypass -File "$env:TEMP\\clip-watch.ps1" -Install`;
    else msg = 'Connecting to the clipboard watcher…';
    ui.watchFine.textContent = msg;
  }
  function setOnline(v) { if (W.online !== v) { W.online = v; paintWatch(); } }
  // Chrome 138+ gates a public page's requests to 127.0.0.1 behind a one-time
  // "Local network access" prompt, which only a VISIBLE page can show.
  async function lnaState() {
    try { return (await navigator.permissions.query({ name: 'local-network-access' })).state; } catch { return 'unknown'; }
  }
  // Staying awake in the background (2.14). The watcher's log showed "0 waiting"
  // after every long idle: Chrome had frozen or discarded the hidden window (or a
  // long-poll sat on a socket the PC's sleep had killed), so the loop was simply
  // not running when the copy landed — hence "bring Aloud to the front and it
  // might work". Three defences, all desktop-browser only:
  //  - a Web Lock held for as long as we watch: Chrome does not freeze a page
  //    that holds one (its freezing policy lists it as an opt-out);
  //  - notification permission (asked once, from the toggle click): Memory Saver
  //    never discards a site that holds it, and it lets a copy that Chrome
  //    refused to autoplay become a clickable "tap to play" notice;
  //  - every long-poll has a hard deadline and the loop is kicked on
  //    resume/pageshow/online/focus so a dead socket costs seconds, not hours.
  const POLL_DEADLINE_MS = 40000;   // the watcher answers within 25 s; past this the socket is dead
  function holdLock(gen) {
    if (!navigator.locks || W.lockRelease) return;
    try {
      navigator.locks.request('aloud-copy-anywhere', { mode: 'shared' }, () => new Promise((res) => {
        if (gen !== W.gen || !cfg.watch) { res(); return; }
        W.lockRelease = res;
      })).catch(() => {});
    } catch { /* no locks here */ }
  }
  function dropLock() { if (W.lockRelease) { const r = W.lockRelease; W.lockRelease = null; try { r(); } catch { /* ignore */ } } }
  function canNotify() { return !NATIVE && !isPhone && typeof Notification !== 'undefined'; }
  function askNotify() {
    // Inside the toggle click only: a permission prompt from nowhere is a nag.
    if (!canNotify() || Notification.permission !== 'default') return;
    try { Notification.requestPermission().then(paintWatch).catch(() => {}); } catch { /* ignore */ }
  }
  function notifyTapToPlay(text) {
    if (!canNotify() || Notification.permission !== 'granted' || !document.hidden) return;
    try {
      const n = new Notification('Aloud — tap to play', { body: text.trim().slice(0, 120), tag: 'aloud-play', silent: true });
      n.onclick = () => { try { window.focus(); } catch { /* ignore */ } n.close(); play(true); };
    } catch { /* ignore */ }
  }
  // Fired for the resume/pageshow/online/focus kicks: abort the current poll so
  // the loop reconnects now (keeping its cursor) instead of waiting on a socket
  // that may have died while the page was frozen or the PC slept.
  // Tell the watcher this page really started (ok) or could not (it reads the copy itself).
  function ack(seq, ok) {
    fetch(`${WATCH_URL}/ack?seq=${seq}&ok=${ok ? 1 : 0}`, { cache: 'no-store' }).catch(() => {});
  }
  function kickWatch() {
    if (NATIVE || !cfg.watch || opts.minimal) return;
    W.kick = true;
    if (W.ctl) { try { W.ctl.abort(); } catch { /* ignore */ } }
    if (W.wake) W.wake();
  }
  async function watchLoop(gen) {
    holdLock(gen);
    while (gen === W.gen && cfg.watch) {
      let r = null;
      const kicked = W.kick; W.kick = false;
      let deadline = null;
      try {
        W.ctl = new AbortController();
        const ctl = W.ctl;
        deadline = setTimeout(() => { try { ctl.abort(); } catch { /* ignore */ } }, POLL_DEADLINE_MS);
        // voice + rate ride along so a copy the watcher has to read itself (page
        // asleep) sounds the same as one this page would have read.
        // 2.19: who this page is and what it is doing, so the watcher hands a copy
        // to the page that can actually say it (speaking > on screen > played lately).
        const st = `&id=${W.id}&sp=${P.playing ? 1 : 0}&vis=${document.hidden ? 0 : 1}&pl=${P.lastPlayAt || 0}`;
        r = await fetch(`${WATCH_URL}/clip?since=${W.since}&voice=${encodeURIComponent(cfg.voice || 'marcus')}&rate=${+cfg.rate || 1.25}${st}`, { signal: ctl.signal, cache: 'no-store' });
      } catch { r = null; }
      clearTimeout(deadline);
      W.ctl = null;
      if (gen !== W.gen || !cfg.watch) return;
      if (!r) {
        // A kick aborted a healthy poll on purpose: reconnect at once, cursor kept.
        if (W.kick || kicked) { W.kick = false; continue; }
        W.perm = await lnaState(); W.since = -1;
        W.online = false; paintWatch();
        await watchSleep(document.hidden ? 15000 : 3000); continue;
      }
      setOnline(true);
      if (r.status === 200) {
        let j = null;
        try { j = await r.json(); } catch { j = null; }
        if (j && typeof j.seq === 'number') {
          const live = W.since >= 0;      // a since=-1 answer is the cursor sync, never a copy to play
          const prev = W.since;
          W.since = j.seq;
          const t = live && typeof j.text === 'string' ? j.text : '';
          if (t.trim()) {
            // 2.19: a copy ALWAYS reads, and replaces whatever is playing. The
            // watcher already drops accidental doubles; copying the same text
            // again on purpose restarts it.
            const seq = j.seq;
            P.lastRaw = t.trim();
            // A background window may not be allowed to start new audio: if this
            // page has not started in 1.5 s, say so and let the watcher read it.
            // If it starts later anyway, its ok-ack stops the watcher's reader.
            let early = false;
            const guard = setTimeout(() => { if (!P.playing) { early = true; ack(seq, false); } }, document.hidden ? 1500 : 4000);
            load(t).then(() => {
              clearTimeout(guard);
              if (P.playing || !early) ack(seq, P.playing);
              if (!P.playing && !early) notifyTapToPlay(t);
            }).catch(() => { clearTimeout(guard); if (!early) ack(seq, false); });
          } else if (live && j.seq > prev && P.playing) {
            // Another page took this new copy: one voice, so this one goes quiet.
            stop();
          }
        }
      } else if (r.status !== 204) { await watchSleep(3000); }
    }
  }
  // Phone (Aloud Android app): the app's Accessibility service catches each copy
  // and hands the text in as a window 'aloudclip' event — no loopback watcher.
  async function nativeWatch(on) {
    // voice + rate ride along: the app's native fallback reader (ReadingService)
    // uses them when a copy lands while this page is dead or frozen.
    const r = await nativeCall('clipWatch', { on: !!on, voice: cfg.voice, rate: cfg.rate });
    W.nat = r && typeof r.enabled === 'boolean' ? r : 'old';
    paintWatch();
    return W.nat;
  }
  function onNativeClip(e) {
    const d = e && e.detail;
    const t = typeof d === 'string' ? d : d && typeof d.text === 'string' ? d.text : '';
    // Ack first: the shell waits 1.5 s for this and otherwise reads the copy
    // itself, on the assumption that this page is dead or frozen.
    if (d && typeof d.id === 'number') nativeCall('clipAck', { id: d.id });
    // 2.19: no "same as last time" check here — the app drops accidental doubles
    // itself, and a deliberate re-copy restarts the read.
    if (!cfg.watch || opts.minimal || !t.trim()) { if (!P.playing) nativeCall('release'); return; }
    P.lastRaw = t.trim();
    load(t);
  }
  function startWatch() {
    if (opts.minimal || !cfg.watch) return;
    // No unlock() here in the app: on a phone even the muted blip takes duck focus
    // that the WebView never hands back — YouTube/Spotify sat at half volume from the
    // moment Aloud opened (Lenny, 2026-10-08). load() unlocks when a copy arrives.
    if (NATIVE) { nativeWatch(true); return; }
    W.gen++; W.since = -1; W.online = null; paintWatch();
    // Chrome defers media loads in a hidden window until the page has played
    // once; the muted unlock silence counts, so a reload with the watcher on
    // still plays the first copy that lands while Aloud is behind other windows.
    if (!document.hidden) unlock();
    watchLoop(W.gen);
  }
  function stopWatch() { if (NATIVE) nativeWatch(false); W.gen++; W.kick = false; if (W.ctl) { try { W.ctl.abort(); } catch { /* ignore */ } } if (W.wake) W.wake(); dropLock(); W.online = null; }
  function setWatch(on) {
    cfg.watch = on ? 1 : 0; save();
    if (ui && ui.watchList) for (const b of ui.watchList.children) b.classList.toggle('sel', +b.dataset.v === cfg.watch);
    stopWatch();
    if (cfg.watch && NATIVE) {
      nativeWatch(true).then((n) => {
        if (n === 'old') toast('Needs the new Aloud app', true);
        else if (!n.enabled) { toast('Turn on "Aloud: Copy anywhere" in Accessibility'); nativeCall('clipSettings'); }
        else if (n.battery === false) { toast('Allow Aloud to run unrestricted'); nativeCall('batterySettings'); }
        else toast('Copy anywhere: on');
      });
    } else if (cfg.watch) { unlock(); askNotify(); startWatch(); toast('Copy anywhere: on'); }
    else { paintWatch(); toast('Copy anywhere: off'); }
  }

  /* ── input ── */
  async function readClipboard() {
    if (!navigator.clipboard || !navigator.clipboard.readText) return null;
    try { const t = await navigator.clipboard.readText(); return t && t.trim() ? t : null; } catch { return null; }
  }
  async function grab() {
    unlock();
    const t = await readClipboard();
    if (t) {
      if (t.trim() === P.lastRaw) toast('Same text — replaying');
      P.lastRaw = t.trim();
      return load(t);
    }
    manual();
  }
  function manual() {
    if (!root) return;
    const box = document.createElement('div');
    box.className = 'al-manual';
    box.innerHTML = `<div class="al-head"><div class="al-brand">${ICONS.brand}<span>Paste it here</span></div><button class="al-tog" data-x="cancel">Cancel</button></div>
      <textarea placeholder="Long-press here and hit Paste, then tap Play…"></textarea>
      <div class="al-cta"><button class="al-paste" data-x="go">${ICONS.paste}<span>Play</span></button></div>`;
    const ta = box.querySelector('textarea');
    const close = () => box.remove();
    const go = box.querySelector('[data-x="go"]');
    go.onclick = () => { const v = ta.value; close(); if (v.trim()) { P.lastRaw = v.trim(); load(v); } };
    box.querySelector('[data-x="cancel"]').onclick = close;
    ta.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) go.click(); });
    root.appendChild(box);
    ta.focus();
  }

  /* ── history ── */
  async function remember(raw, preview) {
    const id = await sha256(raw.slice(0, 4000));
    await idb('hist', 'readwrite', (s) => s.put({ id, ts: Date.now(), preview: preview.slice(0, 220), text: raw, chars: raw.length }));
    const all = await idb('hist', 'readonly', (s) => s.getAll());
    if (all && all.length > 25) {
      const cut = all.sort((a, b) => b.ts - a.ts).slice(25);
      for (const h of cut) idb('hist', 'readwrite', (s) => s.delete(h.id));
    }
  }
  async function showHistory() {
    if (!ui) return;
    const all = (await idb('hist', 'readonly', (s) => s.getAll())) || [];
    all.sort((a, b) => b.ts - a.ts);
    const list = ui.histList;
    list.innerHTML = '';
    if (!all.length) list.innerHTML = '<p class="al-fine">Nothing yet. Everything you play shows up here and replays instantly from cache.</p>';
    for (const h of all) {
      const b = document.createElement('button');
      b.className = 'al-row al-hist';
      b.innerHTML = `<div class="body"><div class="nm"></div><div class="al-meta"></div></div>`;
      b.querySelector('.nm').textContent = h.preview;
      b.querySelector('.al-meta').textContent = `${ago(h.ts)} · ${h.chars.toLocaleString()} chars · ~${mmss(h.chars / CHARS_PER_SEC / cfg.rate)}`;
      b.onclick = () => { sheet(null); P.lastRaw = h.text.trim(); load(h.text, { noHistory: true }); };
      list.appendChild(b);
    }
    sheet('hist');
  }

  /* ── sheets (must be escapable: Done button AND a history entry) ── */
  function paintSheet(id) {
    if (!ui) return;
    for (const s of ui.sheets) s.classList.toggle('open', s.dataset.sheet === id);
    ui.scrim.classList.toggle('open', !!id);
  }
  function sheet(id) {
    if (id) {
      if (!openSheet) { try { history.pushState({ aloudSheet: true }, ''); } catch { /* ignore */ } }
      openSheet = id; paintSheet(id);
    } else if (openSheet) {
      openSheet = null; paintSheet(null);
      if (history.state && history.state.aloudSheet) history.back();
    }
  }
  const onPop = () => { if (openSheet) { openSheet = null; paintSheet(null); } };

  /* ── settings ── */
  function setRate(r) {
    cfg.rate = r; save();
    if (ui) { ui.rateTxt.textContent = r + '×'; for (const b of ui.rateList.children) b.classList.toggle('sel', +b.dataset.v === r); }
    for (const el of els) applyRate(el);
    paint(); emit();
  }
  function setFx(on) {
    cfg.fx = on ? 1 : 0; save();
    if (ui) {
      ui.togFx.setAttribute('aria-pressed', on ? 'true' : 'false');
      ui.fxc.classList.toggle('on', !!on);
      root.classList.toggle('fx-off', !on);
      for (const b of ui.fxList.children) b.classList.toggle('sel', +b.dataset.v === cfg.fx);
    }
    if (on) { ensureAura(); const s = P.segs[P.i]; if (s && s.blob && !s.env) analyse(s, P.gen); startLoop(); }
  }
  function setKara(on) {
    cfg.karaoke = on ? 1 : 0; save();
    if (ui) {
      ui.togKara.setAttribute('aria-pressed', on ? 'true' : 'false');
      for (const b of ui.karaList.children) b.classList.toggle('sel', +b.dataset.v === cfg.karaoke);
    }
    P.karaSeg = -1;
    markDoc();
    if (on) { const s = P.segs[P.i]; if (s && s.blob && !s.env) analyse(s, P.gen); startLoop(); }
  }
  /* ── colors (paint only) ── */
  const VAR_KEYS = ['bg', 's1', 's2', 'line', 'text', 'dim', 'dimmer', 'acc', 'acc2', 'ink', 'sheet', 'row', 'tint', 'bgfx'];
  function currentTheme() { return themeById(cfg.theme, cfg.custom); }
  // A host skin (opts.skin) is fixed by the host; otherwise the stored theme paints the app.
  function applyTheme() {
    if (!root || opts.skin) return;
    const t = currentTheme(), v = t.vars;
    for (const k of VAR_KEYS) {
      let val = v[k];
      // embedded: the host paints the ground, so surfaces stay translucent tints of the theme
      if (embedded && (k === 's1' || k === 's2' || k === 'line')) val = `rgba(${v.tint},${k === 's1' ? '.05' : k === 's2' ? '.09' : '.14'})`;
      root.style.setProperty('--al-' + k, val);
    }
    root.style.setProperty('--al-glow', v.glow || trip(v.acc));
    root.classList.toggle('al-light', !!t.light);
    if (aura) aura.setPalette(t.aura || auraFrom(v, t.light));
    if (!embedded) {
      try {
        document.documentElement.style.background = v.bg;
        document.body.style.background = v.bg;
        const m = document.querySelector('meta[name="theme-color"]'); if (m) m.content = v.bg;
      } catch { /* no document chrome to paint */ }
    }
    paintThemes();
  }
  function setTheme(id) {
    cfg.theme = id; save();
    applyTheme();
  }
  function paintThemes() {
    if (!ui || !ui.themeList) return;
    for (const b of ui.themeList.querySelectorAll('.al-sw')) b.classList.toggle('sel', b.dataset.t === cfg.theme);
    const c = ui.themeList.querySelector('.al-sw[data-t="custom"]');
    if (c) swatchStyle(c, customTheme(cfg.custom));
    if (ui.padBase) for (const b of ui.padBase.children) b.classList.toggle('sel', +b.dataset.v === (cfg.custom.light ? 1 : 0));
    if (ui.padHex) ui.padHex.textContent = customTheme(cfg.custom).vars.acc;
    placePadKnob();
  }
  function swatchStyle(b, t) {
    const v = t.vars;
    b.style.setProperty('--sw-bg', v.bg);
    b.style.setProperty('--sw-fx', v.bgfx || 'none');
    b.style.setProperty('--sw-a', v.acc);
    b.style.setProperty('--sw-b', v.acc2);
    b.style.setProperty('--sw-t', v.text);
  }
  function buildThemes() {
    if (!ui || !ui.themeList) return;
    ui.themeList.innerHTML = '';
    for (const [g, label] of THEME_GROUPS) {
      const list = g === 'custom' ? [customTheme(cfg.custom)] : THEMES.filter((t) => t.group === g);
      if (!list.length) continue;
      const h = document.createElement('div'); h.className = 'al-gl'; h.textContent = label;
      const grid = document.createElement('div'); grid.className = 'al-themes';
      for (const t of list) {
        const b = document.createElement('button');
        b.className = 'al-sw'; b.dataset.t = t.id; b.type = 'button';
        b.innerHTML = '<span class="nm"></span>';
        b.querySelector('.nm').textContent = t.name;
        swatchStyle(b, t);
        b.onclick = () => { setTheme(t.id); toast(t.name); };
        grid.appendChild(b);
      }
      ui.themeList.appendChild(h); ui.themeList.appendChild(grid);
    }
    paintThemes();
  }
  function placePadKnob() {
    if (!ui || !ui.pad) return;
    const c = cfg.custom || {};
    ui.padk.style.left = ((+c.h || 0) / 360 * 100) + '%';
    ui.padk.style.top = (100 - (c.s == null ? 90 : +c.s)) + '%';
  }
  // The pad: x = hue, y = saturation (top vivid, bottom grey). Drag paints live; release saves.
  function wirePad() {
    if (!ui || !ui.pad) return;
    let dragging = false, pend = null;
    const pick = (e) => {
      const r = ui.pad.getBoundingClientRect();
      const x = Math.max(0, Math.min(1, (e.clientX - r.left) / (r.width || 1)));
      const y = Math.max(0, Math.min(1, (e.clientY - r.top) / (r.height || 1)));
      cfg.custom = Object.assign({}, cfg.custom, { h: Math.round(x * 359), s: Math.round((1 - y) * 100) });
      cfg.theme = 'custom';
      if (!pend) pend = requestAnimationFrame(() => { pend = null; applyTheme(); });
    };
    ui.pad.addEventListener('pointerdown', (e) => {
      dragging = true; try { ui.pad.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      pick(e); e.preventDefault();
    });
    ui.pad.addEventListener('pointermove', (e) => { if (dragging) pick(e); });
    const end = () => { if (!dragging) return; dragging = false; save(); applyTheme(); };
    ui.pad.addEventListener('pointerup', end);
    ui.pad.addEventListener('pointercancel', end);
    for (const b of ui.padBase.children) b.onclick = () => {
      cfg.custom = Object.assign({}, cfg.custom, { light: +b.dataset.v ? 1 : 0 });
      cfg.theme = 'custom'; save(); applyTheme();
    };
  }
  function ensureAura() {
    if (aura || !ui) return;
    aura = createAura(ui.fxc, (W) => {
      const zone = ui.orbzone.getBoundingClientRect();
      const stage = ui.fxc.getBoundingClientRect();
      const zh = zone.height || 1;
      return { cx: W / 2, cy: (zone.top - stage.top) + zh * 0.55, r: Math.min(zh * 0.34, W * 0.20) };
    }, opts.skin ? (AURA_PALETTES[opts.skin] || AURA_PALETTES.ember) : (currentTheme().aura || auraFrom(currentTheme().vars, currentTheme().light)));
    aura.resize();
  }

  async function loadVoices() {
    try {
      const r = await fetch(`${API}/api/voices`);
      ENGINES = (await r.json()).engines || [];
    } catch { ENGINES = []; }
    paintVoices();
  }
  function paintVoices() {
    if (!ui) return;
    const list = ui.voiceList;
    list.innerHTML = '';
    if (!ENGINES.length) { list.innerHTML = '<p class="al-fine">Voices load when the server answers. Marcus is the default either way.</p>'; return; }
    // Old prefs may still point at an engine the server no longer offers.
    if (!ENGINES.some((e) => e.id === cfg.engine)) { cfg.engine = ENGINES[0].id; cfg.voice = ENGINES[0].voices[0].id; cfg.voiceName = ENGINES[0].voices[0].name; save(); ui.voiceTxt.textContent = cfg.voiceName; }
    // A single VOICE can vanish while its engine stays — Ava was retired from the
    // Workstation roster on 2026-09-02 and the server now 400s on her id. Without this
    // the stored pref survives, the chip keeps saying "Ava", nothing shows selected
    // in the list, and the worker quietly falls back to Marcus: the UI names one
    // voice and you hear another. Check the voice, not just the engine.
    const eng0 = ENGINES.find((e) => e.id === cfg.engine);
    if (eng0 && eng0.voices.length && !eng0.voices.some((v) => v.id === cfg.voice)) {
      cfg.voice = eng0.voices[0].id; cfg.voiceName = eng0.voices[0].name; save();
      ui.voiceTxt.textContent = cfg.voiceName;
    }
    for (const e of ENGINES) {
      const h = document.createElement('h2');
      h.textContent = e.label + (e.configured ? '' : ' — not configured');
      h.style.margin = '16px 4px 8px';
      list.appendChild(h);
      for (const v of e.voices) {
        const b = document.createElement('button');
        b.className = 'al-row' + (cfg.engine === e.id && cfg.voice === v.id ? ' sel' : '') + (e.configured ? '' : ' off');
        b.innerHTML = `<div class="body"><div class="nm"></div><div class="note"></div></div>${ICONS.tick}`;
        b.querySelector('.nm').textContent = v.name;
        b.querySelector('.note').textContent = v.note;
        b.onclick = () => {
          if (!e.configured) return toast('That engine has no key set', true);
          cfg.engine = e.id; cfg.voice = v.id; cfg.voiceName = v.name; save();
          ui.voiceTxt.textContent = v.name;
          for (const r2 of list.querySelectorAll('.al-row')) r2.classList.remove('sel');
          b.classList.add('sel');
          if (P.loaded) {
            const pos = globalPos();
            P.gen++;
            for (const s of P.segs) { if (s.url) URL.revokeObjectURL(s.url); s.url = null; s.blob = null; s.dur = null; s.env = null; s.words = null; s._spans = null; }
            inflight.clear();
            for (const el of els) { el.pause(); el.removeAttribute('src'); el.dataset.seg = ''; }
            offsets(); P.karaSeg = -1;
            seekTo(pos);
          }
          toast(v.name + ' it is');
          emit();
        };
        list.appendChild(b);
      }
    }
  }

  /* ── mount / unmount ── */
  function mount(el) {
    injectCss();
    if (root) unmount();
    root = el;
    root.classList.add('aloud');
    root.classList.toggle('embedded', embedded);
    root.classList.toggle('al-nochrome', opts.chrome === false);
    root.classList.toggle('al-minimal', !!opts.minimal);
    if (SKIN_VARS[opts.skin]) for (const k in SKIN_VARS[opts.skin]) root.style.setProperty(k, SKIN_VARS[opts.skin][k]);
    root.innerHTML = TEMPLATE(embedded);
    const q = (k) => root.querySelector(`[data-al="${k}"]`);
    ui = {
      main: q('main'), empty: q('empty'), doc: q('doc'), player: q('player'), scrub: q('scrub'), orbzone: q('orbzone'),
      sync: q('sync'),
      buf: q('buf'), fill: q('fill'), knob: q('knob'), tCur: q('tCur'), tRem: q('tRem'),
      play: q('play'), back: q('back'), fwd: q('fwd'), chipRate: q('chipRate'), chipVoice: q('chipVoice'), chipStat: q('chipStat'),
      rateTxt: q('rateTxt'), voiceTxt: q('voiceTxt'), paste: q('paste'), pasteTxt: q('pasteTxt'), installHint: q('installHint'),
      togFx: q('fx'), togKara: q('kara'), hist: q('hist'), set: q('set'), fxc: q('fxc'),
      scrim: q('scrim'), sheets: [...root.querySelectorAll('.al-sheet')], toast: q('toast'),
      voiceList: q('voiceList'), rateList: q('rateList'), fxList: q('fxList'), karaList: q('karaList'),
      codeList: q('codeList'), autoList: q('autoList'), watchList: q('watchList'), watchFine: q('watchFine'), installRow: q('installRow'), install: q('install'),
      histList: q('histList'), doneSet: q('doneSet'), doneHist: q('doneHist'), fine: q('fine'),
      colorSec: q('colorSec'), themeList: q('themeList'), pad: q('pad'), padk: q('padk'), padBase: q('padBase'), padHex: q('padHex')
    };
    ui.icoPlay = ui.play.querySelector('.al-ico-play');
    ui.icoPause = ui.play.querySelector('.al-ico-pause');
    ui.icoWait = ui.play.querySelector('.al-ico-wait');

    // settings lists
    for (const r of RATES) {
      const b = document.createElement('button');
      b.textContent = r + '×'; b.dataset.v = r;
      b.onclick = () => setRate(r);
      b.classList.toggle('sel', r === cfg.rate);
      ui.rateList.appendChild(b);
    }
    for (const b of ui.fxList.children) { b.onclick = () => setFx(+b.dataset.v); b.classList.toggle('sel', +b.dataset.v === cfg.fx); }
    for (const b of ui.karaList.children) { b.onclick = () => setKara(+b.dataset.v); b.classList.toggle('sel', +b.dataset.v === cfg.karaoke); }
    // colours: a host-forced skin has no menu; otherwise paint the stored theme before first frame
    if (opts.skin) ui.colorSec.classList.add('hide');
    else { buildThemes(); wirePad(); applyTheme(); }
    for (const b of ui.codeList.children) {
      b.onclick = () => { cfg.code = b.dataset.v; save(); for (const x of ui.codeList.children) x.classList.toggle('sel', x === b); toast('Code blocks: ' + b.textContent.toLowerCase()); };
      b.classList.toggle('sel', b.dataset.v === cfg.code);
    }
    if (ui.autoList) for (const b of ui.autoList.children) {
      b.onclick = () => { cfg.auto = +b.dataset.v; save(); for (const x of ui.autoList.children) x.classList.toggle('sel', x === b); };
      b.classList.toggle('sel', +b.dataset.v === cfg.auto);
    }
    if (ui.watchList) {
      for (const b of ui.watchList.children) {
        b.onclick = () => setWatch(+b.dataset.v);
        b.classList.toggle('sel', +b.dataset.v === (cfg.watch ? 1 : 0));
      }
      paintWatch();
    }

    // buttons
    ui.play.onclick = () => { unlock(); P.playing ? pause() : play(!P.firstMs); };
    ui.back.onclick = () => seekBy(-SKIP);
    ui.fwd.onclick = () => seekBy(SKIP);
    ui.paste.onclick = grab;
    ui.chipRate.onclick = () => setRate(RATES[(RATES.indexOf(cfg.rate) + 1) % RATES.length]);
    ui.chipVoice.onclick = () => sheet('set');
    ui.togFx.onclick = () => { setFx(!cfg.fx); toast(cfg.fx ? 'Aura on' : 'Aura off'); };
    ui.togKara.onclick = () => { setKara(!cfg.karaoke); toast(cfg.karaoke ? 'Karaoke on' : 'Karaoke off'); };
    ui.hist.onclick = showHistory;
    ui.set.onclick = () => sheet('set');
    ui.scrim.onclick = () => sheet(null);
    ui.doneSet.onclick = () => sheet(null);
    ui.doneHist.onclick = () => sheet(null);
    // A single tap does nothing, on purpose — the text is scrollable now, and a
    // tap that moved the voice would fire at the end of every read-back.
    // DOUBLE-tap seeks, word-precise: the caret under the finger gives a
    // character offset into the sentence, which maps straight onto the word
    // timeline karaoke already anchored to the real silences.
    let tapT = 0, tapX = 0, tapY = 0;
    ui.doc.addEventListener('click', (e) => {
      if (opts.minimal) return;   // dock text is display only
      if (performance.now() - (P._swiped || 0) < 400) return;   // that click was the end of a drag
      const p = e.target.closest('.al-seg');
      if (!p || !ui.doc.contains(p)) return;
      const now = performance.now();
      const near = Math.abs(e.clientX - tapX) < 34 && Math.abs(e.clientY - tapY) < 34;
      if (now - tapT < 430 && near) { tapT = 0; seekToText(p, e.clientX, e.clientY); return; }
      tapT = now; tapX = e.clientX; tapY = e.clientY;
    });
    if (ui.sync) ui.sync.onclick = () => resync();
    ui.getapp = q('getapp');
    if (ui.getapp) ui.getapp.onclick = openInstallUrl;
    if (ui.install) ui.install.onclick = async () => {
      if (embedded) return openInstallUrl();
      if (!installEvt) return toast('Use the browser menu → Install app', true);
      installEvt.prompt();
      const { outcome } = await installEvt.userChoice;
      if (outcome === 'accepted') { installEvt = null; showInstall(); }
    };

    // scrub
    (function () {
      const scrub = ui.scrub;
      let w = 0, left = 0;
      const at = (x) => Math.max(0, Math.min(1, (x - left) / (w || 1)));
      const show = (f) => {
        ui.fill.style.transform = `scaleX(${f})`;
        ui.knob.style.left = f * 100 + '%';
        ui.tCur.textContent = mmss(f * totalTime());
        ui.tRem.textContent = '–' + mmss((1 - f) * totalTime());
      };
      scrub.addEventListener('pointerdown', (e) => {
        if (!P.segs.length) return;
        const r = scrub.getBoundingClientRect(); w = r.width; left = r.left;
        P.scrubbing = true;
        try { scrub.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        show(at(e.clientX));
      });
      scrub.addEventListener('pointermove', (e) => { if (P.scrubbing) show(at(e.clientX)); });
      scrub.addEventListener('pointerup', (e) => {
        if (!P.scrubbing) return;
        P.scrubbing = false;
        seekTo(at(e.clientX) * totalTime());
      });
      scrub.addEventListener('pointercancel', () => { P.scrubbing = false; paint(); });
    })();

    window.addEventListener('popstate', onPop);
    document.addEventListener('visibilitychange', onVis);
    if (!embedded && opts.keys !== false) document.addEventListener('keydown', onKey);
    document.addEventListener('paste', onPaste);
    if (NATIVE) window.addEventListener('aloudclip', onNativeClip);
    // Page Lifecycle: `resume` = Chrome thawed a frozen page; the rest are the
    // moments a sleeping PC / dropped network comes back. Each one reconnects
    // the clipboard long-poll at once (see kickWatch).
    document.addEventListener('resume', kickWatch);
    window.addEventListener('pageshow', kickWatch);
    window.addEventListener('online', kickWatch);
    window.addEventListener('focus', kickWatch);
    window.addEventListener('focus', warm);
    warm();

    // aura
    if ('ResizeObserver' in window) {
      ro = new ResizeObserver(() => { if (aura) aura.resize(); if (P.browseY != null) browseBy(0); else centerDoc(); });
      ro.observe(ui.fxc); ro.observe(ui.main); ro.observe(ui.orbzone);
    }
    if (cfg.fx) ensureAura();
    startWatch();   // no-op unless cfg.watch is on (and never in the dock)

    // Carousel navigation: wheel or a drag moves the text FREELY — the whole
    // read is scrollable, backwards and forwards, while the voice carries on.
    // Minimal (dock) mode has NO in-text control at all — ±15s is the only seek.
    if (!opts.minimal) {
    ui.main.addEventListener('wheel', (e) => {
      if (!P.segs.length) return;
      e.preventDefault();
      browseBy(-e.deltaY);
    }, { passive: false });

    // Drag: 1:1 with the finger, then a short flick glide (the .6s transform
    // transition IS the easing — it is only switched off while the finger is
    // down, or the column would lag a frame behind it).
    let dragId = null, dragY0 = 0, dragBase = 0, moved = 0, lastY = 0, lastT = 0, vy = 0;
    ui.main.addEventListener('pointerdown', (e) => {
      if (!P.segs.length || dragId != null) return;
      dragId = e.pointerId; dragY0 = e.clientY; moved = 0; vy = 0;
      lastY = e.clientY; lastT = performance.now();
      dragBase = P.browseY != null ? P.browseY : (P._docY != null ? P._docY : (followY() || 0));
    });
    ui.main.addEventListener('pointermove', (e) => {
      if (dragId !== e.pointerId) return;
      const dy = e.clientY - dragY0;
      if (!moved && Math.abs(dy) < 6) return;
      if (!moved) { ui.doc.classList.add('drag', 'browse'); try { ui.main.setPointerCapture(e.pointerId); } catch { /* ignore */ } }
      moved = Math.max(moved, Math.abs(dy));
      const b = docBounds();
      P.browseY = Math.round(Math.max(b.min, Math.min(b.max, dragBase + dy)));
      setDocY(P.browseY);
      const now = performance.now(), dt = now - lastT;
      if (dt > 8) { vy = (e.clientY - lastY) / dt; lastY = e.clientY; lastT = now; }
      paintSync();
    });
    const endDrag = (e) => {
      if (dragId !== e.pointerId) return;
      dragId = null;
      ui.doc.classList.remove('drag');
      if (moved <= 6) return;                 // that was a tap, not a scroll
      P._swiped = performance.now();          // and the click that follows is not one either
      if (Math.abs(vy) > 0.35) {
        const b = docBounds();
        P.browseY = Math.round(Math.max(b.min, Math.min(b.max, (P.browseY || 0) + vy * 240)));
        setDocY(P.browseY);
      }
      paintSync();
    };
    ui.main.addEventListener('pointerup', endDrag);
    ui.main.addEventListener('pointercancel', endDrag);
    }

    paintShell();
    if (P.loaded) { renderDoc(); paint(); paintBuf(); }
    paintVoices();
    if (!ENGINES.length) loadVoices();
    showInstall();
    startLoop();
    return api;
  }

  function unmount() {
    if (root) root.classList.remove('al-light');
    if (!root) return;
    if (openSheet) { openSheet = null; }
    if (raf) { cancelAnimationFrame(raf); raf = null; }
    if (ro) { ro.disconnect(); ro = null; }
    stopWatch();
    window.removeEventListener('popstate', onPop);
    document.removeEventListener('visibilitychange', onVis);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('paste', onPaste);
    window.removeEventListener('aloudclip', onNativeClip);
    document.removeEventListener('resume', kickWatch);
    window.removeEventListener('pageshow', kickWatch);
    window.removeEventListener('online', kickWatch);
    window.removeEventListener('focus', kickWatch);
    window.removeEventListener('focus', warm);
    for (const s of P.segs) s._spans = null;
    root.innerHTML = '';
    root.classList.remove('aloud', 'embedded', 'speaking');
    root = null; ui = null; aura = null; P.karaSeg = -1; P.browseY = null; P._docY = undefined; lastTimeTxt = '';
  }

  function onVis() { if (!document.hidden) { warm(); startLoop(); if (cfg.watch && NATIVE && !opts.minimal) nativeWatch(true); kickWatch(); } }
  function onKey(e) {
    const tag = e.target && e.target.tagName;
    if (tag === 'TEXTAREA' || tag === 'INPUT' || (e.target && e.target.isContentEditable)) return;
    if (e.code === 'Space') { e.preventDefault(); P.playing ? pause() : play(); }
    else if (e.code === 'ArrowLeft') seekBy(-SKIP);
    else if (e.code === 'ArrowRight') seekBy(SKIP);
    else if (e.code === 'ArrowUp') { e.preventDefault(); browseBy(64); }
    else if (e.code === 'ArrowDown') { e.preventDefault(); browseBy(-64); }
    else if (e.code === 'Escape' && P.browseY != null) { e.preventDefault(); resync(); }
  }
  function onPaste(e) {
    if (!root) return;
    const tag = e.target && e.target.tagName;
    if (tag === 'TEXTAREA' || tag === 'INPUT' || (e.target && e.target.isContentEditable)) return;
    if (embedded && !root.contains(e.target) && e.target !== document.body) return;
    const t = e.clipboardData && e.clipboardData.getData('text');
    if (t && t.trim()) { e.preventDefault(); P.lastRaw = t.trim(); load(t); }
  }

  function showInstall() {
    if (!ui || !ui.installRow) return;
    const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    if (embedded) {
      // Inside the Mothership: the standalone app installs from its own origin.
      ui.installRow.classList.toggle('hide', !opts.installUrl);
      ui.install.textContent = 'Get the Aloud app on this phone';
      if (ui.installHint) ui.installHint.textContent = 'Opens example.com in your browser — then tap Install (Chrome) or Share → Add to Home Screen (iPhone). Same voice, one tap from the home screen, and it reads whatever you copied.';
      return;
    }
    const show = !standalone && (!!installEvt || forceInstall);
    ui.installRow.classList.toggle('hide', !show);
    ui.install.textContent = installEvt ? 'Add Aloud to your home screen' : 'Install Aloud';
    if (ui.installHint) ui.installHint.textContent = installEvt ? '' : (/iPhone|iPad/i.test(navigator.userAgent)
      ? 'iPhone: tap Share, then “Add to Home Screen”.'
      : 'Chrome: menu (⋮) → “Install app” or “Add to Home screen”.');
  }
  function openInstallUrl() {
    if (!opts.installUrl) return;
    // The PWA install prompt only exists on Aloud's own origin, in a REAL
    // browser. From an installed PWA (the Mothership on the phone) a plain
    // window.open lands in an in-app browser tab, and Chrome never offers
    // "Install" there — Lenny saw "it just opens in another window". An
    // intent:// navigation hands the URL to the phone's default browser app
    // proper, where the landing page can fire the install dialog in one tap.
    // No package pinned on purpose: Samsung Internet users get their browser.
    const ua = navigator.userAgent || '';
    if (/Android/i.test(ua)) {
      try {
        const u = new URL(opts.installUrl);
        const intent = 'intent://' + u.host + u.pathname + u.search + '#Intent;scheme=https;S.browser_fallback_url=' + encodeURIComponent(opts.installUrl) + ';end';
        toast('Opening Aloud in Chrome — tap Install there');
        location.href = intent;
        return;
      } catch { /* fall through to the plain tab */ }
    }
    window.open(opts.installUrl, '_blank', 'noopener');
    toast('Opening Aloud in your browser — tap Install there');
  }

  /* ── the install screen (standalone, /?install=1) ──
     A full-screen page with ONE button. The button is live the moment Chrome
     fires beforeinstallprompt (needs the SW registered — app.js does that
     before calling this); until then it reads "Getting ready…". If the event
     never comes (iPhone, an in-app tab, already installed) it says exactly
     what to do instead — never a dead button. */
  let installBox = null, installed = false, installWaited = false;
  function showInstallScreen() {
    if (embedded || !root) return;
    if (installBox) return refreshInstallScreen();
    const box = document.createElement('div');
    box.className = 'al-install';
    box.innerHTML = `
      <div class="ico">${ICONS.brand}</div>
      <h1>Aloud</h1>
      <p>Paste anything, hear it read aloud. One tap from your home screen, and it reads whatever you copied.</p>
      <button class="al-paste" data-x="go" disabled><span data-x="label">Getting ready…</span></button>
      <p class="al-fine" data-x="hint"></p>
      <button class="later" data-x="later">Not now — just use it here</button>`;
    root.appendChild(box);
    installBox = box;
    const go = box.querySelector('[data-x="go"]');
    go.onclick = async () => {
      if (!installEvt) return refreshInstallScreen();
      const ev = installEvt;
      go.disabled = true; box.querySelector('[data-x="label"]').textContent = 'Installing…';
      try {
        ev.prompt();
        const { outcome } = await ev.userChoice;
        if (outcome === 'accepted') { installEvt = null; installed = true; showInstall(); }
      } catch { /* prompt already used or blocked — the refresh below says so */ }
      refreshInstallScreen();
    };
    box.querySelector('[data-x="later"]').onclick = () => { box.remove(); installBox = null; };
    // Chrome can tell us the app is already on this phone (manifest lists itself
    // under related_applications) — then the honest button is "it's installed".
    if (navigator.getInstalledRelatedApps) {
      navigator.getInstalledRelatedApps().then((apps) => { if (apps && apps.length) { installed = true; refreshInstallScreen(); } }).catch(() => {});
    }
    refreshInstallScreen();
    // beforeinstallprompt normally lands within a second of the SW registering;
    // past that, show the manual route so the screen never just sits there.
    setTimeout(() => { if (installBox && !installEvt && !installed) { installWaited = true; refreshInstallScreen(); } }, 4000);
  }
  function refreshInstallScreen() {
    if (!installBox) return;
    const go = installBox.querySelector('[data-x="go"]');
    const label = installBox.querySelector('[data-x="label"]');
    const hint = installBox.querySelector('[data-x="hint"]');
    const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    const ios = /iPhone|iPad/i.test(navigator.userAgent);
    if (standalone || installed) {
      go.disabled = true; label.textContent = standalone ? 'You are in the app' : 'Installed — it is on your home screen';
      hint.textContent = standalone ? '' : 'Find Aloud on your home screen, or in your app drawer. Tap it and it reads whatever you copied.';
      return;
    }
    if (installEvt) {
      go.disabled = false; label.textContent = 'Install Aloud on this phone';
      hint.textContent = 'Chrome will ask once to confirm. That is the whole thing.';
      return;
    }
    go.disabled = true;
    if (!installWaited) { label.textContent = 'Getting ready…'; hint.textContent = ''; return; }
    label.textContent = ios ? 'Install from the Share menu' : 'Install from the browser menu';
    hint.textContent = ios
      ? 'iPhone: tap Share (the box with an arrow), then “Add to Home Screen”.'
      : 'This tab cannot show the install dialog. Tap ⋮ at the top right → “Add to Home screen” or “Install app”. If there is no ⋮, tap “Open in Chrome” first.';
  }

  trimCache();

  const api = {
    mount, unmount, load, play, pause, stop, seekTo, seekBy, grab, toast,
    setRate, setFx, setKara, setWatch, sheet, showHistory,
    setInstallEvent(e) { installEvt = e; showInstall(); refreshInstallScreen(); },
    showInstallScreen,
    /** Follow the read word-by-word without any mounted UI (chat karaoke). */
    onWord(fn) { wordFns.add(fn); startLoop(); return () => wordFns.delete(fn); },
    /** The exact segment texts the engine split the load() input into. */
    get segments() { return P.segs.map((s) => s.text); },
    /** Live envelope level 0..1 (drives a host-drawn orb). */
    getLevel() {
      const seg = P.segs[P.i];
      if (!P.playing || !seg) return 0;
      if (!seg.env) return 0.3 + 0.2 * Math.sin(performance.now() / 180);
      const k = Math.floor(localPos() * ENV_HZ);
      return seg.env[Math.min(seg.env.length - 1, Math.max(0, k))] || 0;
    },
    unlock,
    showInstallSheet() { forceInstall = true; showInstall(); sheet('set'); },
    onState(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    get state() { return snapshot(); },
    get cfg() { return cfg; },
    get lastRaw() { return P.lastRaw; }, set lastRaw(v) { P.lastRaw = v; },
    get mounted() { return !!root; },
    /** forensics: real player state (safe to expose; used by tests) */
    get debug() {
      return {
        i: P.i, seq: P.seq, gen: P.gen, act, playing: P.playing,
        segs: P.segs.map((x) => ({ off: +(x.off || 0).toFixed(2), dur: x.dur, est: +x.est.toFixed(2), url: !!x.url })),
        els: els.map((e) => ({ seg: e.dataset.seg, t: +e.currentTime.toFixed(2), dur: e.duration, paused: e.paused, src: !!e.getAttribute('src') }))
      };
    },
    get loaded() { return P.loaded; },
    get playing() { return P.playing; },
    readClipboard
  };
  return api;
}
