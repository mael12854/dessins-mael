import type { APIRoute } from 'astro';
import { commit, createBlob, listDir, readText, HttpError, type Change } from '../../lib/github';
import { codeOk } from '../../lib/auth';
import { blobAuth, blobEnabled, blobMode, cleanOldUploads, takeUpload } from '../../lib/blob-store';
import seriesData from '../../data/series.json';
import { db, storage, withImages, supabaseReady, type Lettre } from '../../lib/supabase-server';
import { BUCKET, TMP, cleanTmp, folderFiles, hookReady, migrateFinish, migrateOne, migrateStatus, rebuild, stashImage, supabaseMode, type Row } from '../../lib/specimen-store';

export const prerender = false;

const SPEC_DIR = 'specimens';
const IMG_KEYS = ['planche', 'espece', 'signature'] as const;
type ImgKey = (typeof IMG_KEYS)[number];
const MAX_PAGES = 30; // planche + 29 pages suivantes
const PAGE_RE = /^page-(\d+)\.(jpg|png|webp)$/;
const MAX_BLOB = 4_200_000; // base64, ~3,1 Mo d'image (limite d'une requête Vercel : 4,5 Mo)

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });


const pad = (n: number) => String(n).padStart(3, '0');
const slug = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[’']/g, '-').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
const q = (s: string) => JSON.stringify(s); // chaîne YAML entre guillemets
const str = (v: unknown, max = 600) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, max) : '');
const folderOk = (f: unknown): f is string => typeof f === 'string' && /^[a-z0-9-]+$/.test(f);
const blobOk = (b: unknown): b is string => typeof b === 'string' && /^[0-9a-f]{40}$/.test(b);
const extOk = (e: unknown): e is string => typeof e === 'string' && /^(jpg|png|webp)$/.test(e);

/** Lien Flickr facultatif : « flickr.com/photos/… » accepté sans https ; seuls flickr.com et flic.kr. */
function flickrUrl(v: unknown): string {
  const raw = typeof v === 'string' ? v.trim() : '';
  if (!raw) return '';
  let u: URL;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { throw new HttpError(400, `Lien Flickr invalide : ${raw.slice(0, 80)}`); }
  if (!/^((www|m)\.)?flickr\.com$|^flic\.kr$/i.test(u.hostname) || raw.length > 300) throw new HttpError(400, `Ce n’est pas un lien Flickr : ${raw.slice(0, 80)}`);
  u.protocol = 'https:';
  return u.toString();
}

interface ImgIn { blob?: string; ext?: string; remove?: boolean }

function buildMarkdown(d: any, img: Record<ImgKey, string | null>, pages: { name: string; flickr: string }[] = []): string {
  const L = ['---', `n: ${d.n}`, `series: ${d.series}`, `tech: ${d.tech}`, `title: ${q(d.title)}`];
  if (d.latin) L.push(`latin: ${q(d.latin)}`);
  L.push(`date: ${q(d.date)}`, `lieu: ${q(d.lieu)}`);
  if (img.planche) L.push(`image: ./${img.planche}`);
  if (img.planche && d.alt) L.push(`alt: ${q(d.alt)}`);
  if (img.planche && d.flickr) L.push(`flickr: ${q(d.flickr)}`);
  if (pages.length) {
    L.push('pages:');
    for (const p of pages) {
      L.push(`  - image: ./${p.name}`);
      if (p.flickr) L.push(`    flickr: ${q(p.flickr)}`);
    }
  }
  if (d.texte) L.push(`texte: ${q(d.texte)}`);
  if (img.signature) L.push(`signature: ./${img.signature}`);
  if (d.pending) L.push('pending: true');
  if (d.fiche) {
    const f = d.fiche;
    L.push('fiche:');
    if (img.espece) L.push(`  image: ./${img.espece}`);
    if (img.espece && f.alt) L.push(`  alt: ${q(f.alt)}`);
    if (img.espece && f.flickr) L.push(`  flickr: ${q(f.flickr)}`);
    L.push(`  habitat: ${q(f.habitat)}`, `  cri: ${q(f.cri)}`, `  rush: ${q(f.rush)}`, `  crush: ${q(f.crush)}`);
    if (f.annotations.length) {
      L.push('  annotations:');
      for (const a of f.annotations) L.push(`    - { text: ${q(a.text)}, x: ${a.x}, y: ${a.y} }`);
    }
  }
  L.push('---', '');
  return L.join('\n');
}

function validate(raw: any) {
  const d: any = {
    n: Number(raw?.n),
    series: typeof raw?.series === 'string' && /^[a-z0-9-]{1,40}$/.test(raw.series) ? raw.series : '',
    tech: ['feutre', 'numerique', 'mixte'].includes(raw?.tech) ? raw.tech : 'feutre',
    title: str(raw?.title, 120),
    latin: str(raw?.latin, 120),
    date: str(raw?.date, 10),
    lieu: str(raw?.lieu, 120),
    alt: str(raw?.alt, 400),
    texte: str(raw?.texte, 4000),
    flickr: flickrUrl(raw?.flickr),
    pending: !!raw?.pending,
  };
  if (!d.series) throw new HttpError(400, 'Série invalide.');
  if (!Number.isInteger(d.n) || d.n < 1 || d.n > 9999) throw new HttpError(400, 'Numéro invalide.');
  if (!d.title) throw new HttpError(400, 'Le titre est obligatoire.');
  if (!d.lieu) throw new HttpError(400, 'Le lieu est obligatoire.');
  if (d.pending && !d.date) d.date = '—';
  if (!/^(\d{2}\.\d{2}\.\d{4}|—)$/.test(d.date)) throw new HttpError(400, 'Date invalide (JJ.MM.AAAA).');
  if (raw?.fiche) {
    const f = raw.fiche;
    d.fiche = {
      alt: str(f.alt, 400),
      flickr: flickrUrl(f.flickr),
      habitat: str(f.habitat), cri: str(f.cri), rush: str(f.rush), crush: str(f.crush),
      annotations: (Array.isArray(f.annotations) ? f.annotations : [])
        .slice(0, 4)
        .map((a: any) => ({ text: str(a?.text, 60), x: Math.round(Math.min(100, Math.max(0, Number(a?.x) || 0))), y: Math.round(Math.min(100, Math.max(0, Number(a?.y) || 0))) }))
        .filter((a: any) => a.text),
    };
    for (const k of ['habitat', 'cri', 'rush', 'crush']) if (!d.fiche[k]) throw new HttpError(400, `Fiche espèce : la rubrique « ${k} » est vide.`);
  }
  return d;
}

async function save(body: any) {
  const d = validate(body.data);
  const original = body.original;
  if (original !== undefined && original !== null && !folderOk(original)) throw new HttpError(400, 'Dossier invalide.');

  const all = await listDir(SPEC_DIR);
  const dirs = all.filter((e) => e.type === 'dir');
  const taken = dirs.find((e) => e.name.startsWith(pad(d.n) + '-') && e.name !== original);
  if (taken) throw new HttpError(409, `Le numéro ${d.n} est déjà utilisé (${taken.name}).`);

  const folder = original || `${pad(d.n)}-${slug(d.title) || 'specimen'}`;
  const existing = original ? await listDir(`${SPEC_DIR}/${folder}`) : [];
  if (original && !existing.length) throw new HttpError(404, 'Ce spécimen n’existe plus.');

  const changes: Change[] = [];
  const img = {} as Record<ImgKey, string | null>;
  const imgs: Record<string, ImgIn> = body.images || {};
  for (const k of IMG_KEYS) {
    const cur = existing.find((e) => e.type === 'file' && e.name.startsWith(k + '.'));
    // Sans fiche, le dessin de l'espèce est retiré.
    const inc: ImgIn = k === 'espece' && !d.fiche ? { remove: true } : imgs[k] || {};
    if (inc.blob) {
      if (!blobOk(inc.blob) || !extOk(inc.ext)) throw new HttpError(400, 'Image invalide.');
      const name = `${k}.${inc.ext}`;
      if (cur && cur.name !== name) changes.push({ path: cur.path, delete: true });
      changes.push({ path: `${SPEC_DIR}/${folder}/${name}`, blob: inc.blob });
      img[k] = name;
    } else if (inc.remove && cur) {
      changes.push({ path: cur.path, delete: true });
      img[k] = null;
    } else {
      img[k] = cur ? cur.name : null;
    }
  }

  // Pages suivantes (dessin à plusieurs pages) : liste complète, dans l'ordre.
  //   { keep: i } garde la i-ème page actuelle ; { blob, ext } en ajoute une nouvelle.
  const curPages = existing
    .filter((e) => e.type === 'file' && PAGE_RE.test(e.name))
    .sort((a, b) => Number(a.name.match(PAGE_RE)![1]) - Number(b.name.match(PAGE_RE)![1]));
  // Sans liste envoyée, les pages restent telles quelles (leurs liens Flickr sont relus dans index.md).
  const oldMd = original && !Array.isArray(body.pages) ? (await readText(`${SPEC_DIR}/${folder}/index.md`)) ?? '' : '';
  const oldFlickr = (name: string) => {
    const lines = oldMd.split('\n');
    const k = lines.findIndex((l) => l.trim() === `- image: ./${name}`);
    return k >= 0 ? lines[k + 1]?.match(/^\s+flickr: "(.+)"$/)?.[1] ?? '' : '';
  };
  let pages = curPages.map((e) => ({ name: e.name, flickr: oldFlickr(e.name) }));
  if (Array.isArray(body.pages)) {
    if (body.pages.length > MAX_PAGES - 1) throw new HttpError(400, `${MAX_PAGES} pages au maximum.`);
    const next: { name: string; flickr: string }[] = [];
    body.pages.forEach((p: any, i: number) => {
      if (p?.blob !== undefined) {
        if (!blobOk(p.blob) || !extOk(p.ext)) throw new HttpError(400, 'Page invalide.');
        const name = `page-${i + 2}.${p.ext}`;
        changes.push({ path: `${SPEC_DIR}/${folder}/${name}`, blob: p.blob });
        next.push({ name, flickr: flickrUrl(p.flickr) });
      } else {
        const cur = Number.isInteger(p?.keep) ? curPages[p.keep] : undefined;
        if (!cur) throw new HttpError(400, 'Page introuvable : recharge l’admin.');
        const name = `page-${i + 2}.${cur.name.match(PAGE_RE)![2]}`;
        if (name !== cur.name) changes.push({ path: `${SPEC_DIR}/${folder}/${name}`, blob: cur.sha });
        next.push({ name, flickr: flickrUrl(p.flickr) });
      }
    });
    for (const e of curPages) if (!next.some((n) => n.name === e.name)) changes.push({ path: e.path, delete: true });
    pages = next;
  }

  const unique = [...changes];
  unique.push({ path: `${SPEC_DIR}/${folder}/index.md`, content: buildMarkdown(d, img, pages) });
  const verb = original ? 'modifie' : 'ajoute';
  const sha = await commit(`Admin : ${verb} le spécimen n°${d.n} — ${d.title}`, unique);
  return { ok: true, folder, commit: sha };
}

// — Spécimens dans Supabase (après le passage) —
/** Données du spécimen au format de l'en-tête (images : « ./nom.ext »). */
function buildData(d: any, img: Record<ImgKey, string | null>, pages: { name: string; flickr: string }[]) {
  const o: any = { n: d.n, series: d.series, tech: d.tech, title: d.title };
  if (d.latin) o.latin = d.latin;
  o.date = d.date; o.lieu = d.lieu;
  if (img.planche) { o.image = `./${img.planche}`; if (d.alt) o.alt = d.alt; if (d.flickr) o.flickr = d.flickr; }
  if (pages.length) o.pages = pages.map((p) => (p.flickr ? { image: `./${p.name}`, flickr: p.flickr } : { image: `./${p.name}` }));
  if (d.texte) o.texte = d.texte;
  if (img.signature) o.signature = `./${img.signature}`;
  if (d.pending) o.pending = true;
  if (d.fiche) {
    const f = d.fiche;
    o.fiche = {} as any;
    if (img.espece) { o.fiche.image = `./${img.espece}`; if (f.alt) o.fiche.alt = f.alt; if (f.flickr) o.fiche.flickr = f.flickr; }
    Object.assign(o.fiche, { habitat: f.habitat, cri: f.cri, rush: f.rush, crush: f.crush, annotations: f.annotations });
  }
  return o;
}
const bare = (p?: string) => (typeof p === 'string' ? p.replace(/^\.\//, '') : null);

async function saveSb(body: any) {
  const d = validate(body.data);
  const original = body.original;
  if (original !== undefined && original !== null && !folderOk(original)) throw new HttpError(400, 'Dossier invalide.');
  const rows = await db.select<Row>('specimens', 'select=folder,n,data');
  const taken = rows.find((r) => r.n === d.n && r.folder !== original);
  if (taken) throw new HttpError(409, `Le numéro ${d.n} est déjà utilisé (${taken.folder}).`);
  const cur = original ? rows.find((r) => r.folder === original) : undefined;
  if (original && !cur) throw new HttpError(404, 'Ce spécimen n’existe plus.');
  let folder = original || `${pad(d.n)}-${slug(d.title) || 'specimen'}`;
  if (!original && rows.some((r) => r.folder === folder)) folder = `${folder.slice(0, 70)}-${Date.now().toString(36)}`;
  const old = cur?.data ?? {};

  const copies: [string, string][] = []; // [_tmp/…, dossier/nom]
  const drop: string[] = [];
  const fresh = (k: string, b: string, ext: string) => {
    const name = `${k}-${b.slice(0, 10)}.${ext}`;
    copies.push([`${TMP}${b}.${ext}`, `${folder}/${name}`]);
    return name;
  };
  const curName: Record<ImgKey, string | null> = { planche: bare(old.image), signature: bare(old.signature), espece: bare(old.fiche?.image) };
  const img = {} as Record<ImgKey, string | null>;
  const imgs: Record<string, ImgIn> = body.images || {};
  for (const k of IMG_KEYS) {
    const inc: ImgIn = k === 'espece' && !d.fiche ? { remove: true } : imgs[k] || {};
    if (inc.blob) {
      if (!blobOk(inc.blob) || !extOk(inc.ext)) throw new HttpError(400, 'Image invalide.');
      img[k] = fresh(k, inc.blob, inc.ext);
      if (curName[k]) drop.push(`${folder}/${curName[k]}`);
    } else if (inc.remove) {
      img[k] = null;
      if (curName[k]) drop.push(`${folder}/${curName[k]}`);
    } else img[k] = curName[k];
  }

  const curPages: { name: string; flickr: string }[] = (Array.isArray(old.pages) ? old.pages : []).map((p: any) => ({ name: bare(p.image)!, flickr: p.flickr ?? '' }));
  let pages = curPages;
  if (Array.isArray(body.pages)) {
    if (body.pages.length > MAX_PAGES - 1) throw new HttpError(400, `${MAX_PAGES} pages au maximum.`);
    pages = body.pages.map((p: any) => {
      if (p?.blob !== undefined) {
        if (!blobOk(p.blob) || !extOk(p.ext)) throw new HttpError(400, 'Page invalide.');
        return { name: fresh('page', p.blob, p.ext), flickr: flickrUrl(p.flickr) };
      }
      const c = Number.isInteger(p?.keep) ? curPages[p.keep] : undefined;
      if (!c) throw new HttpError(400, 'Page introuvable : recharge l’admin.');
      return { name: c.name, flickr: flickrUrl(p.flickr) };
    });
    for (const c of curPages) if (!pages.some((p) => p.name === c.name)) drop.push(`${folder}/${c.name}`);
  }

  for (const [from, to] of copies) {
    try { await storage.copy(BUCKET, from, to); }
    catch { throw new HttpError(400, 'Une image envoyée est introuvable (envoi trop ancien ?) : choisis-la de nouveau.'); }
  }
  const data = buildData(d, img, pages);
  await db.upsert('specimens', { folder, n: d.n, data, updated_at: new Date().toISOString() });
  await storage.remove(BUCKET, [...drop, ...copies.map(([from]) => from)]).catch(() => {});
  return { ok: true, folder, rebuild: await rebuild() };
}

async function removeSb(body: any) {
  if (!folderOk(body.folder)) throw new HttpError(400, 'Dossier invalide.');
  const r = await db.remove('specimens', `folder=eq.${body.folder}`);
  if (!r.length) throw new HttpError(404, 'Ce spécimen n’existe plus.');
  await storage.remove(BUCKET, await folderFiles(body.folder)).catch(() => {});
  return { ok: true, rebuild: await rebuild() };
}

function checkSeries(body: any) {
  const raw = Array.isArray(body.series) ? body.series : [];
  if (!raw.length || raw.length > 30) throw new HttpError(400, 'Liste de séries invalide.');
  const list = raw.map((x: any) => ({ id: String(x?.id ?? ''), label: str(x?.label, 60), fiche: !!x?.fiche }));
  const ids = new Set<string>();
  for (const x of list) {
    if (!/^[a-z0-9-]{1,40}$/.test(x.id) || ids.has(x.id)) throw new HttpError(400, `Identifiant de série invalide : ${x.id}`);
    if (!x.label) throw new HttpError(400, 'Chaque série doit avoir un nom.');
    ids.add(x.id);
  }
  return { list, ids };
}

async function saveSeriesSb(body: any) {
  const { list, ids } = checkSeries(body);
  const rows = await db.select<Row>('specimens', 'select=folder,data');
  const used = rows.find((r) => !ids.has(r.data?.series));
  if (used) throw new HttpError(409, `La série « ${used.data?.series} » contient encore le spécimen ${used.folder}.`);
  await db.upsert('site_settings', { key: 'series', value: list, updated_at: new Date().toISOString() });
  return { ok: true, rebuild: await rebuild() };
}

// — Courrier des lecteurs : lecture, publication, refus, suppression —
const idOk = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/.test(v);
async function courrierList() {
  const rows = await db.select<Lettre>('courrier', 'select=*&order=created_at.desc&limit=200');
  return { ok: true, lettres: await withImages(rows) };
}
async function courrierStatus(body: any) {
  if (!idOk(body.id) || !['pending', 'published', 'rejected'].includes(body.status)) throw new HttpError(400, 'Demande invalide.');
  const r = await db.update('courrier', `id=eq.${body.id}`, { status: body.status, published_at: body.status === 'published' ? new Date().toISOString() : null });
  if (!r.length) throw new HttpError(404, 'Cette lettre n’existe plus.');
  return { ok: true };
}
async function courrierDelete(body: any) {
  if (!idOk(body.id)) throw new HttpError(400, 'Demande invalide.');
  const r = await db.remove<Lettre>('courrier', `id=eq.${body.id}`);
  const img = r[0]?.image;
  if (img) await storage.remove('courrier', [img]);
  return { ok: true };
}

async function saveSeries(body: any) {
  const { list, ids } = checkSeries(body);
  // Une série encore utilisée par un spécimen ne peut pas disparaître.
  const current: { id: string }[] = JSON.parse((await readText('src/data/series.json')) ?? JSON.stringify(seriesData));
  const removed = current.map((x) => x.id).filter((id) => !ids.has(id));
  if (removed.length) {
    const dirs = (await listDir(SPEC_DIR)).filter((e) => e.type === 'dir');
    for (const dir of dirs) {
      const md = await readText(`${SPEC_DIR}/${dir.name}/index.md`);
      const used = md?.match(/^series:\s*"?([a-z0-9-]+)"?\s*$/m)?.[1];
      if (used && removed.includes(used)) throw new HttpError(409, `La série « ${used} » contient encore le spécimen ${dir.name}.`);
    }
  }
  const sha = await commit('Admin : met à jour les séries', [{ path: 'src/data/series.json', content: JSON.stringify(list, null, 2) + '\n' }]);
  return { ok: true, commit: sha };
}

async function remove(body: any) {
  if (!folderOk(body.folder)) throw new HttpError(400, 'Dossier invalide.');
  const files = await listDir(`${SPEC_DIR}/${body.folder}`);
  if (!files.length) throw new HttpError(404, 'Ce spécimen n’existe plus.');
  const changes: Change[] = files.filter((f) => f.type === 'file').map((f) => ({ path: f.path, delete: true }));
  const sha = await commit(`Admin : supprime le spécimen ${body.folder}`, changes);
  return { ok: true, commit: sha };
}

export const POST: APIRoute = async ({ request }) => {
  try {
    if (!codeOk(request.headers.get('x-admin-code'))) {
      await new Promise((r) => setTimeout(r, 800)); // freine les essais au hasard
      return json(401, { error: 'Code d’accès incorrect.' });
    }
    const body = await request.json().catch(() => null);
    if (!body) return json(400, { error: 'Requête invalide.' });
    // Où sont les spécimens ? Si Supabase ne répond pas, on n'enregistre rien (sauf la connexion, qui reste possible).
    const sb = ['login', 'blob', 'blob-from-store', 'save', 'series', 'delete'].includes(body.action)
      && (await supabaseMode().catch((e) => { if (body.action === 'login') return null; throw e; }));
    switch (body.action) {
      case 'login':
        cleanOldUploads(blobAuth(request)).catch(() => {}); // ménage des envois abandonnés, sans faire attendre
        if (sb) cleanTmp().catch(() => {});
        return json(200, {
          ok: true, github: sb || !!process.env.GITHUB_TOKEN, bigUploads: blobEnabled(), blobMode: blobMode(), courrier: supabaseReady(),
          store: sb ? 'supabase' : 'github', canMigrate: sb === false && supabaseReady() && !!process.env.GITHUB_TOKEN, hook: hookReady(),
        });
      case 'blob-from-store': {
        // Grande image déposée par le navigateur dans Vercel Blob : on la range dans GitHub (ou Supabase).
        const { base64, ext, size } = await takeUpload(body.url, blobAuth(request));
        if (sb) return json(200, { sha: (await stashImage(Buffer.from(base64, 'base64'))).id, ext, size });
        return json(200, { sha: await createBlob(base64), ext, size });
      }
      case 'blob': {
        if (typeof body.base64 !== 'string' || body.base64.length > MAX_BLOB || !/^[A-Za-z0-9+/=]+$/.test(body.base64))
          return json(400, { error: 'Image trop lourde ou invalide.' });
        if (sb) return json(200, { sha: (await stashImage(Buffer.from(body.base64, 'base64'))).id });
        return json(200, { sha: await createBlob(body.base64) });
      }
      case 'save':
        return json(200, sb ? await saveSb(body) : await save(body));
      case 'series':
        return json(200, sb ? await saveSeriesSb(body) : await saveSeries(body));
      case 'courrier-list':
        return json(200, await courrierList());
      case 'courrier-status':
        return json(200, await courrierStatus(body));
      case 'courrier-delete':
        return json(200, await courrierDelete(body));
      case 'delete':
        return json(200, sb ? await removeSb(body) : await remove(body));
      // Passage GitHub → Supabase, un spécimen à la fois (rien n'est effacé de GitHub).
      case 'migrate-status':
        return json(200, { ok: true, ...(await migrateStatus()), hook: hookReady(), done: await supabaseMode() });
      case 'migrate-one':
        if (!folderOk(body.folder)) return json(400, { error: 'Dossier invalide.' });
        return json(200, { ok: true, ...(await migrateOne(body.folder)) });
      case 'migrate-finish': {
        if (await supabaseMode()) return json(200, { ok: true, already: true });
        const current = JSON.parse((await readText('src/data/series.json')) ?? JSON.stringify(seriesData));
        return json(200, { ok: true, commit: await migrateFinish(current) });
      }
      default:
        return json(400, { error: 'Action inconnue.' });
    }
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.message });
    console.error(e);
    return json(500, { error: 'Erreur inattendue.' });
  }
};
