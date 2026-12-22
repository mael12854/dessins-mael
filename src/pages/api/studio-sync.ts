// Synchronisation des brouillons du Studio entre appareils (Supabase, projet « specimens »).
// Réservé à l'admin (code d'accès à chaque appel) ; la clé secrète reste sur le serveur.
// Les fichiers lourds (original de chaque brouillon, images posées) vont directement du navigateur
// à l'espace privé « studio » par des adresses d'envoi signées, valables quelques minutes.
//   list                         → brouillons (id, date, supprimé, original envoyé) + images déjà envoyées
//   get { ids }                  → contenus
//   put { id, record, updatedAt } → enregistre si plus récent que la version du serveur
//   delete { id, updatedAt }     → marque supprimé (les autres appareils l'effacent aussi)
//   upload { kind, key }         → adresse d'envoi signée (original | asset)
//   uploaded { kind, key }       → note que le fichier est arrivé
//   download { files: [{kind,key}] } → liens de lecture temporaires
import type { APIRoute } from 'astro';
import { codeOk } from '../../lib/auth';
import { HttpError } from '../../lib/github';
import { db, storage } from '../../lib/supabase-server';

export const prerender = false;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const ID = /^[a-z0-9]{4,40}$/;
const idOk = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
const kindOk = (v: unknown): v is 'original' | 'asset' => v === 'original' || v === 'asset';
const pathOf = (kind: 'original' | 'asset', key: string) => `${kind === 'original' ? 'originals' : 'assets'}/${key}`;
const MAX_RECORD = 3_500_000; // caractères (limite d'une requête Vercel : 4,5 Mo)

type Row = { id: string; updated_at: number; deleted: boolean; has_original: boolean; record?: unknown };

async function current(id: string) {
  return (await db.select<Row>('studio_drafts', `select=id,updated_at,deleted,has_original&id=eq.${id}`))[0];
}
async function upsert(row: Partial<Row> & { id: string }) {
  return db.upsert('studio_drafts', row);
}

export const POST: APIRoute = async ({ request }) => {
  try {
    if (!codeOk(request.headers.get('x-admin-code'))) {
      await new Promise((r) => setTimeout(r, 800));
      return json(401, { error: 'Code d’accès incorrect.' });
    }
    const raw = await request.text();
    if (raw.length > MAX_RECORD + 2000) throw new HttpError(413, 'Brouillon trop lourd pour la synchronisation.');
    const body = JSON.parse(raw || '{}');
    switch (body.op) {
      case 'list': {
        const drafts = await db.select<Row>('studio_drafts', 'select=id,updated_at,deleted,has_original&limit=2000');
        const assets = await db.select<{ key: string }>('studio_assets', 'select=key&limit=10000');
        return json(200, { drafts, assets: assets.map((a) => a.key) });
      }
      case 'get': {
        const ids: string[] = (Array.isArray(body.ids) ? body.ids : []).filter(idOk).slice(0, 50);
        if (!ids.length) return json(200, { records: [] });
        const rows = await db.select<Row>('studio_drafts', `select=id,record,updated_at&id=in.(${ids.join(',')})`);
        return json(200, { records: rows });
      }
      case 'put': {
        if (!idOk(body.id) || !Number.isFinite(body.updatedAt) || typeof body.record !== 'object' || !body.record) throw new HttpError(400, 'Brouillon invalide.');
        if (body.record.id !== body.id) throw new HttpError(400, 'Brouillon invalide.');
        const cur = await current(body.id);
        if (cur && cur.updated_at > body.updatedAt) return json(200, { ok: false, stale: true, updatedAt: cur.updated_at });
        await upsert({ id: body.id, record: body.record, updated_at: Math.round(body.updatedAt), deleted: false, has_original: cur?.has_original ?? false });
        return json(200, { ok: true });
      }
      case 'delete': {
        if (!idOk(body.id) || !Number.isFinite(body.updatedAt)) throw new HttpError(400, 'Demande invalide.');
        const cur = await current(body.id);
        if (cur && cur.updated_at > body.updatedAt && !cur.deleted) return json(200, { ok: false, stale: true });
        await upsert({ id: body.id, record: {}, updated_at: Math.round(body.updatedAt), deleted: true, has_original: false });
        await storage.remove('studio', [pathOf('original', body.id)]).catch(() => {});
        return json(200, { ok: true });
      }
      case 'upload': {
        if (!kindOk(body.kind) || !idOk(body.key)) throw new HttpError(400, 'Demande invalide.');
        return json(200, { url: await storage.uploadUrl('studio', pathOf(body.kind, body.key)) });
      }
      case 'uploaded': {
        if (!kindOk(body.kind) || !idOk(body.key)) throw new HttpError(400, 'Demande invalide.');
        if (body.kind === 'asset') await db.upsert('studio_assets', { key: body.key });
        else {
          const cur = await current(body.key);
          if (cur) await db.update('studio_drafts', `id=eq.${body.key}`, { has_original: true });
        }
        return json(200, { ok: true });
      }
      case 'download': {
        const files: { kind: unknown; key: unknown }[] = Array.isArray(body.files) ? body.files.slice(0, 100) : [];
        const paths = files.filter((f) => kindOk(f.kind) && idOk(f.key)).map((f) => pathOf(f.kind as 'original' | 'asset', f.key as string));
        return json(200, { urls: await storage.signed('studio', paths, 600) });
      }
      default:
        throw new HttpError(400, 'Opération inconnue.');
    }
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.message });
    if (e instanceof SyntaxError) return json(400, { error: 'Requête invalide.' });
    console.error(e);
    return json(500, { error: 'Erreur inattendue.' });
  }
};
