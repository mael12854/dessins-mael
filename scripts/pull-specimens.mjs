// Avant le build : si les spécimens sont passés dans Supabase (repère specimens/SUPABASE.md),
// remplace les dossiers specimens/ et src/data/series.json par le contenu de Supabase.
// Sans repère : rien à faire, le site se construit avec les fichiers du dépôt.
// Avec repère mais sans accès à Supabase : le build s'arrête (le site en ligne reste tel quel,
// plutôt que de republier une vieille version des spécimens).
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const DIR = join(ROOT, 'specimens');
const MARKER = join(DIR, 'SUPABASE.md');
const BUCKET = 'specimens';

if (!existsSync(MARKER)) {
  console.log('[spécimens] fichiers du dépôt (pas encore passés dans Supabase).');
  process.exit(0);
}

const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '');
const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
if (!url || !key) {
  if (process.env.VERCEL_ENV === 'production') fail('SUPABASE_URL ou SUPABASE_SECRET_KEY manquant.');
  // En local ou en prévisualisation sans clé : copie d'origine du dépôt.
  console.warn('[spécimens] pas de clé Supabase ici : construit avec la copie d’origine du dépôt.');
  process.exit(0);
}

function fail(msg) {
  console.error(`[spécimens] ${msg}`);
  process.exit(1);
}

const headers = { apikey: key, Authorization: `Bearer ${key}` };
async function get(path, binary = false) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`${url}${path}`, { headers }).catch((e) => ({ ok: false, status: e.message }));
    if (r.ok) return binary ? Buffer.from(await r.arrayBuffer()) : r.json();
    if (i === 2) fail(`Supabase a répondu ${r.status} pour ${path.split('?')[0]}`);
    await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
  }
}

const safe = (s) => typeof s === 'string' && /^[a-z0-9-]{1,80}$/.test(s);
const safeFile = (s) => typeof s === 'string' && /^[a-z0-9._-]{1,100}\.(png|jpe?g|webp)$/i.test(s);

const rows = await get('/rest/v1/specimens?select=folder,n,data&order=n');
const settings = await get('/rest/v1/site_settings?select=key,value');
const series = settings.find((s) => s.key === 'series')?.value;
if (!Array.isArray(series) || !series.length) fail('séries absentes de site_settings.');

// Images citées par chaque spécimen.
const files = (d) => {
  const out = [d.image, d.signature, d.fiche?.image, ...(d.pages ?? []).map((p) => p.image)];
  return out.filter(Boolean).map((p) => String(p).replace(/^\.\//, ''));
};

// Tout est téléchargé avant d'effacer quoi que ce soit.
const ready = [];
for (const r of rows) {
  if (!safe(r.folder)) fail(`dossier refusé : ${r.folder}`);
  const imgs = [];
  for (const f of files(r.data)) {
    if (!safeFile(f)) fail(`${r.folder} : nom d’image refusé (${f}).`);
    imgs.push([f, await get(`/storage/v1/object/authenticated/${BUCKET}/${r.folder}/${encodeURIComponent(f)}`, true)]);
  }
  ready.push({ ...r, imgs });
}

for (const e of await readdir(DIR, { withFileTypes: true })) if (e.isDirectory()) await rm(join(DIR, e.name), { recursive: true });
for (const r of ready) {
  const dir = join(DIR, r.folder);
  await mkdir(dir, { recursive: true });
  // JSON est du YAML valide : l'en-tête est relu tel quel par Astro.
  await writeFile(join(dir, 'index.md'), `---\n${JSON.stringify(r.data, null, 2)}\n---\n`);
  for (const [f, buf] of r.imgs) await writeFile(join(dir, f), buf);
}
await writeFile(join(ROOT, 'src/data/series.json'), JSON.stringify(series, null, 2) + '\n');
// Le cache de contenu d'Astro (gardé d'un build à l'autre par Vercel) est jeté : il est relu depuis les fichiers
// ci-dessus, et un spécimen supprimé ne peut pas y survivre. Le cache des images, lui, est gardé.
for (const f of ['node_modules/.astro/data-store.json', '.astro/data-store.json']) await rm(join(ROOT, f), { force: true });
console.log(`[spécimens] ${ready.length} spécimens recopiés depuis Supabase (${ready.reduce((a, r) => a + r.imgs.length, 0)} images).`);
