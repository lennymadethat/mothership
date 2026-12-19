// Auth is checked by the caller. No arbitrary URL proxy and no credentials in replies.
export async function archiveChatMedia(request, env) {
  if (!env.SHELF || !env.SHELF_TOKEN) return Response.json({ error: 'Shelf unavailable; file remains on the computer' }, { status: 503 });
  let name;
  try { name = decodeURIComponent(request.headers.get('x-filename') || ''); } catch { return new Response('Invalid filename', { status: 400 }); }
  if (!/\.(png|jpe?g|webp|gif|avif|mp4|m4v|webm|mov)$/i.test(name) || /[\\/\r\n]/.test(name)) return new Response('Unsupported media', { status: 415 });
  const length = Number(request.headers.get('content-length'));
  const limit = 32 * 1024 * 1024;
  if (!Number.isFinite(length) || length <= 0 || length > limit) return new Response('Media must be 1 byte to 32 MB', { status: 413 });
  // Enforce the limit against actual bytes, not just a caller-supplied header.
  const reader = request.body?.getReader();
  if (!reader) return new Response('Missing media', { status: 400 });
  const chunks = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); return new Response('Media exceeds 32 MB', { status: 413 }); }
    chunks.push(value);
  }
  if (size !== length) return new Response('Incomplete media', { status: 400 });
  const body = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  const r = await env.SHELF.fetch('https://example.com', {
    method: 'POST', headers: { authorization: `Bearer ${env.SHELF_TOKEN}`, 'content-type': request.headers.get('content-type') || 'application/octet-stream',
      'content-length': String(size), 'x-filename': name.replace(/[^\x20-\x7e]/g, '_'), 'x-origin': 'mothership-chat', 'x-status': 'live',
      'x-use-app': 'mothership', 'x-use-ref': (request.headers.get('x-use-ref') || '').slice(0, 120) }, body,
  });
  const result = await r.json().catch(() => ({}));
  return Response.json(r.ok ? { sha256: result.sha256 } : { error: 'Shelf could not save this file' }, { status: r.ok ? 200 : 502 });
}
