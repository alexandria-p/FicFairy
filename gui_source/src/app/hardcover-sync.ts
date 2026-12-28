/**
 * Sync with Hardcover: each indexed fic's Hardcover fic page found or made, and the reader's
 * profile entry for it marked Read - from the index alone, never reaching AO3.
 *
 * What a fic sends (`payloadFor`): the library entry - Read, a star rating from the bookmark's
 * rating tags, at the privacy asked for, the bookmark comment in its private notes only if asked;
 * a reading journal entry if asked for, at its own privacy - the comment as its text if asked, tagged with
 * each fandom and `rec` (and the bookmark's own tags if asked), made only for a fic with a comment
 * or tags of its own to put in it unless asked for always; and the lists asked for.
 *
 * **What the sync did is kept in `hardcover/<Hardcover user id>.json`** at the library's top, one
 * file per Hardcover account (`SyncFile`) - never in an index entry. It is how a later sync skips a
 * fic whose data has not changed without asking Hardcover (`sent`), updates the entry and note in
 * place, counts the fic pages this account made today, and how the Works tab knows what is synced.
 *
 * **Never the 51st new book.** Hardcover allows 50 new books per account per day; the sync counts
 * what this account made in the last 24 hours (Hardcover's count and this file's, the larger) before
 * making any, makes at most what is left, and carries on looking the rest up. A `throttled` answer
 * stops the making at once and is never retried.
 */

import { Bookmark, dateStamp, isComplete, isWorkEntry } from './bookmarks';
import { HARDCOVER_SITE, HardcoverAccount, HardcoverApi, HardcoverError, HardcoverStopped } from './hardcover';
import { LibraryStore } from './library-store';

export const SYNC_FOLDER = 'hardcover';
export const DAILY_NEW_BOOKS = 50;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** Hardcover's book category for fan fiction (its librarian standards' *Fan Fiction*) */
export const FAN_FICTION = 5;
/** Hardcover's names for its ids, for the log */
const LITERARY_TYPES: Record<number, string> = { 1: 'Fiction', 2: 'Nonfiction' };
const READING_FORMATS: Record<number, string> = { 1: 'Physical', 2: 'Audio', 3: 'Physical and audio', 4: 'Ebook' };

/** how a fic page is filed when Hardcover's own fan fiction says nothing: fiction, an ebook */
export const DEFAULT_FILING: Filing = { literary_type_id: 1, reading_format_id: 4, edition_format: '' };
/** how many of Hardcover's fan fiction books are looked at to see how fan fiction is filed */
const FILING_SAMPLE = 50;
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
/** fields per request, below Hardcover's burst so a request is never refused for its size */
const BATCH = 8;
const LOOKUP_CHUNK = 50;
/** marks the journal note the sync wrote, so it never touches the reader's own notes */
const NOTE_MARK = 'ficfairy';

export type Privacy = 1 | 2 | 3;
export const PRIVACY: { id: Privacy; label: string }[] = [
  { id: 3, label: 'Only you' },
  { id: 2, label: 'Followers' },
  { id: 1, label: 'Everyone' },
];

export type CreateOrder = 'recs-rated-newest' | 'newest' | 'oldest';

export interface SyncOptions {
  /** recs only, or every fic - not asked when syncing ticked works */
  scope: 'recs' | 'all';
  /**
   * leave out every fic already on the reader's Hardcover profile - a status in their library or any
   * reading journal entry for its book - rather than updating it; off to begin with
   */
  onlyNew: boolean;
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
   * the fandoms unticked under "Make a list for each fandom", by name - kept in this browser, so a
   * fandom left out once stays out next time, and one not seen before starts ticked
   */
  skipFandoms: string[];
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
  keepBookTags: false,
  keepJournalTags: false,
  journalRecTag: true,
  bookRecTag: false,
  journalRecName: 'rec',
  bookRecName: 'rec',
  workIds: null,
  useMainList: true,
  mainList: 'Fanfiction',
  useRecList: true,
  recList: 'Fanfiction recs',
  fandomLists: false,
  skipFandoms: [],
  journal: true,
  journalComment: true,
  journalAo3Tags: true,
  journalFandoms: true,
  journalRelationships: false,
  journalCharacters: false,
  journalAdditional: false,
  journalRating: false,
  useEntryTag: false,
  entryTag: '',
  rate: true,
  status: STATUS_READ,
  bookmarkTags: false,
  bookAo3Tags: false,
  bookFandoms: false,
  bookRelationships: false,
  bookCharacters: false,
  bookAdditional: false,
  bookRating: false,
  bookWarnings: true,
  bookBookmarkTags: false,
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

export interface SyncReport {
  line(text: string): void;
  progress(done: number, total: number, label: string): void;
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

const STAR = /[\u2B50\u2605]/gu;

/**
 * The star rating a bookmark's tags give - `4`, `4.5`, `4 star`, `4 stars`, `⭐️⭐️⭐️⭐️` - as
 * Hardcover takes one (0.5 to 5 in halves). `null` with no rating tag; `conflict` when the tags
 * give more than one, which is skipped rather than guessed.
 */
export function ratingFromTags(tags: readonly string[]): number | null | 'conflict' {
  const found = new Set<number>();
  for (const tag of tags) {
    const value = ratingOf(tag);
    if (value !== null) found.add(value);
  }
  if (found.size > 1) return 'conflict';
  return found.size ? [...found][0] : null;
}

/** whether a tag is a rating tag, which is never sent as a tag */
export function isRatingTag(tag: string): boolean {
  return ratingOf(tag) !== null;
}

function ratingOf(tag: string): number | null {
  const text = tag.replace(/\uFE0F/g, '').trim().toLowerCase();
  let value: number;
  const stars = text.match(STAR);
  if (stars && text.replace(STAR, '').trim() === '') value = stars.length;
  else {
    const match = text.match(/^(\d(?:\.5)?)(?:\s*stars?)?$/);
    if (!match) return null;
    value = Number(match[1]);
  }
  return value >= 0.5 && value <= 5 && value * 2 === Math.round(value * 2) ? value : null;
}

/** text with any html taken out - a bookmark comment can be written in html */
export function plainText(html: string): string {
  return (html ?? '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** a created fic page's description: the summary, a blank line, then `(<fandoms> fanfiction)`, the fandoms comma-separated */
export function descriptionFor(work: Bookmark): string {
  const fandoms = (work.fandoms ?? []).join(', ');
  const summary = plainText(work.summary ?? '');
  const tail = fandoms ? `(${fandoms} fanfiction)` : '(Fanfiction)';
  return summary ? `${summary}\n\n${tail}` : tail;
}

/** how a book is filed: fiction or not, and its edition's reading format and format name */
export interface Filing {
  literary_type_id: number;
  reading_format_id: number;
  edition_format: string;
}

/** the value most of these books have, ignoring blanks; `fallback` when none has one */
function commonest<T>(values: (T | null | undefined)[], fallback: T): T {
  const counts = new Map<T, number>();
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  let best = fallback;
  let most = 0;
  for (const [value, count] of counts) {
    if (count > most) [best, most] = [value, count];
  }
  return best;
}

/**
 * How fan fiction is filed on Hardcover, read off the books already in its *Fan Fiction* category -
 * the most common literary type, and their editions' most common reading format and format name -
 * so a fic page the sync makes is filed like the fan fiction already there.
 */
export function filingFrom(
  books: { literary_type_id: number | null; editions: { reading_format_id: number | null; edition_format: string | null }[] }[],
): Filing {
  const editions = books.flatMap((book) => book.editions ?? []);
  return {
    literary_type_id: commonest(books.map((b) => b.literary_type_id), DEFAULT_FILING.literary_type_id),
    reading_format_id: commonest(editions.map((e) => e.reading_format_id), DEFAULT_FILING.reading_format_id),
    edition_format: commonest(editions.map((e) => e.edition_format?.trim() ?? ''), DEFAULT_FILING.edition_format),
  };
}

/** a tag as Hardcover takes it on a book: its name, its category (Genre, Mood, Tag...) and whether it spoils */
interface BookTag {
  tag: string;
  category: string;
  spoiler: boolean;
}

export interface Payload {
  rating: number | null;
  ratingConflict: boolean;
  /** the journal entry's text; null for no journal entry */
  entry: string | null;
  tags: string[];
  lists: string[];
  /** the fic's own tags for its Hardcover book; null when not asked for */
  bookTags: string[] | null;
  /** its AO3 archive warnings, for the book's Content Warnings - empty when not asked for, or none apply */
  bookWarnings: string[];
  /**
   * the tags that are the reader's own bookmark tags, and none of the fic's AO3 tags or the
   * reader's custom ones - sent as spoilers wherever they go; every other tag never is
   */
  spoilers: string[];
}

/** whether a tag goes up as a spoiler: only the reader's own bookmark tags do */
export function isSpoiler(payload: Pick<Payload, 'spoilers'>, tag: string): boolean {
  return (payload.spoilers ?? []).some((s) => norm(s) === norm(tag));
}

/** how a status is said in a sync's line - `read` as it always was */
function statusWord(status: ReadingStatus): string {
  return status === STATUS_READ ? 'read' : (READING_STATUSES.find((s) => s.id === status)?.label.toLowerCase() ?? 'status');
}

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

export const EVERY_FIC_TAG: FicTagKinds = { fandoms: true, relationships: true, characters: true, additional: true, rating: true };

/**
 * a fic's own AO3 tags of the kinds asked for, in AO3's order: rating and category, fandoms,
 * relationships, characters, then additional tags - each once
 */
export function ficTagsOf(work: Bookmark, kinds: FicTagKinds = { ...EVERY_FIC_TAG, rating: false }): string[] {
  const t = work.tags;
  const all = [
    ...(kinds.rating ? [t?.rating ?? '', ...(t?.categories ?? [])] : []),
    ...(kinds.fandoms ? (work.fandoms ?? []) : []),
    ...(kinds.relationships ? (t?.relationships ?? []) : []),
    ...(kinds.characters ? (t?.characters ?? []) : []),
    ...(kinds.additional ? (t?.additional ?? []) : []),
  ];
  return sameOnce(all);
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

/** whether any kind is chosen */
export function anyKind(kinds: FicTagKinds): boolean {
  return Object.values(kinds).some(Boolean);
}

/** the tag for a recommended bookmark, as typed - `rec` when never set, none when emptied */
function recTag(name: string | undefined): string[] {
  const tag = (name ?? 'rec').trim();
  return tag ? [tag] : [];
}

/** tags typed comma separated, each once */
export function typedTags(text: string): string[] {
  return sameOnce((text ?? '').split(','));
}

export function payloadFor(work: Bookmark, options: SyncOptions): Payload {
  const rated = options.rate ? ratingFromTags(work.bookmark_tags ?? []) : null;
  // the reader's own bookmark tags: a rating and rec are said elsewhere, so they are never copied
  const bookmarked = (work.bookmark_tags ?? []).filter((t) => !isRatingTag(t) && t.trim() && t.trim().toLowerCase() !== 'rec');
  const journalTags = journalKinds(options);
  const book = bookKinds(options);
  // what the reader chose to put on a journal entry - any of it makes the fic one
  const custom = options.useEntryTag ? typedTags(options.entryTag) : [];
  const chosen = [...ficTagsOf(work, { ...journalTags, fandoms: false }), ...(options.bookmarkTags ? bookmarked : [])];
  // fandoms and rec go on every entry made, when chosen, but never make one on their own
  const tags = [...custom, ...(journalTags.fandoms ? (work.fandoms ?? []) : []), ...(work.bookmark_rec && options.journalRecTag !== false ? recTag(options.journalRecName) : []), ...chosen];
  const lists: string[] = [];
  if (options.useMainList && options.mainList.trim()) lists.push(options.mainList.trim());
  if (options.fandomLists) {
    const skipped = new Set((options.skipFandoms ?? []).map(norm));
    lists.push(...(work.fandoms ?? []).filter((fandom) => !skipped.has(norm(fandom))));
  }
  if (work.bookmark_rec && options.useRecList && options.recList.trim()) lists.push(options.recList.trim());
  // the comment is the journal entry's text - the summary already went up with the fic's book
  const comment = plainText(work.bookmark_notes ?? '');
  const text = options.journalComment ? comment : '';
  // a journal entry only for a fic with something chosen to put in it
  const journal = options.journal && (!!text.trim() || chosen.length > 0 || custom.length > 0);
  const onBook = [
    ...ficTagsOf(work, book),
    ...(options.bookBookmarkTags ? bookmarked : []),
    ...(options.useBookTags ? typedTags(options.bookCustomTags) : []),
    ...(options.bookRecTag && work.bookmark_rec ? recTag(options.bookRecName) : []),
  ];
  // a bookmark tag that is also one of the fic's AO3 tags, or a tag the reader typed, is not a spoiler
  const notSpoilers = new Set(
    [
      ...ficTagsOf(work, EVERY_FIC_TAG),
      ...typedTags(options.entryTag),
      ...typedTags(options.bookCustomTags),
      ...recTag(options.journalRecName),
      ...recTag(options.bookRecName),
    ].map(norm),
  );
  // "No Archive Warnings Apply" says there is none to give
  // an Explicit rating is a content warning too
  const explicit = /^explicit$/i.test(work.tags?.rating ?? '') ? ['Explicit'] : [];
  const warnings = options.bookWarnings
    ? sameOnce([...explicit, ...(work.warnings ?? []).filter((w) => !/^no archive warnings/i.test(w))])
    : [];
  return {
    bookWarnings: warnings,
    spoilers: sameOnce(bookmarked).filter((tag) => !notSpoilers.has(norm(tag))),
    rating: typeof rated === 'number' ? rated : null,
    ratingConflict: rated === 'conflict',
    entry: journal ? text : null,
    // each tag once, case aside - Hardcover would read Fluff and fluff as the one tag
    tags: sameOnce(tags),
    lists: [...new Set(lists)],
    // the book's tags, as chosen on the Library entries page; null when none of them is asked for
    bookTags: anyKind(book) || warnings.length > 0 || options.bookBookmarkTags || options.useBookTags || options.bookRecTag ? sameOnce(onBook) : null,
  };
}

/** a short, steady fingerprint - FNV-1a, 32 bits - for telling whether something changed */
export function fingerprint(value: unknown): string {
  const text = JSON.stringify(value);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** whether fics already on the profile keep their journal entries' tags as they were */
function keepsJournalTags(options: SyncOptions): boolean {
  return !!options.keepJournalTags && !options.onlyNew;
}

/** whether fics already on the profile keep their books' tags as they were */
function keepsBookTags(options: SyncOptions): boolean {
  return !!options.keepBookTags && !options.onlyNew;
}

/** the spoilers among some tags, only when there are any - so a print with none is what it always was */
function spoilerMarks(payload: Payload, tags: string[]): string[][] {
  const marked = tags.filter((tag) => isSpoiler(payload, tag));
  return marked.length ? [marked] : [];
}

/** what the book's tags print as: as they always did, plus spoiler marks and warnings only when there are any */
function bookPrint(payload: Payload): unknown {
  const tags = payload.bookTags ?? [];
  const extra = [...spoilerMarks(payload, tags), ...((payload.bookWarnings ?? []).length ? [{ warnings: payload.bookWarnings }] : [])];
  return extra.length ? [tags, ...extra] : tags;
}

function fieldPrints(payload: Payload, options: SyncOptions): Record<string, string> {
  return {
    rating: fingerprint(payload.rating),
    // private notes were taken out (Hardcover shows them nowhere); kept as they always printed when
    // unasked, so a fic synced before is not sent again for it
    notes: fingerprint(null),
    privacy: fingerprint(options.entryPrivacy),
    journal: fingerprint(payload.entry === null ? null : [payload.entry, payload.tags, options.journalPrivacy, ...spoilerMarks(payload, payload.tags)]),
    lists: fingerprint([payload.lists, options.listPrivacy]),
    // only when asked for: a new key would change every fic's fingerprint and send them all again
    ...(payload.bookTags === null ? {} : { ficTags: fingerprint(bookPrint(payload)) }),
    // Read, as every sync before the choice was, adds nothing - or every fic would be sent again
    ...((options.status ?? STATUS_READ) === STATUS_READ ? {} : { status: fingerprint(options.status) }),
    // tags held back from fics already on the profile: turning that off again looks at every fic once more
    ...(keepsJournalTags(options) ? { heldJournalTags: 'held' } : {}),
    ...(keepsBookTags(options) ? { heldBookTags: 'held' } : {}),
  };
}

// endregion

// region which fics, in which order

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
      (ticked ? ticked.has(work.id) : options.scope === 'all' || work.bookmark_rec),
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

/** the order fics are worked through: which get one of the day's new books first, and whose profile entries go in first */
export function creationOrder(works: Bookmark[], options: SyncOptions): Bookmark[] {
  const bookmarked = (w: Bookmark) => w.date_bookmarked || '';
  const byDate = (a: Bookmark, b: Bookmark) => bookmarked(b).localeCompare(bookmarked(a));
  const sorted = [...works];
  if (options.createOrder === 'oldest') return sorted.sort((a, b) => byDate(b, a));
  if (options.createOrder === 'newest') return sorted.sort(byDate);
  const rated = (w: Bookmark) => (typeof ratingFromTags(w.bookmark_tags ?? []) === 'number' ? 1 : 0);
  return sorted.sort(
    (a, b) => Number(!!b.bookmark_rec) - Number(!!a.bookmark_rec) || rated(b) - rated(a) || byDate(a, b),
  );
}

// endregion

// region GraphQL literals

/** a value written into a query - keys bare, strings escaped - for aliased batches */
export function gql(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(gql).join(', ')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${gql(v)}`)
    .join(', ')}}`;
}

interface Op {
  field: string;
  done: (result: Record<string, unknown> | null, error: string) => void;
}

/** mutations sent `BATCH` to a request, each an aliased field - each still counted by Hardcover */
class Batch {
  private ops: Op[] = [];
  constructor(private readonly api: HardcoverApi) {}

  add(field: string, done: Op['done']): Promise<void> | void {
    this.ops.push({ field, done });
    if (this.ops.length >= BATCH) return this.flush();
  }

  async flush(): Promise<void> {
    while (this.ops.length) {
      const ops = this.ops.splice(0, BATCH);
      const query = `mutation { ${ops.map((op, i) => `m${i}: ${op.field}`).join(' ')} }`;
      try {
        const data = await this.api.query<Record<string, Record<string, unknown> | null>>(query, {}, ops.length);
        ops.forEach((op, i) => op.done(data?.[`m${i}`] ?? null, ''));
      } catch (error) {
        if (error instanceof HardcoverStopped) throw error;
        // one refused field fails the request: send each alone, so the others still land
        if (ops.length === 1) ops[0].done(null, describe(error));
        else for (const op of ops) await this.one(op);
      }
    }
  }

  private async one(op: Op): Promise<void> {
    try {
      const data = await this.api.query<Record<string, Record<string, unknown> | null>>(`mutation { m0: ${op.field} }`);
      op.done(data?.['m0'] ?? null, '');
    } catch (error) {
      if (error instanceof HardcoverStopped) throw error;
      op.done(null, describe(error));
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const norm = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

// endregion

interface Found {
  id: number;
  slug: string;
}

interface UserBook {
  id: number;
  book_id: number;
  status_id: number | null;
  rating: number | null;
  privacy_setting_id: number | null;
}

/**
 * One sync. Built per run and thrown away: it holds the library store, the API and the file.
 */
export class HardcoverSync {
  private file!: SyncFile;
  private filing: Filing | null = null;
  /** works whose book this sync made - filed already, so never looked at again in the same sync */
  private readonly madeNow = new Set<string>();
  private readonly result: SyncResult;
  /** the status every fic is set to - Read for options saved before the choice */
  private get status(): ReadingStatus {
    return READING_STATUSES.some((s) => s.id === this.options.status) ? this.options.status : STATUS_READ;
  }

  constructor(
    private readonly api: HardcoverApi,
    private readonly store: LibraryStore,
    private readonly account: HardcoverAccount,
    private readonly options: SyncOptions,
    private readonly report: SyncReport,
    private readonly now: () => number = () => Date.now(),
  ) {
    // every request Hardcover refused, in the sync's log with its status and what Hardcover said
    api.onFailure = (line) => this.report.line(line);
    // Hardcover asking us to slow down can hold a sync a minute or more: said, so it never looks stuck
    api.onWaiting = (seconds) => {
      this.report.line(`Hardcover asked FicFairy to slow down - waiting ${seconds} seconds before carrying on.`);
      this.stage(`Waiting ${seconds} seconds - Hardcover asked FicFairy to slow down`);
    };
    this.result = {
      at: new Date(now()).toISOString(),
      finished: false,
      considered: 0,
      unchanged: 0,
      skipped: 0,
      skippedIds: [],
      made: 0,
      updated: 0,
      booksMade: 0,
      addedIds: [],
      updatedIds: [],
      booksMadeIds: [],
      describedIds: [],
      filedIds: [],
      seriesAddedIds: [],
      limitReached: false,
      waiting: [],
      failures: [],
      ratingConflicts: [],
      notFiled: [],
    };
  }

  get summary(): SyncResult {
    return this.result;
  }

  /** the file as this sync left it */
  /** a step with no count to show yet - the bar moves to it at once, so a slow request never looks stuck */
  private stage(label: string): void {
    this.report.progress(0, 0, label);
  }

  get syncFile(): SyncFile | null {
    return this.file ?? null;
  }

  async run(index: Iterable<Bookmark>): Promise<SyncResult> {
    const say = (text: string) => this.report.line(text);
    this.stage('Reading what was synced before');
    this.file = readSyncFile(await this.store.read(syncFilePath(this.account.id)), this.account);
    this.file.account = { id: this.account.id, username: this.account.username };
    try {
      const works = worksToSync(index, this.options);
      this.result.considered = works.length;
      say(`${works.length} fics to sync with Hardcover as ${this.account.username}.`);

      await this.fillSlugs();
      const payloads = new Map(works.map((w) => [w.id!, payloadFor(w, this.options)]));
      for (const work of works) {
        if (payloads.get(work.id!)!.ratingConflict) {
          this.result.ratingConflicts.push({ id: work.id!, title: work.title, error: 'more than one rating tag' });
          say(`work ${work.id}: more than one rating tag (${(work.bookmark_tags ?? []).filter(isRatingTag).join(', ')}) - no rating sent`);
        }
      }

      // asked to add only what is new: a fic already on the profile is left exactly as it is
      let found: Map<string, Found> | null = null;
      let candidates = works;
      if (this.options.onlyNew && works.length) {
        found = await this.findBooks(works);
        this.stage('Checking which fics are already on your Hardcover');
        const there = await this.onProfile([...new Set([...found.values()].map((b) => b.id))]);
        candidates = works.filter((w) => !(found!.has(w.id!) && there.has(found!.get(w.id!)!.id)));
        this.result.skippedIds = works.filter((w) => !candidates.includes(w)).map((w) => w.id!);
        this.result.skipped = this.result.skippedIds.length;
        if (this.result.skipped) say(`${this.result.skipped} skipped (already in your Hardcover).`);
      }

      // a fic whose book is known and whose data has not changed costs nothing
      const todo = candidates.filter((w) => {
        const known = this.file.works[w.id!];
        return !known || known.sent !== fingerprint(fieldPrints(payloads.get(w.id!)!, this.options));
      });
      this.result.unchanged = candidates.length - todo.length;
      if (this.result.unchanged) say(`${this.result.unchanged} fics unchanged since they were last synced - passed over.`);
      if (!todo.length) {
        await this.fillDescriptions(candidates, new Set());
        this.result.finished = true;
        return this.result;
      }

      const books = found ?? (await this.findBooks(todo));
      const missing = todo.filter((w) => !books.has(w.id!));
      if (missing.length) await this.makeBooks(missing, books);

      // profile entries go in the same order fics are added in, so a sync stopped part-way has done the ones that matter most
      const ready = creationOrder(todo, this.options).filter((w) => books.has(w.id!));
      await this.syncEntries(ready, books, payloads);
      await this.fillDescriptions(candidates, new Set(todo.map((w) => w.id!)));
      // the last chance in this sync for a new book's page address - asked only if one is missing
      await this.fillSlugs();
      this.result.finished = true;
      return this.result;
    } catch (error) {
      if (!(error instanceof HardcoverStopped)) throw error;
      say('Stopped. Everything synced so far is kept.');
      return this.result;
    } finally {
      this.file.last = this.result;
      await this.save();
    }
  }

  // region finding and making fic pages

  /** the books already known (this file) or found on Hardcover by exact title and author */
  /**
   * The book page address of every synced fic saved without one - a brand-new book Hardcover had
   * not finished setting up - so the Works tab's icon can open its page. One request per
   * LOOKUP_CHUNK of them, none when every address is known.
   */
  private async fillSlugs(): Promise<void> {
    const missing = Object.values(this.file.works).filter((w) => w.book_id && !w.slug);
    if (missing.length) this.stage('Finding the Hardcover page of each fic');
    for (const group of chunks(missing, LOOKUP_CHUNK)) {
      const data = await this.api.query<{ books: { id: number; slug: string | null }[] }>(
        'query ($ids: [Int!]) { books(where: {id: {_in: $ids}}) { id slug } }',
        { ids: [...new Set(group.map((w) => w.book_id))] },
      );
      for (const row of data.books ?? []) {
        if (!row.slug) continue;
        for (const work of group) if (work.book_id === row.id) work.slug = row.slug;
      }
    }
  }

  private async findBooks(works: Bookmark[]): Promise<Map<string, Found>> {
    const books = new Map<string, Found>();
    const unknown: Bookmark[] = [];
    for (const work of works) {
      const known = this.file.works[work.id!];
      if (known?.book_id) books.set(work.id!, { id: known.book_id, slug: known.slug ?? '' });
      else unknown.push(work);
    }
    if (!unknown.length) return books;
    this.report.line(`Looking for ${unknown.length} fics on Hardcover...`);
    let done = 0;
    this.report.progress(0, unknown.length, 'Looking for fics on Hardcover');
    for (const group of chunks(unknown, LOOKUP_CHUNK)) {
      const titles = [...new Set(group.map((w) => w.title))];
      type Row = { id: number; slug: string; title: string; contributions: { author: { name: string } | null }[] };
      const data = await this.api.query<{ books: Row[] }>(
        'query ($titles: [String!]) { books(where: {title: {_in: $titles}}, limit: 1000) { id slug title contributions { author { name } } } }',
        { titles },
      );
      for (const work of group) {
        const row = (data.books ?? []).find((b) => sameBook(b.title, b.contributions.map((c) => c.author?.name ?? ''), work));
        if (row) books.set(work.id!, { id: row.id, slug: row.slug ?? '' });
      }
      done += group.length;
      this.report.progress(done, unknown.length, 'Looking for fics on Hardcover');
    }
    const found = unknown.filter((w) => books.has(w.id!)).length;
    this.report.line(`${found} of ${unknown.length} found on Hardcover.`);
    return books;
  }

  /** how many new books this account may still make today - never more than Hardcover allows */
  private async allowance(): Promise<number> {
    const since = new Date(this.now() - DAY_MS).toISOString();
    const data = await this.api.query<{ books_aggregate: { aggregate: { count: number } } }>(
      'query ($me: Int!, $since: timestamp!) { books_aggregate(where: {created_by_user_id: {_eq: $me}, created_at: {_gte: $since}}) { aggregate { count } } }',
      { me: this.account.id, since },
    );
    const theirs = data.books_aggregate?.aggregate?.count ?? 0;
    const ours = Object.values(this.file.works).filter(
      (w) => w.created_at && Date.parse(w.created_at) >= this.now() - DAY_MS,
    ).length;
    const made = Math.max(theirs, ours);
    this.report.line(
      `This Hardcover account has made ${made} new book${made === 1 ? '' : 's'} in the last 24 hours - ` +
        `${Math.max(0, DAILY_NEW_BOOKS - made)} more can be made today.`,
    );
    return Math.max(0, DAILY_NEW_BOOKS - made);
  }

  private async makeBooks(missing: Bookmark[], books: Map<string, Found>): Promise<void> {
    const say = (text: string) => this.report.line(text);
    if (!this.options.create) {
      for (const work of missing) {
        this.result.waiting.push({ id: work.id!, title: work.title, error: 'not on Hardcover' });
      }
      say(`${missing.length} fics are not on Hardcover, and adding them to Hardcover's database was not asked for.`);
      return;
    }
    this.stage('Checking how many fics can be added to Hardcover today');
    let left = await this.allowance();
    const order = creationOrder(missing, this.options);
    let done = 0;
    for (const work of order) {
      done++;
      if (left <= 0) {
        this.result.waiting.push({ id: work.id!, title: work.title, error: 'daily limit reached' });
        continue;
      }
      this.report.progress(done - 1, order.length, `Adding fics to Hardcover's database - ${work.title}`);
      // the search catches what the exact lookup could not - a title written a little differently
      const searched = await this.search(work);
      if (searched) {
        books.set(work.id!, searched);
      } else {
        const made = await this.makeBook(work);
        if (made === 'throttled') {
          // Hardcover says the limit is reached: stop making at once, never ask again today
          left = 0;
          this.result.limitReached = true;
          this.result.waiting.push({ id: work.id!, title: work.title, error: 'daily limit reached' });
          say("Hardcover says the daily limit for new books is reached - no more fics will be added to Hardcover's database today.");
          continue;
        }
        if (made) {
          books.set(work.id!, made.found);
          if (made.created) {
            left--;
            this.result.booksMade++;
            this.result.booksMadeIds!.push(work.id!);
            if (!left) this.result.limitReached = true;
          }
        }
      }
      this.report.progress(done, order.length, 'Adding fics to Hardcover\'s database');
    }
    if (this.result.booksMade) say(`${this.result.booksMade} ${this.result.booksMade === 1 ? 'fic was' : 'fics were'} newly added to Hardcover's database by FicFairy.`);
    if (this.result.limitReached && this.result.waiting.length) {
      say(
        `Daily limit reached: ${this.result.waiting.length} more could not be added to Hardcover's database ` +
          `(Hardcover allows ${DAILY_NEW_BOOKS} new books a day). Sync again tomorrow to add the rest.`,
      );
    }
  }

  private async search(work: Bookmark): Promise<Found | null> {
    try {
      const data = await this.api.query<{ search: { results: unknown } }>(
        'query ($q: String!) { search(query: $q, query_type: "Book", per_page: 10) { results } }',
        { q: work.title },
      );
      const hits = ((data.search?.results as { hits?: { document?: Record<string, unknown> }[] })?.hits ?? [])
        .map((hit) => hit.document ?? {});
      for (const doc of hits) {
        const names = Array.isArray(doc['author_names']) ? (doc['author_names'] as string[]) : [];
        if (sameBook(String(doc['title'] ?? ''), names, work)) {
          return { id: Number(doc['id']), slug: String(doc['slug'] ?? '') };
        }
      }
    } catch (error) {
      if (error instanceof HardcoverStopped) throw error;
      this.report.line(`work ${work.id}: Hardcover's search did not answer (${describe(error)}) - looked up by title only`);
    }
    return null;
  }

  /** an author for each of the fic's authors: one the sync made, a fan fiction author of that name, or a new one */
  private async authorsFor(work: Bookmark): Promise<number[]> {
    const names = (work.authors ?? []).filter((name) => name && name !== 'Anonymous');
    const unknown = names.filter((name) => !this.file.authors[name]);
    if (unknown.length) {
      type Row = { id: number; name: string; contributions: { id: number }[] };
      const data = await this.api.query<{ authors: Row[] }>(
        'query ($names: [String!]) { authors(where: {name: {_in: $names}}, limit: 100) { id name contributions(where: {book: {book_category_id: {_eq: 5}}}, limit: 1) { id } } }',
        { names: unknown },
      );
      for (const name of unknown) {
        // only an author already writing fan fiction: a published author of the same name is not this one
        const row = (data.authors ?? []).find((a) => a.name === name && a.contributions?.length);
        if (row) {
          this.file.authors[name] = row.id;
          continue;
        }
        const made = await this.api.query<{ insert_author: { id: number | null; errors: string[] | null } }>(
          `mutation { insert_author(object: ${gql({ name })}) { id errors } }`,
        );
        if (made.insert_author?.id) this.file.authors[name] = made.insert_author.id;
      }
    }
    return names.map((name) => this.file.authors[name]).filter((id): id is number => !!id);
  }

  /** how Hardcover's fan fiction is filed - asked once a sync, only when a fic page is to be made */
  private async fanFictionFiling(): Promise<Filing> {
    if (this.filing) return this.filing;
    type Row = { literary_type_id: number | null; editions: { reading_format_id: number | null; edition_format: string | null }[] };
    try {
      const data = await this.api.query<{ books: Row[] }>(
        `query { books(where: {book_category_id: {_eq: ${FAN_FICTION}}}, order_by: {users_count: desc}, limit: ${FILING_SAMPLE}) { literary_type_id editions(limit: 3) { reading_format_id edition_format } } }`,
      );
      this.filing = filingFrom(data.books ?? []);
    } catch (error) {
      if (error instanceof HardcoverStopped) throw error;
      this.filing = DEFAULT_FILING;
    }
    const literary = LITERARY_TYPES[this.filing.literary_type_id] ?? `literary type ${this.filing.literary_type_id}`;
    const reading = READING_FORMATS[this.filing.reading_format_id] ?? `reading format ${this.filing.reading_format_id}`;
    this.report.line(
      `Fics added to Hardcover's database are filed as Fan Fiction, like Hardcover's own: ${literary}, ${reading}` +
        `${this.filing.edition_format ? `, edition format "${this.filing.edition_format}"` : ''}.`,
    );
    return this.filing;
  }

  private async makeBook(work: Bookmark): Promise<{ found: Found; created: boolean } | 'throttled' | null> {
    try {
      const authors = await this.authorsFor(work);
      type Made = {
        id: number | null;
        created: boolean | null;
        throttled: boolean | null;
        errors: string[] | null;
        edition: { book: { id: number; slug: string } | null } | null;
      };
      const filing = await this.fanFictionFiling();
      // made by title, as Hardcover's own Add book > Title does: no ISBN, the fic's title and authors
      const dto = {
        title: work.title,
        contributions: authors.map((author_id) => ({ author_id })),
        reading_format_id: filing.reading_format_id,
        edition_format: filing.edition_format || undefined,
        // a finished fic was released when AO3 last updated it
        release_date: isComplete(work) ? dateStamp(work.date_updated ?? '') || undefined : undefined,
      };
      const data = await this.api.query<{ insert_book: Made }>(
        `mutation { insert_book(edition: ${gql({ dto })}) { id created throttled errors edition { book { id slug } } } }`,
      );
      const made = data.insert_book;
      if (made?.throttled) return 'throttled';
      const book = made?.edition?.book;
      if (!book?.id) throw new HardcoverError((made?.errors ?? []).join('; ') || 'Hardcover made no book.');
      const created = made.created !== false;
      if (created) {
        // the description and category are not part of a new edition, so set straight after
        // the description, category and literary type are not part of a new edition, so set
        // straight after - and read back, so a page that did not end up as Fan Fiction is said
        type Updated = { errors: string[] | null; book: { book_category_id: number | null; slug: string | null } | null };
        const updated = await this.api.query<{ update_book: Updated }>(
          `mutation { update_book(id: ${book.id}, book: ${gql({
            dto: {
              description: descriptionFor(work),
              book_category_id: FAN_FICTION,
              literary_type_id: filing.literary_type_id,
              series: (await this.seriesFor(work, authors)) ?? undefined,
            },
          })}) { errors book { book_category_id slug } } }`,
        );
        // a new book's page address may only be set once the book is: this answer is the next chance
        if (!book.slug && updated.update_book?.book?.slug) book.slug = updated.update_book.book.slug;
        if (updated.update_book?.book?.book_category_id !== FAN_FICTION) {
          const why = (updated.update_book?.errors ?? []).join('; ');
          this.result.notFiled!.push({ id: work.id!, title: work.title, error: why || 'not in the Fan Fiction category' });
          this.report.line(`work ${work.id}: added to Hardcover's database, but not filed as Fan Fiction${why ? ` (${why})` : ''} - set it by hand on Hardcover`);
        }
        this.track(work.id!, { book_id: book.id, slug: book.slug ?? '', created_at: new Date(this.now()).toISOString(), described: true });
        this.madeNow.add(work.id!);
        this.report.line(`work ${work.id}: added ${work.title} to Hardcover's database`);
      }
      return { found: { id: book.id, slug: book.slug ?? '' }, created };
    } catch (error) {
      if (error instanceof HardcoverStopped) throw error;
      this.fail(work, `could not add it to Hardcover's database: ${describe(error)}`);
      return null;
    }
  }

  /**
   * The series a fic is part of on AO3, as Hardcover's book series: one the sync made or used
   * before, one of that name by one of the fic's authors, or a new one. A series that cannot be
   * made is left off, said in the log - the book is still made.
   */
  private async seriesFor(work: Bookmark, authors: number[]): Promise<{ series_id: number; position?: number }[] | null> {
    const parts = (work.series ?? []).filter((s) => s.id && s.title);
    if (!parts.length) return null;
    const known = (this.file.series ??= {});
    const out: { series_id: number; position?: number }[] = [];
    for (const part of parts) {
      try {
        let id = known[part.id];
        if (!id && authors.length) {
          const data = await this.api.query<{ series: { id: number }[] }>(
            'query ($name: String!, $authors: [Int!]) { series(where: {name: {_eq: $name}, author_id: {_in: $authors}}, limit: 1) { id } }',
            { name: part.title, authors },
          );
          id = data.series?.[0]?.id ?? 0;
        }
        if (!id) {
          const made = await this.api.query<{ insert_serie: { id: number | null; errors: string[] | null } }>(
            `mutation { insert_serie(object: ${gql({ name: part.title, author_id: authors[0] })}) { id errors } }`,
          );
          id = made.insert_serie?.id ?? 0;
          if (!id) throw new HardcoverError((made.insert_serie?.errors ?? []).join('; ') || 'Hardcover made no series.');
          this.report.line(`work ${work.id}: added the series ${part.title} to Hardcover's database`);
        }
        known[part.id] = id;
        out.push(part.part ? { series_id: id, position: part.part } : { series_id: id });
      } catch (error) {
        if (error instanceof HardcoverStopped) throw error;
        this.report.line(`work ${work.id}: could not add it to the series ${part.title} on Hardcover (${describe(error)})`);
      }
    }
    return out.length ? out : null;
  }

  /**
   * A fic's book already on Hardcover is filed as a made one is - its description when it has
   * none, and the Fan Fiction category - **only when its author is the fic's**, so a published
   * book of the same title is never touched. Editing an existing book, not making one, so none of
   * it counts toward the 50 a day. Each book is looked at once (`described`), so a sync after
   * costs nothing.
   */
  private async fillDescriptions(works: Bookmark[], changed: Set<string>): Promise<void> {
    // a fic changed since its last sync is looked at again: it may have joined a series
    const targets = works.filter((w) => {
      const known = this.file.works[w.id!];
      return known?.book_id && !this.madeNow.has(w.id!) && (!known.described || changed.has(w.id!));
    });
    if (!targets.length) return;
    type Row = {
      id: number;
      title: string;
      description: string | null;
      book_category_id: number | null;
      contributions: { author: { id: number; name: string } | null }[];
      book_series: { id: number }[];
    };
    const batch = new Batch(this.api);
    let described = 0;
    let filed = 0;
    let checked = 0;
    for (const group of chunks(targets, LOOKUP_CHUNK)) {
      this.report.progress(checked, targets.length, 'Checking fics already on Hardcover');
      checked += group.length;
      const ids = [...new Set(group.map((w) => this.file.works[w.id!].book_id))];
      const data = await this.api.query<{ books: Row[] }>(
        'query ($ids: [Int!]) { books(where: {id: {_in: $ids}}) { id title description book_category_id contributions { author { id name } } book_series { id } } }',
        { ids },
      );
      const rows = new Map((data.books ?? []).map((b) => [b.id, b]));
      for (const work of group) {
        const record = this.file.works[work.id!];
        const row = rows.get(record.book_id);
        if (!row) continue; // not read: asked about again next time
        const names = (row.contributions ?? []).map((c) => c.author?.name ?? '');
        if (!sameBook(row.title ?? '', names, work)) {
          record.described = true;
          this.report.line(`work ${work.id}: its book on Hardcover is not by ${(work.authors ?? []).join(', ') || 'the same author'} - its description and category left alone`);
          continue;
        }
        const dto: { description?: string; book_category_id?: number; series?: { series_id: number; position?: number }[] } = {};
        const description = descriptionFor(work);
        if (!(row.description ?? '').trim() && description.trim()) dto.description = description;
        if (row.book_category_id !== FAN_FICTION) dto.book_category_id = FAN_FICTION;
        if ((work.series ?? []).length && !(row.book_series ?? []).length) {
          // the series is the book's own author's - never a new author made for it
          const mine = new Set((work.authors ?? []).map(norm));
          const authors = (row.contributions ?? []).filter((c) => c.author && mine.has(norm(c.author.name))).map((c) => c.author!.id);
          const series = await this.seriesFor(work, authors);
          if (series) {
            dto.series = series;
            row.book_series = series.map((x) => ({ id: x.series_id }));
          }
        }
        if (!Object.keys(dto).length) {
          record.described = true;
          continue;
        }
        // a second fic on the same book is not sent again
        if (dto.description) row.description = dto.description;
        row.book_category_id = FAN_FICTION;
        await batch.add(
          `update_book(id: ${record.book_id}, book: ${gql({ dto })}) { errors book { id } }`,
          (answer, error) => {
            const why = error || ((answer?.['errors'] as string[] | null) ?? []).join('; ');
            if (why || !answer) {
              const what = [dto.description && 'a description', dto.book_category_id && 'the Fan Fiction category', dto.series && 'its series'].filter(Boolean).join(', ');
              this.report.line(`work ${work.id}: its book on Hardcover could not be given ${what}${why ? ` (${why})` : ''}`);
              return;
            }
            record.described = true;
            if (dto.description) {
              this.result.describedIds!.push(work.id!);
              described++;
            }
            if (dto.book_category_id) {
              this.result.filedIds!.push(work.id!);
              filed++;
            }
            if (dto.series) this.result.seriesAddedIds!.push(work.id!);
          },
        );
      }
    }
    await batch.flush();
    if (described) this.report.line(`${described} ${described === 1 ? 'book' : 'books'} already on Hardcover had no description - added the fic's.`);
    const joined = this.result.seriesAddedIds!.length;
    if (joined) this.report.line(`${joined} ${joined === 1 ? 'book' : 'books'} already on Hardcover added to the fic's series.`);
    if (filed) this.report.line(`${filed} ${filed === 1 ? 'book' : 'books'} already on Hardcover moved into the Fan Fiction category.`);
  }

  // endregion

  // region the profile entry, the note and the lists

  private async syncEntries(works: Bookmark[], books: Map<string, Found>, payloads: Map<string, Payload>): Promise<void> {
    if (!works.length) return;
    this.report.line(`Syncing ${works.length} profile entries...`);
    const lists = await this.ensureLists(works, payloads);
    const batch = new Batch(this.api);
    let done = 0;
    for (const group of chunks(works, LOOKUP_CHUNK)) {
      this.report.progress(done, works.length, 'Syncing profile entries - reading what is on your Hardcover profile');
      const ids = group.map((w) => books.get(w.id!)!.id);
      const entries = await this.userBooks(ids);
      // asked to leave the tags of fics already on the profile: which those are, before this sync writes anything
      const existing = this.holdsTags ? new Set([...entries.keys(), ...(await this.journaled(ids))]) : new Set<number>();
      const notes = await this.notes(group, ids);
      const listed = await this.listed(ids, [...lists.values()]);
      const tagged = await this.bookTagsOf(
        group.filter((w) => !(keepsBookTags(this.options) && existing.has(books.get(w.id!)!.id))),
        books,
        payloads,
      );
      for (const work of group) {
        const book = books.get(work.id!)!;
        const there = existing.has(book.id);
        await this.syncOne(work, book, payloads.get(work.id!)!, entries, notes, listed, lists, batch, tagged, {
          journal: there && keepsJournalTags(this.options),
          book: there && keepsBookTags(this.options),
        });
        done++;
        this.report.progress(done, works.length, 'Syncing profile entries');
      }
      await batch.flush();
      await this.save();
    }
  }

  private async ensureLists(works: Bookmark[], payloads: Map<string, Payload>): Promise<Map<string, number>> {
    const wanted = new Set<string>();
    for (const work of works) for (const name of payloads.get(work.id!)!.lists) wanted.add(name);
    const lists = new Map<string, number>();
    if (!wanted.size) return lists;
    type Row = { id: number; name: string };
    const data = await this.api.query<{ lists: Row[] }>(
      'query ($me: Int!) { lists(where: {user_id: {_eq: $me}}, limit: 1000) { id name } }',
      { me: this.account.id },
    );
    for (const name of wanted) {
      const row = (data.lists ?? []).find((l) => norm(l.name) === norm(name));
      if (row) {
        lists.set(name, row.id);
        continue;
      }
      const made = await this.api.query<{ insert_list: { id: number | null; errors: string[] | null } }>(
        `mutation { insert_list(object: ${gql({ name, privacy_setting_id: this.options.listPrivacy, description: 'Synced from FicFairy' })}) { id errors } }`,
      );
      if (made.insert_list?.id) {
        lists.set(name, made.insert_list.id);
        this.report.line(`Made the Hardcover list ${name}.`);
      }
    }
    for (const [name, id] of lists) this.file.lists[name] = id;
    return lists;
  }

  /**
   * The books, of those given, already on the reader's Hardcover profile: a status in their library,
   * or any reading journal entry - one request each per LOOKUP_CHUNK.
   */
  /** whether fics already on the profile keep their tags - never asked when they are skipped outright */
  private get holdsTags(): boolean {
    return keepsJournalTags(this.options) || keepsBookTags(this.options);
  }

  private async onProfile(bookIds: number[]): Promise<Set<number>> {
    const there = new Set<number>();
    for (const ids of chunks(bookIds, LOOKUP_CHUNK)) {
      for (const id of (await this.userBooks(ids)).keys()) there.add(id);
      for (const id of await this.journaled(ids)) there.add(id);
    }
    return there;
  }

  /** the books, of at most LOOKUP_CHUNK given, the reader has any reading journal entry for */
  private async journaled(bookIds: number[]): Promise<Set<number>> {
    const data = await this.api.query<{ reading_journals: { book_id: number }[] }>(
      'query ($me: Int!, $ids: [Int!]) { reading_journals(where: {user_id: {_eq: $me}, book_id: {_in: $ids}}, distinct_on: book_id, limit: 100) { book_id } }',
      { me: this.account.id, ids: bookIds },
    );
    return new Set((data.reading_journals ?? []).map((row) => row.book_id));
  }

  private async userBooks(bookIds: number[]): Promise<Map<number, UserBook>> {
    const data = await this.api.query<{ user_books: UserBook[] }>(
      'query ($me: Int!, $ids: [Int!]) { user_books(where: {user_id: {_eq: $me}, book_id: {_in: $ids}}) { id book_id status_id rating privacy_setting_id } }',
      { me: this.account.id, ids: bookIds },
    );
    return new Map((data.user_books ?? []).map((row) => [row.book_id, row]));
  }

  /** the sync's own journal notes, by book - found by the mark the sync put on them */
  private async notes(works: Bookmark[], bookIds: number[]): Promise<Map<number, number>> {
    const found = new Map<number, number>();
    const unknown = works.filter((w) => !this.file.works[w.id!]?.journal_id);
    if (!unknown.length) return found;
    type Row = { id: number; book_id: number; custom: Record<string, unknown> | null };
    const data = await this.api.query<{ reading_journals: Row[] }>(
      'query ($me: Int!, $ids: [Int!]) { reading_journals(where: {user_id: {_eq: $me}, book_id: {_in: $ids}, event: {_eq: "note"}}, limit: 100) { id book_id custom } }',
      { me: this.account.id, ids: bookIds },
    );
    for (const row of data.reading_journals ?? []) {
      if (row.custom && row.custom[NOTE_MARK]) found.set(row.book_id, row.id);
    }
    return found;
  }

  /** what is on the sync's lists already, so nothing is added twice */
  /**
   * the tags this account already gave each book whose fic tags are to be sent, so sending ours
   * keeps them - only for the fics whose tags changed since they were last sent
   */
  /**
   * the name Hardcover gives its Content Warnings tag category, read once a sync from its own list
   * (the docs name it nowhere exactly); "Content Warning" when the list cannot be read
   */
  private warningCategoryRead: Promise<string> | null = null;
  private warningCategory(): Promise<string> {
    this.warningCategoryRead ??= this.api
      .query<{ tag_categories: { category: string | null; slug: string | null }[] }>('query { tag_categories(limit: 50) { category slug } }', {})
      .then((data) => {
        const found = (data.tag_categories ?? []).find((c) => /warning/i.test(`${c.category ?? ''} ${c.slug ?? ''}`) && c.category);
        return found?.category ?? 'Content Warning';
      })
      .catch(() => 'Content Warning');
    return this.warningCategoryRead;
  }

  private async bookTagsOf(group: Bookmark[], books: Map<string, Found>, payloads: Map<string, Payload>): Promise<Map<number, BookTag[]>> {
    const found = new Map<number, BookTag[]>();
    const ids = group
      .filter((w) => {
        const tags = payloads.get(w.id!)!.bookTags;
        return tags !== null && this.file.works[w.id!]?.fields?.['ficTags'] !== fingerprint(bookPrint(payloads.get(w.id!)!));
      })
      .map((w) => books.get(w.id!)!.id);
    if (!ids.length) return found;
    type Row = { taggable_id: number; spoiler: boolean; tag: { tag: string; tag_category: { category: string } | null } | null };
    const data = await this.api.query<{ taggings: Row[] }>(
      'query ($me: Int!, $ids: [bigint!]) { taggings(where: {user_id: {_eq: $me}, taggable_type: {_eq: "Book"}, taggable_id: {_in: $ids}}, limit: 1000) { taggable_id spoiler tag { tag tag_category { category } } } }',
      { me: this.account.id, ids },
    );
    for (const row of data.taggings ?? []) {
      if (!row.tag?.tag || !row.tag.tag_category?.category) continue;
      const id = Number(row.taggable_id);
      found.set(id, [...(found.get(id) ?? []), { tag: row.tag.tag, category: row.tag.tag_category.category, spoiler: !!row.spoiler }]);
    }
    for (const id of ids) if (!found.has(id)) found.set(id, []);
    return found;
  }

  private async listed(bookIds: number[], listIds: number[]): Promise<Map<string, number>> {
    const found = new Map<string, number>();
    if (!listIds.length) return found;
    type Row = { id: number; list_id: number; book_id: number };
    const data = await this.api.query<{ list_books: Row[] }>(
      'query ($lists: [Int!], $ids: [Int!]) { list_books(where: {list_id: {_in: $lists}, book_id: {_in: $ids}}, limit: 1000) { id list_id book_id } }',
      { lists: listIds, ids: bookIds },
    );
    for (const row of data.list_books ?? []) found.set(`${row.list_id}:${row.book_id}`, row.id);
    return found;
  }

  private async syncOne(
    work: Bookmark,
    book: Found,
    payload: Payload,
    entries: Map<number, UserBook>,
    notes: Map<number, number>,
    listed: Map<string, number>,
    lists: Map<string, number>,
    batch: Batch,
    tagged: Map<number, BookTag[]> = new Map(),
    /** on the profile before this sync, and the journal entry's or the book's tags to be left as they were */
    keep: { journal: boolean; book: boolean } = { journal: false, book: false },
  ): Promise<void> {
    const id = work.id!;
    const record = this.track(id, { book_id: book.id, slug: book.slug || this.file.works[id]?.slug || '' });
    const prints = fieldPrints(payload, this.options);
    const before = record.fields ?? {};
    // a field the bookmark has not changed since it was last sent is left as Hardcover has it,
    // so a change made by hand on Hardcover stays
    // a field whose tags were held back is kept as held, so it is sent with its tags once they may be added
    const held = (field: string) => `held:${prints[field]}`;
    const keeping = (field: string) => (field === 'journal' ? keep.journal : field === 'ficTags' ? keep.book : false);
    const changedSince = (field: string) => before[field] !== prints[field] && !(keeping(field) && before[field] === held(field));
    const changed: string[] = [];
    let failed = '';
    const fail = (what: string) => (error: string): void => {
      if (error) failed ||= `${what}: ${error}`;
    };
    const entry = entries.get(book.id);
    let made = false;

    if (!entry) {
      made = true;
      await batch.add(
        `insert_user_book(object: ${gql({
          book_id: book.id,
          status_id: this.status,
          rating: payload.rating ?? undefined,
          privacy_setting_id: this.options.entryPrivacy,
          // a bulk import: not posted to followers' feeds
          imported: true,
        })}) { id error }`,
        (result, error) => {
          if (error || !result?.['id']) {
            fail('profile entry')(error || String(result?.['error'] ?? 'not made'));
            return;
          }
          record.user_book_id = Number(result['id']);
        },
      );
      changed.push(statusWord(this.status));
      if (payload.rating !== null) changed.push('rating');
    } else {
      record.user_book_id = entry.id;
      const object: Record<string, unknown> = {};
      // never set a status again on an entry that has it: Read twice would read as reading it twice.
      // Read is set on any entry not Read, as it always was; another status only when it was just
      // chosen, so moving a fic on Hardcover by hand is kept
      const status = this.status;
      if (entry.status_id !== status && (status === STATUS_READ || changedSince('status'))) {
        object['status_id'] = status;
        changed.push(statusWord(status));
      }
      if (changedSince('rating') && payload.rating !== null && Number(entry.rating) !== payload.rating) {
        object['rating'] = payload.rating;
        changed.push('rating');
      }
      if (changedSince('privacy') && entry.privacy_setting_id !== this.options.entryPrivacy) {
        object['privacy_setting_id'] = this.options.entryPrivacy;
        changed.push('privacy');
      }
      if (Object.keys(object).length) {
        await batch.add(`update_user_book(id: ${entry.id}, object: ${gql(object)}) { id error }`, (result, error) =>
          fail('profile entry')(error || (result?.['error'] ? String(result['error']) : '')),
        );
      }
    }

    // the note: the sync's own, written once and updated in place - and never taken away when
    // journal entries are turned off; it is only no longer written
    const noteId = record.journal_id ?? notes.get(book.id);
    // a fic whose tags are left as they were: a new note carries none, and the sync's own note keeps its own
    const tags = keep.journal ? [] : payload.tags.map((tag) => ({ tag, category: 'Tag', spoiler: isSpoiler(payload, tag) }));
    if (payload.entry === null) {
      if (noteId) record.journal_id = noteId;
    } else if (!noteId) {
      await batch.add(
        `insert_reading_journal(object: ${gql({
          book_id: book.id,
          event: 'note',
          entry: payload.entry,
          privacy_setting_id: this.options.journalPrivacy,
          tags,
          custom: { [NOTE_MARK]: id },
        })}) { id errors }`,
        (result, error) => {
          if (error || !result?.['id']) {
            fail('journal note')(error || 'not made');
            return;
          }
          record.journal_id = Number(result['id']);
        },
      );
      changed.push('note');
    } else {
      record.journal_id = noteId;
      if (changedSince('journal')) {
        await batch.add(
          `update_reading_journal(id: ${noteId}, object: ${gql(
            keep.journal
              ? { entry: payload.entry, privacy_setting_id: this.options.journalPrivacy }
              : { entry: payload.entry, tags, privacy_setting_id: this.options.journalPrivacy },
          )}) { id errors }`,
          (_result, error) => fail('journal note')(error),
        );
        changed.push('note');
      }
    }

    // the fic's own tags on its book: ours added to whatever this account tagged it with already,
    // since sending tags sets the account's tags on the book - never taken away when turned off
    if (payload.bookTags !== null && !keep.book && changedSince('ficTags') && tagged.has(book.id)) {
      // a tag of ours already there takes our spoiler mark: bookmark tags always spoilers, the rest never
      const ours = new Set(payload.bookTags.map(norm));
      let remarked = false;
      const kept = tagged.get(book.id)!.map((t) => {
        if (norm(t.category) !== 'tag' || !ours.has(norm(t.tag))) return t;
        const spoiler = isSpoiler(payload, t.tag);
        if (spoiler !== t.spoiler) remarked = true;
        return { ...t, spoiler };
      });
      const have = new Set(kept.map((t) => `${norm(t.category)}:${norm(t.tag)}`));
      const added = payload.bookTags.filter((tag) => !have.has(`tag:${norm(tag)}`));
      // the archive warnings go under Content Warnings, in whatever Hardcover calls that category
      const warningCategory = payload.bookWarnings.length ? await this.warningCategory() : '';
      const warned = payload.bookWarnings.filter((w) => !have.has(`${norm(warningCategory)}:${norm(w)}`));
      if (added.length || warned.length || remarked) {
        const tags = [
          ...kept,
          ...added.map((tag) => ({ tag, category: 'Tag', spoiler: isSpoiler(payload, tag) })),
          ...warned.map((tag) => ({ tag, category: warningCategory, spoiler: false })),
        ];
        await batch.add(`upsert_tags(id: ${book.id}, type: "Book", tags: ${gql(tags)}) { tags { tag } }`, (_result, error) =>
          fail('book tags')(error),
        );
        changed.push('tags');
      }
    }

    // the lists: added where it is not yet; taken off only a list the sync itself put it on
    record.list_books ??= {};
    const wanted = new Set(payload.lists.map((name) => lists.get(name)).filter((x): x is number => !!x));
    for (const listId of wanted) {
      const there = listed.get(`${listId}:${book.id}`);
      if (there) continue;
      await batch.add(`insert_list_book(object: ${gql({ list_id: listId, book_id: book.id })}) { id }`, (result, error) => {
        if (error || !result?.['id']) {
            fail('list')(error || 'not added');
            return;
          }
        record.list_books![String(listId)] = Number(result['id']);
      });
      if (!changed.includes('lists')) changed.push('lists');
    }
    for (const [listId, listBookId] of Object.entries(record.list_books)) {
      const name = Object.entries(this.file.lists).find(([, idOf]) => String(idOf) === listId)?.[0];
      // only the rec list can stop applying - a fic stays a fic, and in its fandoms
      if (wanted.has(Number(listId)) || !this.options.useRecList || name !== this.options.recList.trim()) continue;
      await batch.add(`delete_list_book(id: ${listBookId}) { id }`, (_result, error) => {
        if (error) {
            fail('list')(error);
            return;
          }
        delete record.list_books![listId];
      });
      if (!changed.includes('lists')) changed.push('lists');
    }

    await batch.flush();
    if (failed) {
      this.fail(work, failed);
      return;
    }
    // what was sent, as it was sent: tags held back are marked so, and go up once new tags may be added
    record.fields = {
      ...prints,
      ...(keep.journal ? { journal: held('journal') } : {}),
      ...(keep.book && prints['ficTags'] ? { ficTags: held('ficTags') } : {}),
    };
    record.sent = fingerprint(prints);
    if (changed.length) {
      record.syncs = [...(record.syncs ?? []), { at: new Date(this.now()).toISOString(), did: made ? 'made' : 'updated', changed }];
      if (made) {
        this.result.made++;
        this.result.addedIds!.push(id);
      } else {
        this.result.updated++;
        this.result.updatedIds!.push(id);
      }
      this.report.line(`work ${id}: ${made ? 'added to' : 'updated on'} your Hardcover profile (${changed.join(', ')})`);
    }
  }

  // endregion

  private track(id: string, values: Partial<WorkSync> & { book_id: number }): WorkSync {
    const record = (this.file.works[id] ??= { book_id: values.book_id });
    Object.assign(record, Object.fromEntries(Object.entries(values).filter(([, v]) => v !== '' && v !== undefined)));
    return record;
  }

  private fail(work: Bookmark, error: string): void {
    this.result.failures.push({ id: work.id!, title: work.title, error });
    this.report.line(`work ${work.id}: ${error}`);
  }

  /** the file, written after every group of fics and at the end - a stopped sync keeps what it did */
  private async save(): Promise<void> {
    const text = JSON.stringify(this.file, null, 1);
    await this.store.write(syncFilePath(this.account.id), new Response(text, { headers: { 'content-type': 'application/json' } }));
  }
}

/** the same fic: the same title, and an author in common (or neither has one) */
export function sameBook(title: string, authors: readonly string[], work: Bookmark): boolean {
  if (norm(title) !== norm(work.title)) return false;
  const mine = new Set((work.authors ?? []).map(norm).filter(Boolean));
  const theirs = authors.map(norm).filter(Boolean);
  if (!mine.size || !theirs.length) return !mine.size && !theirs.length;
  return theirs.some((name) => mine.has(name));
}
