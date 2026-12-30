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

  /**
   * Forgets which Hardcover book each of these works is linked to, in the library's sync files -
   * nothing is sent to Hardcover, and nothing there changes. With an account signed in in this
   * browser, that account's file; signed out, every account's file in `hardcover/`, so a link is
   * forgotten whoever it was synced as. The file is edited as it was written (one space a level),
   * only the works' entries taken out. Answers how many links were forgotten.
   */
  async unlink(store: LibraryStore, ids: string[]): Promise<number> {
    const account = this.session.account();
    const paths = account
      ? [syncFilePath(account.id)]
      : (await store.list(SYNC_FOLDER, false)).filter((path) => /\/\d+\.json$/i.test(path));
    let forgotten = 0;
    for (const path of paths) {
      const text = await store.read(path);
      if (!text) continue;
      const file = JSON.parse(text) as { works?: Record<string, unknown> };
      if (!file.works || typeof file.works !== 'object') continue;
      const here = ids.filter((id) => Object.prototype.hasOwnProperty.call(file.works, id));
      if (!here.length) continue;
      for (const id of here) delete file.works[id];
      await store.write(path, new Response(JSON.stringify(file, null, 1)));
      forgotten += here.length;
    }
    await this.load(store);
    return forgotten;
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
