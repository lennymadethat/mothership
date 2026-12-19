export async function healthSnapshot() { return { ok: true, disabled: true }; }
export async function healthLog() { return { ok: false, status: 501, error: 'not configured' }; }
