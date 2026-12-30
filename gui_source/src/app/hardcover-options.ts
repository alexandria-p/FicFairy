import { Component, computed, inject, input, output, signal } from '@angular/core';
import { Library } from './library';
import { CollectionList, PRIVACY, Privacy, READING_STATUSES, ReadingStatus, SyncOptions, sameListName } from './hardcover-sync';

/** a fandom among the fics a sync covers, and whether it is ticked for a list of its own */
export interface FandomChoice {
  name: string;
  count: number;
  ticked: boolean;
}

/**
 * The Sync with Hardcover options that shape what goes onto Hardcover - library entries, journal
 * entries, lists - one part at a time. The sync window shows a part per page; User settings shows
 * all three, so the options a sync starts with can be set without starting one. Says what changed
 * (`changed`); whoever shows it keeps the options.
 */
@Component({
  selector: 'app-hardcover-options',
  templateUrl: './hardcover-options.html',
  styleUrl: './hardcover-options.css',
})
export class HardcoverOptions {
  readonly part = input.required<'library' | 'journal' | 'lists'>();
  readonly options = input.required<SyncOptions>();
  /** the fandoms among the fics a sync covers; null outside a sync, where none are known */
  readonly fandoms = input<FandomChoice[] | null>(null);
  readonly changed = output<Partial<SyncOptions>>();

  protected readonly privacy = PRIVACY;
  protected readonly statuses = READING_STATUSES;
  protected readonly statusLabel = computed(() => READING_STATUSES.find((s) => s.id === this.options().status)?.label ?? 'Read');
  protected readonly inSync = computed(() => this.fandoms() !== null);
  protected readonly shownFandoms = computed(() => this.fandoms() ?? []);
  protected readonly fandomsTicked = computed(() => this.shownFandoms().filter((f) => f.ticked).length);

  private readonly library = inject(Library);
  /** the library's collections, AO3's and FicFairy's own, by title */
  protected readonly collections = computed(() =>
    this.library
      .collections()
      .filter((c) => !!c.name)
      .map((c) => ({ name: c.name!, title: (c.title || c.name)!, count: new Set(c.work_ids ?? []).size }))
      .sort((a, b) => a.title.localeCompare(b.title)),
  );
  /** the chosen collections, each with its title when the library still has it */
  protected readonly chosenCollections = computed(() =>
    this.options().listCollections.map((pick) => ({
      ...pick,
      title: this.collections().find((c) => c.name === pick.collection)?.title ?? null,
    })),
  );
  /** the collections not chosen yet - what the dropdown offers */
  protected readonly collectionsToAdd = computed(() =>
    this.collections().filter((c) => !this.options().listCollections.some((pick) => pick.collection === c.name)),
  );
  protected readonly collectionPicked = signal('');

  /** a collection added, its list named after it to begin with */
  protected addCollection(): void {
    const collection = this.collections().find((c) => c.name === (this.collectionPicked() || this.collectionsToAdd()[0]?.name));
    if (!collection) return;
    this.set('listCollections', [...this.options().listCollections, { collection: collection.name, list: collection.title }]);
    this.collectionPicked.set('');
  }

  protected removeCollection(name: string): void {
    this.set('listCollections', this.options().listCollections.filter((pick) => pick.collection !== name));
  }

  protected renameCollectionList(pick: CollectionList, list: string): void {
    const title = this.collections().find((c) => c.name === pick.collection)?.title ?? pick.collection;
    this.set('listCollections', this.options().listCollections.map((p) => (p.collection === pick.collection ? { ...p, list: list.trim() || title } : p)));
  }

  protected set<K extends keyof SyncOptions>(key: K, value: SyncOptions[K]): void {
    this.changed.emit({ [key]: value } as Partial<SyncOptions>);
  }

  protected setPrivacy(key: 'entryPrivacy' | 'journalPrivacy' | 'listPrivacy', value: string): void {
    this.set(key, Number(value) as Privacy);
  }

  protected setStatus(value: string): void {
    const status = Number(value) as ReadingStatus;
    if (READING_STATUSES.some((s) => s.id === status)) this.set('status', status);
  }

  /** a fandom ticked or unticked for a list of its own - remembered for next time */
  protected tickFandom(name: string, ticked: boolean): void {
    const rest = this.options().listFandoms.filter((s) => !sameListName(s, name));
    this.set('listFandoms', ticked ? [...rest, name] : rest);
  }

  protected tickAllFandoms(ticked: boolean): void {
    const shown = this.shownFandoms().map((f) => f.name);
    const rest = this.options().listFandoms.filter((s) => !shown.some((name) => sameListName(s, name)));
    this.set('listFandoms', ticked ? [...rest, ...shown] : rest);
  }
}
