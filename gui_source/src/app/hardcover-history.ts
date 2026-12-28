import type { RunHistory, RunStatus } from './jobs';
import type { LibraryStore } from './library-store';
import type { SyncOptions, SyncProblem, SyncResult } from './hardcover-sync';

/**
 * Every Hardcover sync writes itself down in `runs/`, as a run does, so History lists it.
 *
 * The page writes the record - the sync runs in the page and never reaches the helper. Like a
 * run's, it is written when the sync starts and saved again as it goes, so a tab closed mid-sync
 * still leaves a record saying it began. The helper reads `runs/` too (floors, retries); it
 * passes over `action: 'hardcover'`, which is never a floor and has nothing to retry. What it
 * could not sync is kept in `hardcover` alone, never in a run's `failures` - those are downloads.
 */

export const HARDCOVER_ACTION = 'hardcover';
export const HARDCOVER_ACTION_NAME = 'Sync with Hardcover';
/** a line saves the record only once this long has passed since the last save - as a run's log does */
export const SYNC_FLUSH_MS = 120_000;
/**
 * A record still saying `running` that no sync in this page is writing, and that has not been
 * saved for this long, was left by a page closed mid-sync. It is marked interrupted - never
 * sooner, since another tab may still be syncing (it saves at least every SYNC_FLUSH_MS while
 * anything happens).
 */
export const SYNC_STALE_MS = 10 * 60_000;

/** what a Hardcover sync's record holds beyond a run's */
export interface HardcoverRunInfo {
  /** the Hardcover account it synced to - its username, never a token */
  account: string;
  /** requests sent to Hardcover */
  requests: number;
  considered: number;
  unchanged: number;
  /** fics left out as already on the profile - absent on a record from before */
  skipped?: string[];
  added: string[];
  updated: string[];
  booksMade: string[];
  /** books already on Hardcover given a description - absent on a record from before */
  described?: string[];
  /** books already on Hardcover moved into Fan Fiction - absent on a record from before */
  filed?: string[];
  seriesAdded?: string[];
  /** fics the sync could not sync - Hardcover refused, or a request failed */
  failures: SyncProblem[];
  waiting: SyncProblem[];
  ratingConflicts: SyncProblem[];
  notFiled: SyncProblem[];
  limitReached: boolean;
  /** when the record was last saved - how a sync left by a closed page is told apart */
  savedAt: string;
}

/** the syncs this page is running, by record id */
const going = new Set<string>();

export function isHardcoverRun(run: { action?: string }): boolean {
  return run.action === HARDCOVER_ACTION;
}

/** a sync's record this page is writing now */
export function syncGoingHere(id: string): boolean {
  return going.has(id);
}

/** a sync's record left saying `running` by a page that has gone - see SYNC_STALE_MS */
export function staleSync(run: RunHistory, now = Date.now()): boolean {
  if (!isHardcoverRun(run) || run.status !== 'running' || going.has(run.id)) return false;
  const saved = Date.parse(run.hardcover?.savedAt ?? run.started);
  return Number.isNaN(saved) || saved < now - SYNC_STALE_MS;
}

/** a time as a run writes one: UTC, marked so */
function utc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19) + '+00:00';
}

/** a log line's stamp, as `runs.stamped` writes it */
function stamped(ms: number, text: string): string {
  return `[${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC] ${text}`;
}

/** the record's file name, as `runs.file_stamp` names a run's: its UTC start, then its id */
function fileName(ms: number, id: string): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, '')}Z-${id.slice(0, 8)}.json`;
}

function newId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const PRIVACY_WORDS: Record<number, string> = { 1: 'everyone', 2: 'your followers', 3: 'you only' };

/** which kinds of a fic's AO3 tags went on its journal entry or book, beyond fandoms on a journal entry */
function kindWords(options: Record<string, unknown>, on: 'journal' | 'book', before: string): string {
  // the kinds count only under their own box, when the sync had one
  if (options[`${on}Ao3Tags`] === false) return before;
  const kinds = [
    options[`${on}Rating`] ? 'rating and category' : '',
    on === 'book' && options['bookFandoms'] ? 'fandoms' : '',
    options[`${on}Relationships`] ? 'relationships' : '',
    options[`${on}Characters`] ? 'characters' : '',
    options[`${on}Additional`] ? 'additional freeform tags' : '',
  ].filter(Boolean);
  return kinds.length ? `AO3 ${kinds.join(', ')}` : before;
}

/** what a sync was told to do, in words, for History's Options line */
export function syncSettings(options: Record<string, unknown>): string[] {
  const said: string[] = [];
  const ticked = Number(options['workCount'] ?? 0);
  if (ticked) said.push(`${ticked} ticked ${ticked === 1 ? 'fic' : 'fics'}`);
  else said.push(options['scope'] === 'recs' ? 'recs only' : 'all fics');
  if (options['onlyNew']) said.push('only fics not yet on Hardcover');
  else if (options['tagExisting'] === false) said.push('no new tags on fics already on Hardcover');
  else {
    if (options['keepJournalTags']) said.push('no new journal tags on fics already on Hardcover');
    if (options['keepBookTags']) said.push('no new book tags on fics already on Hardcover');
  }
  if (options['create'] === false) said.push('no new books made');
  if (options['rate'] !== false) said.push('rated from bookmark tags');
  if (options['notesComment']) said.push('comment in private notes');
  if (options['journal'] !== false) {
    const parts = [
      options['journalComment'] !== false ? 'the comment' : '',
      kindWords(options, 'journal', options['journalFicTags'] ? 'AO3 tags' : ''),
      options['journalFandoms'] === false ? 'no fandoms' : '',
      options['bookmarkTags'] ? 'bookmark tags' : '',
      options['journalRecTag'] === false ? 'no rec tag' : options['journalRecName'] && options['journalRecName'] !== 'rec' ? `"${String(options['journalRecName'])}" for recs` : '',
      options['useEntryTag'] && String(options['entryTag'] ?? '').trim() ? `tags "${options['entryTag']}"` : '',
    ].filter(Boolean);
    said.push(`journal entries${parts.length ? ` with ${parts.join(', ')}` : ''}${options['emptyJournal'] ? ', even empty ones' : ''}`);
    said.push(`journal entries visible to ${PRIVACY_WORDS[Number(options['journalPrivacy'] ?? 3)] ?? 'you only'}`);
  } else {
    said.push('no journal entries');
  }
  const onBook = [
    kindWords(options, 'book', options['ficTags'] ? 'AO3 tags' : ''),
    options['bookBookmarkTags'] ? 'bookmark tags' : '',
    options['useBookTags'] && String(options['bookCustomTags'] ?? '').trim() ? `tags "${options['bookCustomTags']}"` : '',
    options['bookRecTag'] ? `"${String(options['bookRecName'] ?? 'rec')}" for recs` : '',
  ].filter(Boolean);
  if (onBook.length) said.push(`book tags: ${onBook.join(', ')}`);
  if (options['bookWarnings']) said.push('archive warnings as content warnings');
  said.push(`library entries visible to ${PRIVACY_WORDS[Number(options['entryPrivacy'] ?? 3)] ?? 'you only'}`);
  const lists = [
    options['useMainList'] ? `"${options['mainList']}"` : '',
    options['useRecList'] ? `"${options['recList']}"` : '',
    options['fandomLists'] ? 'one per fandom' : '',
  ].filter(Boolean);
  if (lists.length) said.push(`lists: ${lists.join(', ')}`);
  return said;
}

/** writes one sync's record into `runs/` - begun before the first request, ended once */
export class SyncRecorder {
  readonly id = newId();
  readonly file: string;
  private readonly record: Record<string, unknown> & { log: string[] };
  private lastSave = 0;
  private saving: Promise<void> = Promise.resolve();
  private ended = false;

  constructor(
    private readonly store: LibraryStore,
    account: string,
    options: SyncOptions,
    private readonly now: () => number = () => Date.now(),
  ) {
    const started = now();
    this.file = fileName(started, this.id);
    const { workIds, ...rest } = options;
    this.record = {
      id: this.id,
      action: HARDCOVER_ACTION,
      actionName: HARDCOVER_ACTION_NAME,
      started: utc(started),
      finished: null,
      status: 'running',
      filetypes: [],
      options: { ...rest, workCount: workIds?.length ?? 0 },
      reindexed: [],
      downloaded: [],
      updated: [],
      choices: [],
      failures: [],
      skipped: [],
      error: '',
      log: [],
      hardcover: this.info(account, null, 0),
    };
  }

  private info(account: string, result: SyncResult | null, requests: number): HardcoverRunInfo {
    return {
      account,
      requests,
      considered: result?.considered ?? 0,
      unchanged: result?.unchanged ?? 0,
      skipped: result?.skippedIds ?? [],
      added: result?.addedIds ?? [],
      updated: result?.updatedIds ?? [],
      booksMade: result?.booksMadeIds ?? [],
      described: result?.describedIds ?? [],
      filed: result?.filedIds ?? [],
      seriesAdded: result?.seriesAddedIds ?? [],
      failures: result?.failures ?? [],
      waiting: result?.waiting ?? [],
      ratingConflicts: result?.ratingConflicts ?? [],
      notFiled: result?.notFiled ?? [],
      limitReached: result?.limitReached ?? false,
      savedAt: utc(this.now()),
    };
  }

  /** writes the record for the first time - before the sync sends anything */
  async begin(): Promise<void> {
    going.add(this.id);
    await this.save();
  }

  /** a line the sync said; saves the record when it has gone a while unsaved */
  line(text: string, result?: SyncResult, requests = 0): void {
    if (this.ended) return;
    this.record.log.push(stamped(this.now(), text));
    if (this.now() - this.lastSave >= SYNC_FLUSH_MS) {
      if (result) this.take(result, requests);
      void this.save();
    }
  }

  private take(result: SyncResult, requests: number): void {
    const account = (this.record['hardcover'] as HardcoverRunInfo).account;
    this.record['hardcover'] = this.info(account, result, requests);
  }

  /** how it ended; written at once */
  async end(status: RunStatus, result: SyncResult | null, requests: number, error = ''): Promise<void> {
    if (this.ended) return;
    if (result) this.take(result, requests);
    this.record['status'] = status;
    this.record['finished'] = utc(this.now());
    this.record['error'] = error;
    if (error) this.record.log.push(stamped(this.now(), error));
    this.ended = true;
    await this.save();
    going.delete(this.id);
  }

  /** saves never overlap: each waits for the last, so an older copy never lands after a newer */
  private save(): Promise<void> {
    this.lastSave = this.now();
    const hardcover = this.record['hardcover'] as HardcoverRunInfo;
    hardcover.savedAt = utc(this.now());
    const text = JSON.stringify(this.record, null, 2);
    this.saving = this.saving.then(async () => {
      try {
        await this.store.write(`runs/${this.file}`, new Response(text));
      } catch {
        // a sync that did its work must not be reported as failed because its note could not be saved
      }
    });
    return this.saving;
  }
}

/** how a sync that reached its end is judged: anything not synced makes it partial */
export function syncStatus(result: SyncResult): RunStatus {
  if (!result.finished) return 'stopped';
  return result.failures.length || result.waiting.length || (result.notFiled?.length ?? 0) ? 'partial' : 'success';
}
