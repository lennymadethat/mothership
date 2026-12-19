export const BRIEF_HOST = '';
export async function briefFrontDoor() { return null; }
export async function briefPair() { return new Response(JSON.stringify({ ok: false, error: 'not configured' }), { status: 404 }); }
