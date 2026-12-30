import { describe, expect, it } from 'vitest';
import { Bookmark } from './bookmarks';
import { HardcoverAccount } from './hardcover';
import {
  DEFAULT_SYNC_OPTIONS,
  collectionListWorks,
  bookUrl,
  fandomsAmong,
  fandomsLeftOut,
  isSyncFile,
  readSyncFile,
  syncFilePath,
  typedTags,
  worksToSync,
} from './hardcover-sync';

/*
 * The sync itself runs on the helper and is tested there (`test_hardcover_sync.py`,
 * `test_hardcover_parity.py`); what is left here is what the page still works out itself.
 */

const ACCOUNT: HardcoverAccount = { id: 7, username: 'reader', allowed: true, checkedAt: 0 };

function work(id: string, extra: Partial<Bookmark> = {}): Bookmark {
  return {
    id,
    link: `https://archiveofourown.org/works/${id}`,
    title: `Fic ${id}`,
    authors: [`author${id}`],
    date_created: null,
    date_updated: '2026-01-01',
    fandoms: ['Heated Rivalry'],
    warnings: ['No Archive Warnings Apply'],
    tags: { rating: 'Explicit', categories: ['M/M'], relationships: ['A/B'], characters: ['A', 'B'], additional: ['Fluff'] },
    summary: 'A summary.',
    words: 1000,
    chapters_published: 1,
    chapters_total: 1,
    comments: 0,
    kudos: 0,
    bookmarks: 0,
    hits: 0,
    date_bookmarked: '2026-01-0' + (Number(id) % 9 || 1),
    bookmark_notes: '',
    bookmark_tags: [],
    bookmark_collections: [],
    bookmark_private: false,
    bookmark_rec: false,
    bookmarked: true,
    ...extra,
  };
}

describe('Hardcover sync, as the page sees it', () => {
  it('syncs indexed works only - recs alone when asked, or just the ticked ones', () => {
    const works = [
      work('1', { bookmark_rec: true }),
      work('2'),
      work('3', { bookmark_type: 'series bookmark' }),
      work('4', { unindexed: true }),
      work('5', { placeholder: true }),
    ];
    expect(worksToSync(works, DEFAULT_SYNC_OPTIONS).map((w) => w.id)).toEqual(['1', '2']);
    expect(worksToSync(works, { ...DEFAULT_SYNC_OPTIONS, scope: 'recs' }).map((w) => w.id)).toEqual(['1']);
    expect(worksToSync(works, { ...DEFAULT_SYNC_OPTIONS, workIds: ['2', '3'] }).map((w) => w.id)).toEqual(['2']);
    expect(worksToSync(works, { ...DEFAULT_SYNC_OPTIONS, workIds: ['4', '5'] })).toEqual([]);
  });

  it('reads the sync file one account at a time, and tells it apart from an index entry', () => {
    expect(syncFilePath(7)).toBe('hardcover/7.json');
    const text = JSON.stringify({ version: 1, account: ACCOUNT, lists: {}, authors: {}, works: { '1': { book_id: 2, slug: 'fic-1' } } });
    const file = readSyncFile(text, ACCOUNT);
    expect(file.works['1'].book_id).toBe(2);
    expect(bookUrl(file.works['1'])).toContain('/books/fic-1');
    expect(isSyncFile(JSON.parse(text))).toBe(true);
    expect(isSyncFile(work('1'))).toBe(false);
    // damaged, or none yet: an empty file for the account
    expect(readSyncFile('{not json', ACCOUNT).works).toEqual({});
    expect(readSyncFile(null, ACCOUNT).works).toEqual({});
  });

  it('counts the fandoms of the fics in a sync, most fics first, case aside', () => {
    const works = [work('1', { fandoms: ['Good Omens', 'Discworld'] }), work('2', { fandoms: ['good omens'] }), work('3', { fandoms: ['Hamlet'] })];
    expect(fandomsAmong(works)).toEqual([
      { name: 'Good Omens', count: 2 },
      { name: 'Discworld', count: 1 },
      { name: 'Hamlet', count: 1 },
    ]);
  });

  it('leaves works in progress out when only complete works are asked for, and so their fandoms', () => {
    const going = work('1', { fandoms: ['Hamlet'], chapters_published: 2, chapters_total: null });
    const done = work('2', { fandoms: ['Good Omens'], chapters_published: 1, chapters_total: 1 });
    const all = { ...DEFAULT_SYNC_OPTIONS, scope: 'all' as const };
    expect(worksToSync([going, done], all).length).toBe(2);
    const complete = worksToSync([going, done], { ...all, onlyComplete: true });
    expect(complete).toEqual([done]);
    expect(fandomsAmong(complete).map((f) => f.name)).toEqual(['Good Omens']);
  });

  it('sends each collection chosen as a list with the fics in the sync it holds, and its description', () => {
    const works = [work('1'), work('2'), work('3')];
    const collections = [
      { name: 'c1', work_ids: ['1', '3', '9'], description: 'About c1' },
      { name: 'c2', work_ids: ['9'] },
    ];
    expect(
      collectionListWorks(works, [{ collection: 'c1', list: ' My C1 ' }, { collection: 'c2', list: 'C2' }, { collection: 'gone', list: 'G' }], collections),
    ).toEqual([{ list: 'My C1', works: ['1', '3'], description: 'About c1' }]);
  });

  it('reads tags typed comma separated, each once', () => {
    expect(typedTags(' fluff, Fluff ,, angst')).toEqual(['fluff', 'angst']);
  });
});

describe('the fandoms a sync makes lists for', () => {
  it('sends the helper every fandom in the sync not ticked, whatever its case', () => {
    const works = [
      { id: '1', fandoms: ['Good Omens', 'Discworld'] },
      { id: '2', fandoms: ['Hamlet'] },
    ] as Bookmark[];
    expect(fandomsLeftOut(works, [])).toEqual(['Discworld', 'Good Omens', 'Hamlet']);
    expect(fandomsLeftOut(works, ['good omens', 'Elsewhere'])).toEqual(['Discworld', 'Hamlet']);
  });
});
