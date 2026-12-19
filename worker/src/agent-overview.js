export async function agentOverview() { return new Response(JSON.stringify({ ok: true, agents: [], live: {} }), { headers: { 'Content-Type': 'application/json' } }); }
