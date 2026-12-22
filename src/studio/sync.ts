// Synchronisation des brouillons du Studio entre tes appareils (via /api/studio-sync et Supabase).
// Règle simple : pour chaque brouillon, la version la plus récente gagne. Les fichiers d'origine et
// les images posées ne changent jamais : ils ne sont envoyés (ou récupérés) qu'une fois.
// Hors connexion, tout reste sur l'appareil ; l'envoi se fait à la prochaine synchronisation.
import {
  clearPendingDelete, deleteProject, getAsset, getOriginal, listProjects, pendingDeletes, putAsset, putOriginal, putProject,
  type ProjectRecord,
} from '../lib/studio-db';

type Remote = { id: string; updated_at: number; deleted: boolean; has_original: boolean };
export type SyncState = { state: 'idle' | 'busy' | 'ok' | 'offline' | 'error'; at?: number; message?: string };

interface Opts {
  code: () => string;
  /** Brouillon ouvert dans l'éditeur : jamais remplacé pendant qu'on le retouche. */
  openId: () => string | null;
  onStatus: (s: SyncState) => void;
  /** Des brouillons sont arrivés ou ont disparu (rafraîchir l'écran des brouillons). */
  onChange: () => void;
}

const imageAssets = (r: ProjectRecord) =>
  [...new Set((((r.doc as any)?.items ?? []) as any[]).filter((i) => i?.type === 'image' && typeof i.asset === 'string').map((i) => i.asset as string))];

export function createSync(o: Opts) {
  let running: Promise<void> | null = null, again = false, timer = 0, due = 0;

  async function api(body: object) {
    const r = await fetch('/api/studio-sync', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-code': o.code() }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(d.error || `Erreur ${r.status}`), { status: r.status });
    return d;
  }
  async function download(files: { kind: 'original' | 'asset'; key: string }[]) {
    if (!files.length) return {} as Record<string, Blob>;
    const { urls } = await api({ op: 'download', files });
    const out: Record<string, Blob> = {};
    for (const f of files) {
      const u = urls[`${f.kind === 'original' ? 'originals' : 'assets'}/${f.key}`];
      if (!u) continue;
      const res = await fetch(u);
      if (res.ok) out[`${f.kind}:${f.key}`] = await res.blob();
    }
    return out;
  }
  async function upload(kind: 'original' | 'asset', key: string, blob: Blob) {
    const { url } = await api({ op: 'upload', kind, key });
    const res = await fetch(url, { method: 'PUT', body: blob, headers: { 'Content-Type': blob.type || 'image/jpeg', 'x-upsert': 'true' } });
    if (!res.ok) throw new Error(`Envoi du fichier refusé (${res.status}).`);
    await api({ op: 'uploaded', kind, key });
  }

  async function once() {
    let changed = false;
    const { drafts, assets } = await api({ op: 'list' }) as { drafts: Remote[]; assets: string[] };
    const remote = new Map(drafts.map((d) => [d.id, d]));
    const remoteAssets = new Set(assets);

    // 1. Suppressions faites ici : transmises aux autres appareils.
    for (const [id, at] of Object.entries(pendingDeletes())) {
      const r = remote.get(id);
      if (r && !r.deleted) await api({ op: 'delete', id, updatedAt: at });
      clearPendingDelete(id);
      if (r) r.deleted = true;
    }

    const local = new Map((await listProjects()).map((p) => [p.id, p]));
    const openId = o.openId();

    // 2. Ce qui est plus récent ailleurs : récupéré (ou effacé).
    const toFetch: string[] = [];
    for (const r of remote.values()) {
      const l = local.get(r.id);
      if (r.deleted) {
        if (l && l.updatedAt <= r.updated_at && r.id !== openId) { await deleteProject(r.id, true); local.delete(r.id); changed = true; }
      } else if ((!l || r.updated_at > l.updatedAt) && r.id !== openId) toFetch.push(r.id);
    }
    for (let i = 0; i < toFetch.length; i += 20) {
      const { records } = await api({ op: 'get', ids: toFetch.slice(i, i + 20) }) as { records: { id: string; record: ProjectRecord; updated_at: number }[] };
      for (const { id, record, updated_at } of records) {
        const r = remote.get(id)!;
        const need: { kind: 'original' | 'asset'; key: string }[] = [];
        if (!(await getOriginal(id)) && r.has_original) need.push({ kind: 'original', key: id });
        for (const a of imageAssets(record)) if (!(await getAsset(a)) && remoteAssets.has(a)) need.push({ kind: 'asset', key: a });
        const files = await download(need);
        if (!(await getOriginal(id)) && !files[`original:${id}`]) continue; // original pas encore arrivé : réessayé plus tard
        if (files[`original:${id}`]) await putOriginal(id, files[`original:${id}`]);
        for (const f of need) if (f.kind === 'asset' && files[`asset:${f.key}`]) await putAsset(f.key, files[`asset:${f.key}`]);
        record.updatedAt = updated_at;
        await putProject(record, false);
        local.set(id, record);
        changed = true;
      }
    }

    // 3. Ce qui est plus récent ici : envoyé (le brouillon d'abord, puis ses fichiers).
    for (const l of local.values()) {
      const r = remote.get(l.id);
      if (r && !r.deleted && l.updatedAt <= r.updated_at) {
        if (r.has_original) continue;
      } else {
        const res = await api({ op: 'put', id: l.id, record: l, updatedAt: l.updatedAt });
        if (!res.ok) continue; // plus récent ailleurs : récupéré à la prochaine synchronisation
      }
      if (!r?.has_original || r.deleted) {
        const blob = await getOriginal(l.id);
        if (blob) await upload('original', l.id, blob);
      }
      for (const a of imageAssets(l)) {
        if (remoteAssets.has(a)) continue;
        const blob = await getAsset(a);
        if (blob) { await upload('asset', a, blob); remoteAssets.add(a); }
      }
    }
    if (changed) o.onChange();
  }

  async function run() {
    if (running) { again = true; return running; }
    running = (async () => {
      do {
        again = false;
        o.onStatus({ state: 'busy' });
        try { await once(); o.onStatus({ state: 'ok', at: Date.now() }); }
        catch (e) {
          const status = (e as { status?: number }).status;
          if (!navigator.onLine || e instanceof TypeError) o.onStatus({ state: 'offline' });
          else if (status === 503) o.onStatus({ state: 'error', message: 'Synchronisation pas encore branchée.' });
          else o.onStatus({ state: 'error', message: (e as Error).message });
          again = false;
        }
      } while (again);
      running = null;
    })();
    return running;
  }

  return {
    /** Synchronise maintenant (ou dès la fin de la synchronisation en cours). */
    now: run,
    /** Synchronise un peu plus tard (regroupe les modifications rapprochées). */
    soon(delay = 4000) {
      const at = Date.now() + delay;
      if (timer && due <= at) return; // une synchronisation plus proche est déjà prévue
      clearTimeout(timer); due = at;
      timer = window.setTimeout(() => { timer = 0; run(); }, delay);
    },
  };
}
