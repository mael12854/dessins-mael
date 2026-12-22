// Spécimens rangés dans Supabase (table `specimens`, espace privé `specimens`) au lieu des dossiers GitHub.
// Le site reste statique : après chaque enregistrement, le serveur demande à Vercel de le reconstruire
// (VERCEL_DEPLOY_HOOK_URL), et scripts/pull-specimens.mjs recopie tout depuis Supabase avant le build.
import yaml from 'js-yaml';
import { HttpError, listDir, readText, commit } from './github';
import { db, storage, supabaseReady } from './supabase-server';

export const BUCKET = 'specimens';
export const TMP = '_tmp/';
export const MARKER = 'specimens/SUPABASE.md';

export type Row = { folder: string; n: number; data: any; updated_at?: string };

/** Les spécimens sont-ils dans Supabase ? (réglage `source` posé à la fin du passage) */
export async function supabaseMode(): Promise<boolean> {
  if (!supabaseReady()) return false;
  const r = await db.select<{ value: any }>('site_settings', 'key=eq.source&select=value');
  return r[0]?.value === 'supabase';
}

export const hookReady = () => /^https:\/\/api\.vercel\.com\/v1\/integrations\/deploy\//.test(process.env.VERCEL_DEPLOY_HOOK_URL ?? '');

/** Demande à Vercel de reconstruire le site (production). */
export async function rebuild(): Promise<boolean> {
  const url = process.env.VERCEL_DEPLOY_HOOK_URL;
  if (!url || !hookReady()) return false;
  const r = await fetch(url, { method: 'POST' }).catch(() => null);
  return !!r?.ok;
}

/** Type réel d'une image d'après ses premiers octets. */
export function sniff(b: Uint8Array): 'png' | 'jpg' | 'webp' | null {
  const s = (a: number, z: number) => String.fromCharCode(...b.slice(a, z));
  if (b.length > 8 && b[0] === 0x89 && s(1, 4) === 'PNG') return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length > 12 && s(0, 4) === 'RIFF' && s(8, 12) === 'WEBP') return 'webp';
  return null;
}
export const mime = (ext: string) => (ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg');

/** Dépose une image envoyée par l'admin dans _tmp/ ; renvoie son identifiant (40 caractères hexadécimaux). */
export async function stashImage(buf: Uint8Array): Promise<{ id: string; ext: string }> {
  const ext = sniff(buf);
  if (!ext) throw new HttpError(400, 'Ce fichier n’est pas une image PNG, JPEG ou WebP.');
  const id = [...crypto.getRandomValues(new Uint8Array(20))].map((x) => x.toString(16).padStart(2, '0')).join('');
  await storage.upload(BUCKET, `${TMP}${id}.${ext}`, buf, mime(ext));
  return { id, ext };
}

/** Efface les envois abandonnés (plus d'un jour). */
export async function cleanTmp() {
  const files = await storage.list(BUCKET, TMP.slice(0, -1), 200);
  const old = files.filter((f) => f.id && f.created_at && Date.now() - new Date(f.created_at).getTime() > 24 * 3600 * 1000);
  if (old.length) await storage.remove(BUCKET, old.map((f) => TMP + f.name));
  return old.length;
}

/** Tous les fichiers d'un spécimen. */
export async function folderFiles(folder: string): Promise<string[]> {
  return (await storage.list(BUCKET, folder)).filter((f) => f.id).map((f) => `${folder}/${f.name}`);
}

// — Passage GitHub → Supabase (copie, rien n'est effacé de GitHub) —

/** Recopie un spécimen du dépôt dans Supabase (peut être relancé sans risque). */
export async function migrateOne(folder: string) {
  const files = (await listDir(`specimens/${folder}`)).filter((f) => f.type === 'file');
  const md = files.find((f) => f.name === 'index.md');
  if (!md) throw new HttpError(404, `Pas de index.md dans ${folder}.`);
  const text = (await readText(`specimens/${folder}/index.md`)) ?? '';
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) throw new HttpError(400, `${folder} : en-tête illisible.`);
  const data = yaml.load(m[1]) as any;
  if (!data || !Number.isInteger(data.n)) throw new HttpError(400, `${folder} : numéro manquant.`);
  let bytes = 0;
  for (const f of files) {
    if (!/\.(png|jpe?g|webp)$/i.test(f.name)) continue;
    const buf = await readBlob(f.sha);
    const ext = sniff(buf);
    if (!ext) throw new HttpError(400, `${folder}/${f.name} n’est pas une image lisible.`);
    await storage.upload(BUCKET, `${folder}/${f.name}`, buf, mime(ext), true);
    bytes += buf.length;
  }
  await db.upsert('specimens', { folder, n: data.n, data, updated_at: new Date().toISOString() });
  return { folder, n: data.n, images: files.length - 1, bytes };
}

async function readBlob(sha: string): Promise<Uint8Array> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO || 'mael12854/dessins-mael';
  const r = await fetch(`${process.env.GITHUB_API || 'https://api.github.com'}/repos/${repo}/git/blobs/${sha}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.raw+json', 'User-Agent': 'specimens-admin', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  if (!r.ok) throw new HttpError(502, `GitHub a répondu ${r.status} pour une image.`);
  return new Uint8Array(await r.arrayBuffer());
}

/** Dossiers du dépôt et ceux déjà recopiés. */
export async function migrateStatus() {
  const github = (await listDir('specimens')).filter((e) => e.type === 'dir').map((e) => e.name);
  const rows = await db.select<{ folder: string }>('specimens', 'select=folder');
  return { github, copied: rows.map((r) => r.folder) };
}

/** Termine le passage : séries copiées, réglage `source`, puis un dernier commit (le repère du build). */
export async function migrateFinish(series: unknown) {
  if (!hookReady()) throw new HttpError(400, 'Ajoute d’abord VERCEL_DEPLOY_HOOK_URL dans Vercel (voir le README).');
  const { github, copied } = await migrateStatus();
  const missing = github.filter((f) => !copied.includes(f));
  if (missing.length) throw new HttpError(409, `Pas encore recopiés : ${missing.join(', ')}.`);
  await db.upsert('site_settings', { key: 'series', value: series, updated_at: new Date().toISOString() });
  await db.upsert('site_settings', { key: 'source', value: 'supabase', updated_at: new Date().toISOString() });
  const note = [
    '# Les spécimens sont dans Supabase',
    '',
    'Depuis ce commit, les spécimens publiés et les séries sont rangés dans Supabase (table `specimens`, espace privé `specimens`).',
    'Avant chaque build, `scripts/pull-specimens.mjs` remplace ce dossier par le contenu de Supabase.',
    'Les dossiers ci-contre sont la copie d’origine, gardée telle quelle.',
    '',
    'Pour revenir à GitHub : supprimer ce fichier et la ligne `source` de la table `site_settings`.',
    '',
  ].join('\n');
  return commit('Les spécimens passent dans Supabase', [{ path: MARKER, content: note }]);
}
