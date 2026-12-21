// Courrier des lecteurs (page /courrier).
//   GET  → lettres publiées (photo par lien temporaire)
//   POST → nouvelle lettre (formulaire : prénom facultatif, message, photo facultative) — en attente de validation
// Protections : champ piège invisible, envoi trop rapide refusé, plafond d'envois sur 10 minutes,
// photo vérifiée (vrai JPEG/PNG/WebP, 4 Mo max). Aucune adresse IP ni e-mail n'est gardé.
import type { APIRoute } from 'astro';
import { db, storage, withImages, type Lettre } from '../../lib/supabase-server';
import { HttpError } from '../../lib/github';

export const prerender = false;

const json = (status: number, body: unknown, cache = 'no-store') =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': cache } });
const fail = (e: unknown) => {
  if (e instanceof HttpError) return json(e.status, { error: e.message });
  console.error(e);
  return json(500, { error: 'Erreur inattendue.' });
};
const MAX_IMAGE = 4 * 1024 * 1024;
const RECENT_LIMIT = 30; // envois acceptés en 10 minutes, tous lecteurs confondus

function sniff(b: Uint8Array): 'jpg' | 'png' | 'webp' | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
  return null;
}
const clean = (v: FormDataEntryValue | null, max: number) =>
  typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max) : '';

export const GET: APIRoute = async () => {
  try {
    const rows = await db.select<Lettre>('courrier', 'select=id,prenom,message,image,created_at,published_at,status&status=eq.published&order=published_at.desc&limit=100');
    const list = (await withImages(rows)).map(({ id, prenom, message, imageUrl, published_at }) => ({ id, prenom, message, imageUrl, date: published_at }));
    return json(200, { lettres: list }); // jamais mis en cache : une lettre publiée apparaît tout de suite
  } catch (e) { return fail(e); }
};

export const POST: APIRoute = async ({ request }) => {
  try {
    const form = await request.formData().catch(() => null);
    if (!form) throw new HttpError(400, 'Formulaire illisible.');
    // Champ piège (invisible pour les humains) : on fait comme si tout allait bien.
    if (clean(form.get('site'), 200)) return json(200, { ok: true });
    const t = Number(form.get('t'));
    if (!Number.isFinite(t) || Date.now() - t < 3000) throw new HttpError(400, 'Envoi trop rapide : relis ta lettre et réessaie.');
    const message = clean(form.get('message'), 1500);
    const prenom = clean(form.get('prenom'), 40) || null;
    if (message.length < 2) throw new HttpError(400, 'Écris au moins quelques mots.');
    if (form.get('accord') !== 'oui') throw new HttpError(400, 'Coche la case pour accepter que ta lettre puisse être publiée.');

    const since = new Date(Date.now() - 10 * 60_000).toISOString();
    const recent = await db.select('courrier', `select=id&created_at=gte.${encodeURIComponent(since)}&limit=${RECENT_LIMIT}`);
    if (recent.length >= RECENT_LIMIT) throw new HttpError(429, 'Beaucoup de courrier en ce moment : réessaie dans quelques minutes.');

    let image: string | null = null;
    const photo = form.get('photo');
    if (photo instanceof File && photo.size > 0) {
      if (photo.size > MAX_IMAGE) throw new HttpError(400, 'Photo trop lourde (4 Mo au maximum).');
      const bytes = new Uint8Array(await photo.arrayBuffer());
      const ext = sniff(bytes);
      if (!ext) throw new HttpError(400, 'La photo doit être en JPEG, PNG ou WebP.');
      image = `${crypto.randomUUID()}.${ext}`;
      await storage.upload('courrier', image, bytes, ext === 'jpg' ? 'image/jpeg' : `image/${ext}`);
    }
    try { await db.insert('courrier', { prenom, message, image }); }
    catch (e) { if (image) await storage.remove('courrier', [image]).catch(() => {}); throw e; }
    return json(200, { ok: true });
  } catch (e) { return fail(e); }
};
