// Stockage local du Studio (IndexedDB, dans le navigateur de l'auteur).
// - projects  : brouillons (document d'édition + miniature)
// - originals : fichier image d'origine, jamais modifié
// - handoff   : image finale en attente de publication dans le formulaire de l'admin
// - assets    : images posées sur les dessins (cartes, photos), référencées par les brouillons

const DB_NAME = 'specimens-studio';
const VERSION = 2;

export type Slot = 'planche' | 'espece';

export interface ProjectRecord {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  width: number;
  height: number;
  doc: unknown;
  thumb?: string;
  /** Spécimen d'origine quand le projet a été ouvert depuis l'admin. */
  folder?: string | null;
  slot?: Slot;
  /** Dessin à plusieurs pages (PDF, plusieurs scans) : toutes ses pages partagent book.id. */
  book?: { id: string; index: number };
}

export interface HandoffPage { base64: string; ext: 'png' | 'jpg' | 'webp'; width: number; height: number }

export interface Handoff {
  projectId: string;
  base64: string;
  ext: 'png' | 'jpg' | 'webp';
  width: number;
  height: number;
  slot: Slot;
  folder: string | null;
  createdAt: number;
  /** Pages suivantes (la page 1 est l'image ci-dessus). */
  pages?: HandoffPage[];
  /** Qualité publiée choisie dans le Studio (« light » : allégée par l'admin à l'envoi). */
  quality?: 'full' | 'light';
}

let dbPromise: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('projects')) d.createObjectStore('projects', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('originals')) d.createObjectStore('originals');
        if (!d.objectStoreNames.contains('handoff')) d.createObjectStore('handoff');
        if (!d.objectStoreNames.contains('assets')) d.createObjectStore('assets');
      };
      req.onsuccess = () => { req.result.onversionchange = () => req.result.close(); resolve(req.result); };
      req.onblocked = () => reject(new Error('Le Studio est ouvert dans un autre onglet : ferme-le puis recharge cette page.'));
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req ? (req.result as T) : (undefined as T));
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Transaction annulée'));
  });
}

export const listProjects = async () =>
  ((await run<ProjectRecord[]>('projects', 'readonly', (s) => s.getAll())) ?? []).sort((a, b) => b.updatedAt - a.updatedAt);
export const getProject = (id: string) => run<ProjectRecord | undefined>('projects', 'readonly', (s) => s.get(id));
/** Enregistre un brouillon. `touch` (par défaut) le date de maintenant, pour que la synchronisation l'envoie ;
 *  la synchronisation elle-même garde la date reçue. */
export const putProject = (p: ProjectRecord, touch = true) => {
  if (touch) p.updatedAt = Math.max(Date.now(), (p.updatedAt ?? 0) + 1);
  return run('projects', 'readwrite', (s) => s.put(p)).then((r) => { changed(); return r; });
};

// — Synchronisation : prévenue des changements ; les suppressions sont notées pour les autres appareils —
let changed = () => {};
export function onLocalChange(fn: () => void) { changed = fn; }
const TOMB = 'studio-sync-deleted';
export function pendingDeletes(): Record<string, number> { try { return JSON.parse(localStorage.getItem(TOMB) || '{}'); } catch { return {}; } }
export function clearPendingDelete(id: string) { const t = pendingDeletes(); delete t[id]; try { localStorage.setItem(TOMB, JSON.stringify(t)); } catch {} }
export const getOriginal = (id: string) => run<Blob | undefined>('originals', 'readonly', (s) => s.get(id));
export const putOriginal = (id: string, blob: Blob) => run('originals', 'readwrite', (s) => s.put(blob, id));

/** Supprime un brouillon de cet appareil. `fromSync` : suppression venue d'un autre appareil (pas à renvoyer). */
export async function deleteProject(id: string, fromSync = false) {
  await run('projects', 'readwrite', (s) => s.delete(id));
  await run('originals', 'readwrite', (s) => s.delete(id));
  if (!fromSync) {
    const t = pendingDeletes(); t[id] = Date.now();
    try { localStorage.setItem(TOMB, JSON.stringify(t)); } catch {}
    changed();
  }
}

export const getAsset = (id: string) => run<Blob | undefined>('assets', 'readonly', (s) => s.get(id));
export const putAsset = (id: string, blob: Blob) => run('assets', 'readwrite', (s) => s.put(blob, id));

/** Efface les images posées qui ne servent plus à aucun brouillon. */
export async function cleanAssets() {
  const used = new Set<string>();
  for (const p of await listProjects()) for (const it of ((p.doc as any)?.items ?? []) as any[]) if (it?.type === 'image') used.add(it.asset);
  const keys = (await run<IDBValidKey[]>('assets', 'readonly', (s) => s.getAllKeys())) ?? [];
  for (const k of keys) if (!used.has(String(k))) await run('assets', 'readwrite', (s) => s.delete(k));
}

export const getHandoff = () => run<Handoff | undefined>('handoff', 'readonly', (s) => s.get('pending'));
export const setHandoff = (h: Handoff) => run('handoff', 'readwrite', (s) => s.put(h, 'pending'));
export const clearHandoff = () => run('handoff', 'readwrite', (s) => s.delete('pending'));

/** Pages d'un dessin à plusieurs pages, dans l'ordre. */
export async function bookPages(bookId: string) {
  return (await listProjects()).filter((p) => p.book?.id === bookId).sort((a, b) => a.book!.index - b.book!.index);
}

/** Demande au navigateur de ne pas effacer ces données en cas de manque de place. */
export async function askPersistence() {
  try { if (navigator.storage?.persist) await navigator.storage.persist(); } catch {}
}
