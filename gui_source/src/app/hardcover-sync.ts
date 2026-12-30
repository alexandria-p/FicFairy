/**
 * Sync with Hardcover, as the page sees it: the options the window asks (`SyncOptions`), which
 * works a sync covers (`worksToSync`), and what the sync file says was synced (`SyncFile`,
 * `readSyncFile`) for the Works tab. **The sync itself runs on the helper** - `source_code/
 * hardcover.py`, a port of what was here, run by `server.run_hardcover` - so what a fic sends,
 * the fingerprints, the batches and the 50 a day are all there.
 *
 * **What the sync did is kept in `hardcover/<Hardcover user id>.json`** at the library's top, one
 * file per Hardcover account - never in an index entry. The helper writes it; the page only reads it.
 */

import { Bookmark, isComplete, isWorkEntry } from './bookmarks';
import { HARDCOVER_SITE, HardcoverAccount } from './hardcover';
import { safeGet, safeSet } from './storage';

export const SYNC_FOLDER = 'hardcover';
export const DAILY_NEW_BOOKS = 50;

const STATUS_READ = 3;
export type ReadingStatus = 1 | 2 | 3 | 4 | 5;
/** the statuses a sync can set every fic to - Hardcover's own, in its order */
export const READING_STATUSES: { id: ReadingStatus; label: string }[] = [
  { id: 1, label: 'Want to Read' },
  { id: 2, label: 'Currently Reading' },
  { id: 3, label: 'Read' },
  { id: 4, label: 'Paused' },
  { id: 5, label: 'Did Not Finish' },
];

export type Privacy = 1 | 2 | 3;
export const PRIVACY: { id: Privacy; label: string }[] = [
  { id: 3, label: 'Only you' },
  { id: 2, label: 'Followers' },
  { id: 1, label: 'Everyone' },
];

export type CreateOrder = 'recs-rated-newest' | 'newest' | 'oldest';

/** where a book's release date is taken from: when the fic was created on AO3, or last updated */
export type ReleaseDateFrom = 'updated' | 'created';
export const RELEASE_DATE_FROM: { id: ReleaseDateFrom; label: string }[] = [
  { id: 'updated', label: 'Date updated' },
  { id: 'created', label: 'Date created' },
];

export interface SyncOptions {
  /** recs only, or every fic - not asked when syncing ticked works */
  scope: 'recs' | 'all';
  /**
   * leave out every fic already on the reader's Hardcover profile - a status in their library or any
   * reading journal entry for its book - rather than updating it; off to begin with
   */
  onlyNew: boolean;
  /**
   * every fic's book on Hardcover checked again for a description, the Fan Fiction category and its
   * series, even one checked on an earlier sync - for this sync only, never saved: off to begin with
   */
  recheckBooks: boolean;
  /**
   * an anonymous fic an earlier sync linked to a book by a named author is unlinked, and what the
   * sync added to that book taken off - for this sync only, never saved: off to begin with
   */
  unlinkAnonymous: boolean;
  /**
   * a book the sync makes for a fic still in progress given a release date, so Hardcover does not
   * show it as 'planned'. Saved; on to begin with
   */
  datePlanned: boolean;
  /** that date: when the fic was created on AO3 (its last update when not known), or last updated */
  plannedDateFrom: ReleaseDateFrom;
  /**
   * a book already on Hardcover with no release date, whose title and authors are exactly the
   * fic's, given one - each book looked at once. Saved; off to begin with
   */
  backdateExisting: boolean;
  backdateFrom: ReleaseDateFrom;
  /** only complete works are synced - works in progress left out, and their fandoms out of the fandom lists. Saved; off to begin with */
  onlyComplete: boolean;
  /**
   * no new tags on the book of a fic already on the profile before this sync - its tags left as
   * they were. Off to begin with
   */
  keepBookTags: boolean;
  /** no new tags on the journal entry of a fic already on the profile before this sync - off to begin with */
  keepJournalTags: boolean;
  /** `rec` on the journal entry of a recommended bookmark - on to begin with, as it always was */
  journalRecTag: boolean;
  /** `rec` on the book of a recommended bookmark - off to begin with */
  bookRecTag: boolean;
  /** the tag a recommended bookmark gets on its journal entry / its book - `rec` to begin with, kept in this browser */
  journalRecName: string;
  bookRecName: string;
  /** the works ticked on the Works tab, by work number; null for the whole index */
  workIds: string[] | null;
  /** whether every synced fic goes on a list, and its name - kept when unticked, so ticking again brings it back */
  useMainList: boolean;
  mainList: string;
  /** whether a rec goes on a list of its own, and its name */
  useRecList: boolean;
  recList: string;
  fandomLists: boolean;
  /**
   * the fandoms left out of "Make a list for each fandom", by name - what the helper is sent. The
   * page works it out at the start of a sync from `listFandoms`: every fandom in the sync not ticked
   */
  skipFandoms: string[];
  /**
   * the fandoms ticked for a list of their own, by name - kept in this browser. Every fandom starts
   * unticked (at the owner's request), and one ticked once stays ticked next time
   */
  listFandoms: string[];
  /** "Import collections as lists": each collection chosen gets a list of its own. Saved; off to begin with */
  collectionLists: boolean;
  /** the collections chosen for a list, by their name in FicFairy, with the list's name on Hardcover - kept in this browser */
  listCollections: CollectionList[];
  /**
   * what the helper is sent: for each chosen collection, its list's name and the fics in this sync
   * the collection holds. Worked out at the start of a sync, never saved
   */
  collectionListWorks: { list: string; works: string[]; description: string }[];
  /**
   * whether each fic gets a reading journal entry - the bookmark comment as its text, tagged with
   * its fandoms and rec - or is only marked Read, the comment then in the entry's private notes
   */
  journal: boolean;
  /** the bookmark comment as the journal entry's text - on to begin with */
  journalComment: boolean;
  /** which of the fic's own AO3 tags go on its journal entry - fandoms on to begin with, as they always went */
  /** whether any of the fic's own AO3 tags go on its journal entry - its kinds below only count while on */
  journalAo3Tags: boolean;
  journalFandoms: boolean;
  journalRelationships: boolean;
  journalCharacters: boolean;
  journalAdditional: boolean;
  /** its rating and category, like Explicit and M/M */
  journalRating: boolean;
  /**
   * tags of the reader's own, typed comma separated, on every journal entry this sync makes or
   * updates - off to begin with. Kept under its old name, from when it was one tag
   */
  useEntryTag: boolean;
  entryTag: string;
  /** the status every fic in the sync is set to in the library - Read to begin with */
  status: ReadingStatus;
  rate: boolean;
  bookmarkTags: boolean;
  /**
   * which of the fic's own AO3 tags go on its Hardcover book as the account's tags (Genres, Moods &
   * Tags > Tags) - all off to begin with, as book tags are public
   */
  /** whether any of the fic's own AO3 tags go on its book - its kinds below only count while on */
  bookAo3Tags: boolean;
  bookFandoms: boolean;
  bookRelationships: boolean;
  bookCharacters: boolean;
  bookAdditional: boolean;
  /** its rating and category, like Explicit and M/M */
  bookRating: boolean;
  /** the fic's AO3 archive warnings as the book's Content Warnings - on to begin with */
  bookWarnings: boolean;
  /** the reader's bookmark tags on the book too, rating tags and rec aside - off to begin with */
  bookBookmarkTags: boolean;
  /** tags of the reader's own, typed comma separated, on every book this sync tags - off to begin with */
  useBookTags: boolean;
  bookCustomTags: string;
  create: boolean;
  createOrder: CreateOrder;
  entryPrivacy: Privacy;
  /** who can see the journal entries the sync writes - only you to begin with */
  journalPrivacy: Privacy;
  listPrivacy: Privacy;
}

export const DEFAULT_SYNC_OPTIONS: SyncOptions = {
  scope: 'all',
  onlyNew: false,
  recheckBooks: false,
  unlinkAnonymous: false,
  datePlanned: true,
  plannedDateFrom: 'updated',
  backdateExisting: false,
  backdateFrom: 'updated',
  onlyComplete: false,
  keepBookTags: false,
  keepJournalTags: false,
  journalRecTag: true,
  bookRecTag: true,
  journalRecName: 'rec',
  bookRecName: 'rec',
  workIds: null,
  useMainList: true,
  mainList: 'Fanfiction',
  useRecList: false,
  recList: 'Fanfiction recs',
  fandomLists: false,
  skipFandoms: [],
  listFandoms: [],
  collectionLists: false,
  listCollections: [],
  collectionListWorks: [],
  journal: true,
  journalComment: true,
  journalAo3Tags: false,
  journalFandoms: true,
  journalRelationships: false,
  journalCharacters: false,
  journalAdditional: false,
  journalRating: false,
  useEntryTag: false,
  entryTag: '',
  rate: true,
  status: STATUS_READ,
  bookmarkTags: true,
  bookAo3Tags: true,
  bookFandoms: false,
  bookRelationships: true,
  bookCharacters: false,
  bookAdditional: true,
  bookRating: true,
  bookWarnings: true,
  bookBookmarkTags: true,
  useBookTags: false,
  bookCustomTags: '',
  create: true,
  createOrder: 'recs-rated-newest',
  entryPrivacy: 3,
  journalPrivacy: 3,
  listPrivacy: 3,
};

export interface WorkSync {
  book_id: number;
  slug?: string;
  /** when this account's sync made the fic page - counted for the daily limit */
  created_at?: string;
  user_book_id?: number;
  journal_id?: number;
  /** the list entries the sync made, by list id - the only ones it ever removes */
  list_books?: Record<string, number>;
  /** a fingerprint of everything last sent, to pass over an unchanged fic without asking */
  sent?: string;
  /** a fingerprint of each field last sent: one the bookmark has not changed is left as it is */
  fields?: Record<string, string>;
  syncs?: { at: string; did: 'made' | 'updated'; changed: string[] }[];
  /** the book's description was looked at - filled by this sync, or already there - so it is never asked about again */
  described?: boolean;
}

export interface SyncResult {
  at: string;
  finished: boolean;
  considered: number;
  unchanged: number;
  /** fics left out because they were already on the reader's Hardcover profile (onlyNew) - absent on a file from before */
  skipped?: number;
  skippedIds?: string[];
  made: number;
  updated: number;
  booksMade: number;
  /** the works behind those counts, for the sync's History record - absent on a file from before */
  addedIds?: string[];
  updatedIds?: string[];
  booksMadeIds?: string[];
  /** books already on Hardcover with no description, given the fic's - absent on a file from before */
  describedIds?: string[];
  /** books already on Hardcover, by the same author, moved into the Fan Fiction category - absent on a file from before */
  filedIds?: string[];
  /** books already on Hardcover, by the same author, given the fic's series - absent on a file from before */
  seriesAddedIds?: string[];
  limitReached: boolean;
  /** fics that need a fic page this sync could not make: the daily limit, or not asked to */
  waiting: SyncProblem[];
  failures: SyncProblem[];
  ratingConflicts: SyncProblem[];
  /** fic pages made that did not end up in Hardcover's Fan Fiction category - to fix by hand */
  notFiled?: SyncProblem[];
}

export interface SyncFile {
  version: 1;
  account: { id: number; username: string };
  /** the lists the sync made or used, by name */
  lists: Record<string, number>;
  /** the authors the sync made, by name, so a second fic by one is not given another */
  authors: Record<string, number>;
  /** the series the sync made or used, by AO3 series id, so a second fic of one joins the same */
  series?: Record<string, number>;
  works: Record<string, WorkSync>;
  last?: SyncResult;
}

export interface SyncProblem {
  id: string;
  title: string;
  error: string;
}

/** whether parsed json is a sync file, by shape - a folder read on this computer arrives flat */
export function isSyncFile(parsed: unknown): boolean {
  const file = parsed as Partial<SyncFile> | null;
  return !!file && typeof file === 'object' && !!file.account && !!file.works && !Array.isArray(file.works);
}

export function syncFilePath(accountId: number): string {
  return `${SYNC_FOLDER}/${accountId}.json`;
}

export function emptySyncFile(account: HardcoverAccount): SyncFile {
  return { version: 1, account: { id: account.id, username: account.username }, lists: {}, authors: {}, works: {} };
}

/** a sync file read defensively: anything the wrong shape is left out, never a reason to fail */
export function readSyncFile(text: string | null, account: HardcoverAccount): SyncFile {
  const file = emptySyncFile(account);
  if (!text) return file;
  try {
    const raw = JSON.parse(text) as Partial<SyncFile>;
    if (raw && typeof raw === 'object') {
      if (raw.lists && typeof raw.lists === 'object') file.lists = raw.lists;
      if (raw.authors && typeof raw.authors === 'object') file.authors = raw.authors;
      if (raw.series && typeof raw.series === 'object') file.series = raw.series;
      if (raw.works && typeof raw.works === 'object') {
        for (const [id, work] of Object.entries(raw.works)) {
          if (work && typeof work === 'object' && typeof work.book_id === 'number') file.works[id] = work;
        }
      }
      if (raw.last && typeof raw.last === 'object') file.last = raw.last;
    }
  } catch {
    // a damaged file starts afresh; the next sync finds each fic again by its title
  }
  return file;
}

/** the address of a fic's page on Hardcover */
export function bookUrl(work: WorkSync): string {
  return work.slug ? `${HARDCOVER_SITE}/books/${work.slug}` : HARDCOVER_SITE;
}

/** when the sync last made or changed this account's entry for a fic, or '' */
export function lastSynced(work: WorkSync | undefined): string {
  const syncs = work?.syncs ?? [];
  return syncs.length ? syncs[syncs.length - 1].at : '';
}

// region what a fic sends

/** each tag once, case and spacing aside, in the order given */
function sameOnce(tags: string[]): string[] {
  const seen = new Set<string>();
  return tags.map((tag) => tag.trim()).filter((tag) => tag && !seen.has(norm(tag)) && !!seen.add(norm(tag)));
}

/** which kinds of a fic's own AO3 tags to take */
export interface FicTagKinds {
  fandoms: boolean;
  relationships: boolean;
  characters: boolean;
  additional: boolean;
  /** the rating and category, like Explicit and M/M */
  rating: boolean;
}

/** the kinds of AO3 tag chosen for the book, or for the journal entry */
const NO_KINDS: FicTagKinds = { fandoms: false, relationships: false, characters: false, additional: false, rating: false };

export function bookKinds(o: SyncOptions): FicTagKinds {
  if (!o.bookAo3Tags) return NO_KINDS;
  return { fandoms: o.bookFandoms, relationships: o.bookRelationships, characters: o.bookCharacters, additional: o.bookAdditional, rating: o.bookRating };
}

export function journalKinds(o: SyncOptions): FicTagKinds {
  if (o.journalAo3Tags === false) return NO_KINDS;
  return {
    fandoms: o.journalFandoms !== false,
    relationships: o.journalRelationships,
    characters: o.journalCharacters,
    additional: o.journalAdditional,
    rating: o.journalRating,
  };
}

/** tags typed comma separated, each once */
export function typedTags(text: string): string[] {
  return sameOnce((text ?? '').split(','));
}

/** the works a sync covers: indexed works with a number, recs only when asked, or those ticked */
export function worksToSync(works: Iterable<Bookmark>, options: SyncOptions): Bookmark[] {
  const ticked = options.workIds ? new Set(options.workIds) : null;
  return [...works].filter(
    (work) =>
      !!work.id &&
      isWorkEntry(work) &&
      !work.placeholder &&
      !work.unindexed &&
      !work.error &&
      (ticked ? ticked.has(work.id) : options.scope === 'all' || work.bookmark_rec) &&
      (!options.onlyComplete || isComplete(work)),
  );
}

/** every fandom among the fics a sync covers, with how many of them are in it - the most first */
export function fandomsAmong(works: Bookmark[]): { name: string; count: number }[] {
  const counts = new Map<string, { name: string; count: number }>();
  for (const work of works)
    for (const name of new Set((work.fandoms ?? []).map((f) => f.trim()).filter(Boolean))) {
      const entry = counts.get(norm(name)) ?? { name, count: 0 };
      entry.count += 1;
      counts.set(norm(name), entry);
    }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** whether two list names are the one list to the sync - case and spacing aside */
export function sameListName(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

/** two names alike once case, width and spacing are set aside */
const norm = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** where this browser keeps the sync's options - the window's last choices, which User settings edits too */
export const HARDCOVER_OPTIONS_KEY = 'ao3.hardcoverOptions';

/** the options this browser keeps, over the defaults - the ticked works are never kept */
export function savedSyncOptions(): SyncOptions {
  try {
    const saved = JSON.parse(safeGet(HARDCOVER_OPTIONS_KEY) || '{}') as Partial<SyncOptions>;
    // saved before each list had a tick of its own: an empty name was the list unticked, any other ticked
    if (saved.useMainList === undefined && typeof saved.mainList === 'string')
      Object.assign(saved, saved.mainList ? { useMainList: true } : { useMainList: false, mainList: DEFAULT_SYNC_OPTIONS.mainList });
    if (saved.useRecList === undefined && typeof saved.recList === 'string')
      Object.assign(saved, saved.recList ? { useRecList: true } : { useRecList: false, recList: DEFAULT_SYNC_OPTIONS.recList });
    // saved with one box for both: "add new tags to fics already there" unticked keeps both as they were
    const old = saved as Partial<SyncOptions> & { tagExisting?: boolean };
    if (old.tagExisting === false && old.keepBookTags === undefined && old.keepJournalTags === undefined)
      Object.assign(saved, { keepBookTags: true, keepJournalTags: true });
    delete old.tagExisting;
    // saved with one box for all of a fic's AO3 tags: ticked meant fandoms, relationships, characters and additional tags
    const older = saved as Partial<SyncOptions> & { ficTags?: boolean; journalFicTags?: boolean };
    if (older.ficTags && older.bookFandoms === undefined)
      Object.assign(saved, { bookFandoms: true, bookRelationships: true, bookCharacters: true, bookAdditional: true, bookRating: saved.bookRating ?? false });
    if (older.journalFicTags && older.journalRelationships === undefined)
      Object.assign(saved, { journalFandoms: true, journalRelationships: true, journalCharacters: true, journalAdditional: true });
    // saved before the kinds sat under one box of their own: a kind ticked means the box is too
    if (saved.bookAo3Tags === undefined && (['bookFandoms', 'bookRelationships', 'bookCharacters', 'bookAdditional', 'bookRating'] as const).some((k) => saved[k]))
      saved.bookAo3Tags = true;
    delete older.ficTags;
    delete older.journalFicTags;
    // which fandoms were left out is worked out at each start now, from the ones ticked
    const listFandoms = Array.isArray(saved.listFandoms) ? saved.listFandoms.filter((f) => typeof f === 'string') : [];
    const listCollections = Array.isArray(saved.listCollections)
      ? saved.listCollections.filter((c) => !!c && typeof c.collection === 'string' && typeof c.list === 'string')
      : [];
    const from = (v: unknown): ReleaseDateFrom => (v === 'created' ? 'created' : 'updated');
    return { ...DEFAULT_SYNC_OPTIONS, ...saved, plannedDateFrom: from(saved.plannedDateFrom), backdateFrom: from(saved.backdateFrom), skipFandoms: [], listFandoms, listCollections, collectionListWorks: [], workIds: null };
  } catch {
    return { ...DEFAULT_SYNC_OPTIONS };
  }
}

export function saveSyncOptions(options: SyncOptions): void {
  // checking every book again is asked for one sync at a time
  const { workIds: _ticked, skipFandoms: _worked, recheckBooks: _once, unlinkAnonymous: _unlink, collectionListWorks: _held, ...kept } = options;
  void _held;
  void _ticked;
  void _worked;
  void _once;
  void _unlink;
  safeSet(HARDCOVER_OPTIONS_KEY, JSON.stringify(kept));
}

/** a collection chosen to be a list on Hardcover: its name in FicFairy, and the list's name */
export interface CollectionList {
  collection: string;
  list: string;
}

/**
 * For each chosen collection still in the library, its list's name and the fics in this sync it
 * holds - what the helper is sent. A collection with none of them sends nothing.
 */
export function collectionListWorks(
  works: Bookmark[],
  chosen: CollectionList[],
  collections: { name: string | null; work_ids: string[]; description?: string }[],
): { list: string; works: string[]; description: string }[] {
  const covered = new Set(works.map((w) => w.id));
  const out: { list: string; works: string[]; description: string }[] = [];
  for (const pick of chosen) {
    const collection = collections.find((c) => c.name === pick.collection);
    const list = pick.list.trim();
    if (!collection || !list) continue;
    const ids = [...new Set(collection.work_ids ?? [])].filter((id) => covered.has(id));
    // the collection's own description goes on a list the sync makes for it
    if (ids.length) out.push({ list, works: ids, description: collection.description ?? '' });
  }
  return out;
}

/** the fandoms among these fics not ticked for a list of their own - what the helper is sent */
export function fandomsLeftOut(works: Bookmark[], listFandoms: string[]): string[] {
  return fandomsAmong(works)
    .map((f) => f.name)
    .filter((name) => !listFandoms.some((ticked) => sameListName(ticked, name)));
}

/** whether two sets of options would start a sync the same way - the ticked works and the fandoms left out aside */
export function sameSyncOptions(a: SyncOptions, b: SyncOptions): boolean {
  const kept = (o: SyncOptions) => {
    const { workIds: _w, skipFandoms: _s, recheckBooks: _r, unlinkAnonymous: _u, collectionListWorks: _c, ...rest } = o;
    void _c;
    void _w;
    void _s;
    void _r;
    void _u;
    return JSON.stringify(Object.keys(rest).sort().map((k) => [k, rest[k as keyof typeof rest]]));
  };
  return kept(a) === kept(b);
}
