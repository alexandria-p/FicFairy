import type { SyncProblem } from './hardcover-sync';

/**
 * How History reads a Hardcover sync's record. The helper writes it (`run_hardcover`, its
 * `HardcoverRecord`), as it writes a run's, so History lists it; the helper passes over
 * `action: 'hardcover'` for floors and retries. What it could not sync is kept in `hardcover`
 * alone (`hardcover.run_info`), never in a run's `failures` - those are downloads.
 */

export const HARDCOVER_ACTION = 'hardcover';
export const HARDCOVER_ACTION_NAME = 'Sync with Hardcover';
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
  /** a reset: the works whose entries were taken off Hardcover and unlinked */
  reset?: string[];
  /** fics the sync could not sync - Hardcover refused, or a request failed */
  failures: SyncProblem[];
  waiting: SyncProblem[];
  ratingConflicts: SyncProblem[];
  notFiled: SyncProblem[];
  limitReached: boolean;
  /** when the record was last saved */
  savedAt: string;
}

export function isHardcoverRun(run: { action?: string }): boolean {
  return run.action === HARDCOVER_ACTION;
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
