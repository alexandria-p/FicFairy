import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStore } from './memory-store';
import { Jobs, RunHistory } from './jobs';
import { SYNC_FLUSH_MS, SYNC_STALE_MS, SyncRecorder, staleSync, syncSettings, syncStatus } from './hardcover-history';
import { DEFAULT_SYNC_OPTIONS, SyncResult } from './hardcover-sync';
import { issueCount, issuesOf, issuesReport } from './issues';

/**
 * A Hardcover sync writes itself into `runs/` as a run does, so History lists it: begun before
 * anything is sent, saved as it goes, and closed with how it ended.
 */

function result(given: Partial<SyncResult> = {}): SyncResult {
  return {
    at: '2026-12-28T00:00:00.000Z',
    finished: true,
    considered: 4,
    unchanged: 1,
    made: 1,
    updated: 1,
    booksMade: 1,
    addedIds: ['1'],
    updatedIds: ['2'],
    booksMadeIds: ['1'],
    limitReached: false,
    waiting: [],
    failures: [],
    ratingConflicts: [],
    notFiled: [],
    ...given,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function recordIn(store: MemoryStore): any {
  const [path] = [...store.files.keys()].filter((key) => key.startsWith('runs/'));
  return JSON.parse(store.files.get(path)!);
}

describe('SyncRecorder', () => {
  it('writes the record before the sync sends anything, saying it is running', async () => {
    const store = new MemoryStore();
    const recorder = new SyncRecorder(store, 'example_reader', { ...DEFAULT_SYNC_OPTIONS, workIds: ['1', '2'] }, () => Date.parse('2026-12-28T10:15:42Z'));
    await recorder.begin();

    expect(recorder.file).toMatch(/^20261228T101542Z-[0-9a-f]{8}\.json$/);
    const record = recordIn(store);
    expect(record.action).toBe('hardcover');
    expect(record.actionName).toBe('Sync with Hardcover');
    expect(record.status).toBe('running');
    expect(record.started).toBe('2026-12-28T10:15:42+00:00');
    expect(record.hardcover.account).toBe('example_reader');
    // the ticked works are counted, not listed
    expect(record.options.workCount).toBe(2);
    expect(record.options.workIds).toBeUndefined();
  });

  it('keeps every line, saving only once a while has passed', async () => {
    const store = new MemoryStore();
    let now = Date.parse('2026-12-28T10:00:00Z');
    const recorder = new SyncRecorder(store, 'me', DEFAULT_SYNC_OPTIONS, () => now);
    await recorder.begin();
    recorder.line('first');
    await Promise.resolve();
    expect(recordIn(store).log).toEqual([]);

    now += SYNC_FLUSH_MS;
    recorder.line('second', result({ finished: false }), 7);
    await new Promise((resolve) => setTimeout(resolve));
    const saved = recordIn(store);
    expect(saved.log).toEqual(['[2026-12-28 10:00:00 UTC] first', '[2026-12-28 10:02:00 UTC] second']);
    expect(saved.hardcover.requests).toBe(7);
    expect(saved.hardcover.savedAt).toBe('2026-12-28T10:02:00+00:00');
  });

  it('closes the record with how it ended and what it synced', async () => {
    const store = new MemoryStore();
    const recorder = new SyncRecorder(store, 'me', DEFAULT_SYNC_OPTIONS);
    await recorder.begin();
    const failed = result({ failures: [{ id: '3', title: 'Three', error: 'refused' }] });
    await recorder.end(syncStatus(failed), failed, 12);

    const record = recordIn(store);
    expect(record.status).toBe('partial');
    expect(record.finished).toBeTruthy();
    expect(record.hardcover).toMatchObject({ added: ['1'], updated: ['2'], booksMade: ['1'], requests: 12 });
    // never a download failure: the run's own lists stay empty
    expect(record.failures).toEqual([]);
    expect(record.hardcover.failures).toEqual([{ id: '3', title: 'Three', error: 'refused' }]);
  });

  it('judges a sync by what it could not sync', () => {
    expect(syncStatus(result())).toBe('success');
    expect(syncStatus(result({ finished: false }))).toBe('stopped');
    expect(syncStatus(result({ waiting: [{ id: '1', title: 'x', error: 'daily limit reached' }] }))).toBe('partial');
    expect(syncStatus(result({ notFiled: [{ id: '1', title: 'x', error: 'category' }] }))).toBe('partial');
  });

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
    expect(syncSettings({ ...DEFAULT_SYNC_OPTIONS, workCount: 3, journalPrivacy: 2 })).toEqual([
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

describe('a sync left by a closed page', () => {
  afterEach(() => vi.unstubAllGlobals());

  const record = (id: string, savedAt: string) => ({
    id,
    action: 'hardcover',
    status: 'running',
    started: savedAt,
    hardcover: { savedAt },
  });

  it('is stale only once it has gone unsaved a while, and never while this page is writing it', async () => {
    const now = Date.parse('2026-12-28T12:00:00Z');
    const old = new Date(now - SYNC_STALE_MS - 1000).toISOString();
    const recent = new Date(now - 1000).toISOString();
    expect(staleSync({ ...record('a', old), file: 'a.json' } as unknown as RunHistory, now)).toBe(true);
    expect(staleSync({ ...record('b', recent), file: 'b.json' } as unknown as RunHistory, now)).toBe(false);

    const store = new MemoryStore();
    const going = new SyncRecorder(store, 'me', DEFAULT_SYNC_OPTIONS, () => now - SYNC_STALE_MS * 2);
    await going.begin();
    expect(staleSync({ ...recordIn(store), file: going.file } as RunHistory, now)).toBe(false);
  });

  it('is marked interrupted without asking the helper, which never ran it', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ active: [] })));
    vi.stubGlobal('fetch', fetch);
    const store = new MemoryStore();
    store.files.set('runs/a.json', JSON.stringify(record('a', '2026-01-01T00:00:00+00:00')));
    store.files.set('runs/b.json', JSON.stringify(record('b', new Date().toISOString())));

    expect(await new Jobs().settleInterrupted(store)).toBe(1);
    expect(JSON.parse(store.files.get('runs/a.json')!).status).toBe('interrupted');
    expect(JSON.parse(store.files.get('runs/b.json')!).status).toBe('running');
    expect(fetch).not.toHaveBeenCalled();
  });
});
