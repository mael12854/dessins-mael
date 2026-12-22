// Accès à Supabase depuis le serveur du site uniquement (clé secrète, jamais envoyée au navigateur).
// Projet « specimens » : table courrier + espace privé « courrier » pour les photos.
import { HttpError } from './github';

function cfg() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key) throw new HttpError(503, 'Supabase n’est pas encore branché sur le site.');
  return { url, key };
}
export const supabaseReady = () => !!((process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL) && (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY));

async function call(path: string, init: RequestInit & { prefer?: string } = {}) {
  const { url, key } = cfg();
  const headers: Record<string, string> = { apikey: key, Authorization: `Bearer ${key}`, ...(init.headers as Record<string, string>) };
  if (init.prefer) headers.Prefer = init.prefer;
  const res = await fetch(`${url}${path}`, { ...init, headers });
  if (res.status === 401 || res.status === 403) throw new HttpError(502, 'Supabase refuse la clé secrète (mauvais projet relié dans Vercel ?).');
  if (!res.ok) throw new HttpError(502, `Supabase a répondu ${res.status} : ${(await res.text()).slice(0, 200)}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

const json = (v: unknown) => ({ method: 'POST', body: JSON.stringify(v), headers: { 'Content-Type': 'application/json' } });

/** Table : lecture (filtres PostgREST), ajout, modification, suppression. */
export const db = {
  select: <T = any>(table: string, query: string) => call(`/rest/v1/${table}?${query}`) as Promise<T[]>,
  insert: <T = any>(table: string, row: object) => call(`/rest/v1/${table}`, { ...json(row), prefer: 'return=representation' }) as Promise<T[]>,
  update: <T = any>(table: string, filter: string, patch: object) =>
    call(`/rest/v1/${table}?${filter}`, { ...json(patch), method: 'PATCH', prefer: 'return=representation' }) as Promise<T[]>,
  /** Ajoute ou remplace (clé primaire). */
  upsert: (table: string, row: object) => call(`/rest/v1/${table}`, { ...json(row), prefer: 'resolution=merge-duplicates,return=minimal' }),
  remove: <T = any>(table: string, filter: string) => call(`/rest/v1/${table}?${filter}`, { method: 'DELETE', prefer: 'return=representation' }) as Promise<T[]>,
};

/** Fichiers d'un espace privé. */
export const storage = {
  upload: (bucket: string, path: string, data: Uint8Array, type: string, upsert = false) =>
    call(`/storage/v1/object/${bucket}/${path}`, { method: 'POST', body: data, headers: { 'Content-Type': type, 'x-upsert': String(upsert) } }),
  /** Copie un fichier à l'intérieur d'un espace. */
  copy: (bucket: string, from: string, to: string) => call('/storage/v1/object/copy', json({ bucketId: bucket, sourceKey: from, destinationKey: to })),
  /** Fichiers d'un dossier (un niveau). */
  list: (bucket: string, prefix: string, limit = 1000) =>
    call(`/storage/v1/object/list/${bucket}`, json({ prefix, limit, offset: 0 })) as Promise<{ name: string; id: string | null; created_at: string | null }[]>,
  /** Liens de lecture temporaires (secondes). */
  async signed(bucket: string, paths: string[], expiresIn = 3600): Promise<Record<string, string>> {
    if (!paths.length) return {};
    const { url } = cfg();
    const r: { path: string; signedURL: string | null }[] = await call(`/storage/v1/object/sign/${bucket}`, json({ expiresIn, paths }));
    return Object.fromEntries(r.filter((x) => x.signedURL).map((x) => [x.path, `${url}/storage/v1${x.signedURL}`]));
  },
  /** Adresse d'envoi signée (le navigateur y dépose le fichier directement, par PUT ; remplace s'il existe). */
  async uploadUrl(bucket: string, path: string): Promise<string> {
    const { url } = cfg();
    const r: { url: string } = await call(`/storage/v1/object/upload/sign/${bucket}/${path}`, { method: 'POST', headers: { 'x-upsert': 'true' } });
    return `${url}/storage/v1${r.url}`;
  },
  remove: (bucket: string, paths: string[]) =>
    paths.length ? call(`/storage/v1/object/${bucket}`, { method: 'DELETE', body: JSON.stringify({ prefixes: paths }), headers: { 'Content-Type': 'application/json' } }) : null,
};

export type Lettre = { id: string; prenom: string | null; message: string; image: string | null; created_at: string; published_at: string | null; status: string };

/** Lettres du courrier avec leurs liens de photo (temporaires, 1 h). */
export async function withImages(rows: Lettre[]) {
  const links = await storage.signed('courrier', rows.map((r) => r.image).filter((x): x is string => !!x));
  return rows.map((r) => ({ ...r, imageUrl: r.image ? links[r.image] ?? null : null }));
}
