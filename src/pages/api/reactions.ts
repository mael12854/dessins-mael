// « J'aime » des lecteurs, rangés dans Supabase (projet « specimens », table reactions).
// Le navigateur ne parle qu'à cette route ; elle appelle deux fonctions de la base,
// seules ouvertes à la clé publique (la table elle-même reste fermée).
//   GET  /api/reactions?n=6                      → { count }
//   POST /api/reactions { n, client, on }        → { count }
// « client » : identifiant aléatoire tiré par le navigateur (aucune donnée personnelle).
import type { APIRoute } from 'astro';

export const prerender = false;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const specimenOk = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 9999;

async function rpc(fn: string, args: object): Promise<number> {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw Object.assign(new Error('Réactions indisponibles.'), { status: 503 });
  const res = await fetch(`${url.replace(/\/$/, '')}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: key, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  if (!res.ok) throw Object.assign(new Error(`Supabase a répondu ${res.status}.`), { status: 502 });
  const v = await res.json();
  return typeof v === 'number' ? v : Number(v) || 0;
}

const fail = (e: unknown) => {
  const status = (e as { status?: number })?.status ?? 500;
  if (status >= 500 && status !== 503) console.error(e);
  return json(status, { error: (e as Error)?.message || 'Erreur inattendue.' });
};

export const GET: APIRoute = async ({ url }) => {
  const n = Number(url.searchParams.get('n'));
  if (!specimenOk(n)) return json(400, { error: 'Spécimen invalide.' });
  try { return json(200, { count: await rpc('reaction_count', { p_specimen: n }) }); }
  catch (e) { return fail(e); }
};

export const POST: APIRoute = async ({ request }) => {
  const body = await request.json().catch(() => null);
  if (!body || !specimenOk(body.n) || typeof body.client !== 'string' || !UUID.test(body.client) || typeof body.on !== 'boolean')
    return json(400, { error: 'Réaction invalide.' });
  try { return json(200, { count: await rpc('react', { p_specimen: body.n, p_client: body.client, p_on: body.on }) }); }
  catch (e) { return fail(e); }
};
