import { Component, computed, input, output } from '@angular/core';
import { PRIVACY, Privacy, READING_STATUSES, ReadingStatus, SyncOptions, sameListName } from './hardcover-sync';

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
