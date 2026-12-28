import { Injectable, computed, inject, signal } from '@angular/core';
import { HardcoverSession } from './hardcover';
import { SYNC_FOLDER, SyncFile, SyncResult, WorkSync, readSyncFile, syncFilePath } from './hardcover-sync';
import { LibraryStore } from './library-store';

/**
 * What the library's Hardcover sync files say: which works are synced, and how the last sync
 * went - for the Works tab's *Synced with Hardcover* icon and its note on the last sync.
 *
 * The signed-in account's file; with no account signed in in this browser, every account's file
 * in `hardcover/`, merged. Read from the library, never from Hardcover.
 */
@Injectable({ providedIn: 'root' })
export class HardcoverState {
  private readonly session = inject(HardcoverSession);

  readonly synced = signal<Map<string, WorkSync>>(new Map());
  readonly last = signal<SyncResult | null>(null);
  /** a sync is going in this page: runs are held, as a run holds a sync */
  readonly busy = signal(false);
  /** the last sync's note for the Works tab, while it left fics waiting for a fic page */
  readonly waitingNote = computed(() => {
    const last = this.last();
    if (!last?.waiting.length) return '';
    return last.limitReached
      ? `Hardcover daily limit reached on the last sync: ${last.booksMade} ${last.booksMade === 1 ? 'fic was' : 'fics were'} ` +
          `newly added to Hardcover's database by FicFairy, ${last.waiting.length} could not be. Sync again tomorrow to add the rest.`
      : `${last.waiting.length} fics are not on Hardcover yet.`;
  });
  private generation = 0;

  async load(store: LibraryStore | null): Promise<void> {
    const generation = ++this.generation;
    if (!store) {
      this.synced.set(new Map());
      this.last.set(null);
      return;
    }
    const account = this.session.account();
    const files: SyncFile[] = [];
    try {
      if (account) {
        files.push(readSyncFile(await store.read(syncFilePath(account.id)), account));
      } else {
        for (const path of await store.list(SYNC_FOLDER, false)) {
          const id = Number(path.split('/').pop()?.replace(/\.json$/i, ''));
          if (!Number.isInteger(id)) continue;
          files.push(readSyncFile(await store.read(path), { id, username: '', allowed: false, checkedAt: 0 }));
        }
      }
    } catch {
      // no folder, or not readable: nothing is shown as synced
    }
    if (generation !== this.generation) return;
    this.take(files);
  }

  /** what a sync in this page just wrote, without reading the file again */
  take(files: SyncFile[]): void {
    const synced = new Map<string, WorkSync>();
    let last: SyncResult | null = null;
    for (const file of files) {
      for (const [id, work] of Object.entries(file.works)) {
        if (work.syncs?.length) synced.set(id, work);
      }
      if (file.last && (!last || file.last.at > last.at)) last = file.last;
    }
    this.synced.set(synced);
    this.last.set(last);
  }
}
