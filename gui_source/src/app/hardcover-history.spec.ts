import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStore } from './memory-store';
import { Jobs, RunHistory } from './jobs';
import { syncSettings } from './hardcover-history';
import { DEFAULT_SYNC_OPTIONS } from './hardcover-sync';
import { issueCount, issuesOf, issuesReport } from './issues';

/**
 * A Hardcover sync's record is the helper's (`run_hardcover`); History reads it as a run's, and
 * settles one left `running` by asking the helper, as for any run.
 */

describe('a Hardcover sync in History', () => {
  it('lists what it could not sync in the issues file, under its own headings', () => {
    const run = {
      hardcover: {
        failures: [{ id: '3', title: 'Three', error: 'refused' }],
        waiting: [{ id: '4', title: 'Four', error: 'daily limit reached' }],
        ratingConflicts: [],
        notFiled: [],
      },
    } as unknown as RunHistory;
    const issues = issuesOf(run);
    expect(issueCount(issues)).toBe(2);
    const text = issuesReport(issues);
    expect(text).toContain('## 1 fic that could not be synced with Hardcover');
    expect(text).toContain('3\thttps://archiveofourown.org/works/3\tThree\trefused');
    expect(text).toContain('## 1 fic waiting to be added to Hardcover');
    expect(text).not.toContain('could not be downloaded');
  });

  it('says what the sync was told to do', () => {
    // the defaults this was written against, before the owner chose new ones - the words are what is tested
    const before = { bookmarkTags: false, bookAo3Tags: false, bookBookmarkTags: false, bookRecTag: false, useRecList: true };
    expect(syncSettings({ ...DEFAULT_SYNC_OPTIONS, ...before, workCount: 3, journalPrivacy: 2 })).toEqual([
      '3 ticked fics',
      'rated from bookmark tags',
      'journal entries with the comment',
      'journal entries visible to your followers',
      'archive warnings as content warnings',
      'library entries visible to you only',
      'lists: "Fanfiction", "Fanfiction recs"',
    ]);
    expect(syncSettings({ ...DEFAULT_SYNC_OPTIONS, scope: 'recs', journal: false, create: false })).toContain('no journal entries');
  });
});

describe('a sync left running by a helper that went away', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is marked interrupted once the helper says it is not going, as a run is', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ active: ['b'] }))));
    const store = new MemoryStore();
    const record = (id: string) => JSON.stringify({ id, action: 'hardcover', status: 'running', started: '2026-12-28T10:00:00+00:00' });
    store.files.set('runs/a.json', record('a'));
    store.files.set('runs/b.json', record('b'));

    expect(await new Jobs().settleInterrupted(store)).toBe(1);
    expect(JSON.parse(store.files.get('runs/a.json')!).status).toBe('interrupted');
    expect(JSON.parse(store.files.get('runs/b.json')!).status).toBe('running');
  });
});
