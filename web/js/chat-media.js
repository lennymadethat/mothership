// Shared by full chat, Pro panels and transcript recovery. No provider-specific UI.
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function mediaUrl(a, download = false) {
  if (/^[a-f0-9]{64}$/.test(a.shelf || '')) return `/api/shelf/obj/${a.shelf}${download ? '?dl=1' : ''}`;
  if (a.storage === 'local' && a.machine && a.path) return `/api/machine/${encodeURIComponent(a.machine)}/file?path=${encodeURIComponent(a.path)}${download ? '&dl=1' : ''}`;
  try {
    const u = new URL(a.url);
    if (u.protocol === 'https:' && !u.username && !u.password && ![...u.searchParams.keys()].some(k => /token|secret|auth|key|signature|credential/i.test(k))) return u.href;
  } catch {}
  return '';
}
export function withoutMediaEmbeds(text, attachments = []) {
  if (!attachments.length) return text;
  // Cards replace Markdown image embeds, while text links remain useful and copyable.
  return String(text || '').replace(/!\[([^\]]*)\]\((<[^>]+>|(?:[^()]|\([^()]*\))+)\)/g, '[$1]($2)');
}
export function mediaHtml(attachments = []) {
  const cards = attachments.slice(0, 12).map(a => {
    if (a.kind === 'carousel') {
      const urls = (Array.isArray(a.urls) ? a.urls : []).slice(0, 12).map(url => mediaUrl({ url })).filter(Boolean);
      if (!urls.length) return '';
      return '<figure class="chat-media-card"><div class="chat-media-carousel" tabindex="0" aria-label="Swipe pictures">' + urls.map((url,i) => '<button type="button" class="chat-media-image" data-media-zoom="'+esc(url)+'" aria-label="Enlarge picture '+(i+1)+'"><img src="'+esc(url)+'" alt="'+esc(a.title || 'Picture')+' '+(i+1)+'" loading="lazy" referrerpolicy="no-referrer"></button>').join('') + '</div><figcaption><strong>'+esc(a.title || 'Pictures')+'</strong><small>'+urls.length+' pictures · swipe</small></figcaption><p class="chat-media-error" hidden></p></figure>';
    }
    const url = mediaUrl(a); if (!url || !['image', 'video', 'audio', 'file', 'preview'].includes(a.kind)) return '';
    const title = a.title || a.label || a.name || 'Attachment';
    const local = a.storage === 'local';
    const location = local ? 'Saved on ' + a.machine : a.shelf ? 'Saved to your Shelf' : 'External link';
    const size = a.size ? (a.size < 1048576 ? `${Math.ceil(a.size / 1024)} KB` : `${(a.size / 1048576).toFixed(1)} MB`) : '';
    let preview;
    if (a.kind === 'preview') preview = `<a class="chat-media-preview" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Read ${esc(title)} ↗</a>`;
    else if (a.kind === 'image') preview = `<button type="button" class="chat-media-image" data-media-zoom="${esc(url)}" aria-label="Enlarge ${esc(title)}"><img src="${esc(url)}" alt="${esc(title)}" loading="lazy" decoding="async" referrerpolicy="no-referrer"></button>`;
    else if (a.kind === 'video') preview = `<video src="${esc(url)}" controls playsinline preload="metadata" aria-label="${esc(title)}" referrerpolicy="no-referrer"></video>`;
    else if (a.kind === 'audio') preview = `<div class="chat-media-audio"><span aria-hidden="true">♫</span><audio src="${esc(url)}" controls preload="metadata" aria-label="${esc(title)}"></audio></div>`;
    else preview = `<a class="chat-media-file" href="${esc(mediaUrl(a, true))}" download>↓ <span>${esc(a.name || title)}</span></a>`;
    return `<figure class="chat-media-card" data-media-id="${esc(a.id)}" data-media-local="${local ? '1' : '0'}">${preview}<figcaption><div><strong>${esc(title)}</strong><small>${esc([location, size].filter(Boolean).join(' · '))}</small></div><a class="chat-media-download" href="${esc(mediaUrl(a, true))}" download aria-label="Download ${esc(title)}">↓</a></figcaption><p class="chat-media-error" hidden></p></figure>`;
  }).join('');
  return cards ? `<section class="chat-media" aria-label="Attachments">${cards}</section>` : '';
}
let installed = false;
export function installMediaHandlers({ pauseSpeech = () => {} } = {}) {
  if (installed) return; installed = true;
  document.addEventListener('error', e => {
    const card = e.target.closest?.('.chat-media-card'); if (!card) return;
    const message = card.querySelector('.chat-media-error');
    message.hidden = false;
    message.textContent = card.dataset.mediaLocal === '1'
      ? 'Cannot load this file. Keep its computer online. If playback is unsupported, download the original.'
      : 'Cannot load this media. Sign in again or download the original. Some formats need another player.';
  }, true);
  document.addEventListener('play', e => {
    if (!e.target.closest?.('.chat-media')) return;
    pauseSpeech();
    document.querySelectorAll('.chat-media video, .chat-media audio').forEach(p => { if (p !== e.target) p.pause(); });
  }, true);
  document.addEventListener('click', e => {
    const button = e.target.closest?.('[data-media-zoom]'); if (!button) return;
    const prior = document.querySelector('.chat-media-dialog'); prior?.close(); prior?.remove();
    const dialog = document.createElement('dialog'); dialog.className = 'chat-media-dialog';
    dialog.innerHTML = `<div class="chat-media-toolbar"><span>Tap picture to zoom</span><button type="button" aria-label="Close image">✕</button></div><div class="chat-media-zoom-area"><img alt=""></div>`;
    const image = dialog.querySelector('img'); image.src = button.dataset.mediaZoom;
    image.alt = button.querySelector('img')?.alt || 'Image';
    const close = () => dialog.close();
    dialog.querySelector('button').onclick = close;
    image.onclick = () => dialog.classList.toggle('zoomed');
    dialog.addEventListener('click', ev => { if (ev.target === dialog) close(); });
    dialog.addEventListener('close', () => { dialog.remove(); button.focus(); }, { once: true });
    document.body.append(dialog); dialog.showModal();
  });
}
