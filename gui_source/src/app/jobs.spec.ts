import { afterEach, describe, expect, it, vi } from 'vitest';
import { Jobs, RunHistory } from './jobs';
import { LibraryStore } from './library-store';
import { HelperConnection, readPageConfig } from './helper-connection';

/** a library that is only its runs folder, in memory */
function runsFolder(records: Record<string, object>): LibraryStore & { files: Map<string, string> } {
  const files = new Map(Object.entries(records).map(([name, record]) =>
    [`runs/${name}`, JSON.stringify(record)]));
  return {
    label: 'memory',
    files,
    check: async () => undefined,
    list: async (path: string) => [...files.keys()].filter((key) => key.startsWith(path + '/')),
    read: async (path: string) => files.get(path) ?? null,
    write: async (path: string, body: Response) => {
      const text = await body.text();
      files.set(path, text);
      return text.length;
    },
    size: async () => null,
    delete: async () => undefined,
    rename: async () => undefined,
    mkdir: async () => undefined,
  };
}

function run(id: string, status: string) {
  return { id, action: 'quick', status, started: '2026-09-20T21:15:00' };
}

function helperWorkingOn(...active: string[]) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ active }))));
}

function statusOf(store: { files: Map<string, string> }, name: string): string {
  return JSON.parse(store.files.get(`runs/${name}`)!).status;
}

describe('Jobs.settleInterrupted', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('marks a run still saying running that the helper is not working on', async () => {
    const store = runsFolder({ 'a.json': run('a', 'running'), 'b.json': run('b', 'running') });
    helperWorkingOn('b');

    expect(await new Jobs().settleInterrupted(store)).toBe(1);

    expect(statusOf(store, 'a.json')).toBe('interrupted');
    // still going - another tab's run, say - and left alone
    expect(statusOf(store, 'b.json')).toBe('running');
  });

  it('leaves them alone when the helper does not answer', async () => {
    // a hosted helper waking up, or a dropped connection, looks just like one that is gone -
    // and a background run may be going on it perfectly well. settled next time it answers
    const store = runsFolder({ 'a.json': run('a', 'running') });
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));

    expect(await new Jobs().settleInterrupted(store)).toBe(0);
    expect(statusOf(store, 'a.json')).toBe('running');
  });

  it('goes by the run\'s own id, so another run going cannot stand in for it', async () => {
    const store = runsFolder({ 'a.json': run('a', 'running') });
    helperWorkingOn('someone-elses-run');

    expect(await new Jobs().settleInterrupted(store)).toBe(1);
    expect(statusOf(store, 'a.json')).toBe('interrupted');
  });

  it('leaves alone a run started on a different helper', async () => {
    // the helper on this computer knows nothing of what the hosted one is doing in the same
    // Dropbox library, and must not end it on paper
    const store = runsFolder({
      'a.json': { ...run('a', 'running'), helper: 'https://helper.example.com' },
      'b.json': { ...run('b', 'running'), helper: 'http://127.0.0.1:4400/' },
    });
    helperWorkingOn();

    expect(await new Jobs().settleInterrupted(store)).toBe(1);
    expect(statusOf(store, 'a.json')).toBe('running');
    // the same helper, written a little differently
    expect(statusOf(store, 'b.json')).toBe('interrupted');
  });

  it('leaves runs that ended alone, and does not ask the helper when none is running', async () => {
    const store = runsFolder({ 'a.json': run('a', 'success'), 'b.json': run('b', 'stopped') });
    const fetching = vi.fn();
    vi.stubGlobal('fetch', fetching);

    expect(await new Jobs().settleInterrupted(store)).toBe(0);
    expect(fetching).not.toHaveBeenCalled();
    expect(statusOf(store, 'b.json')).toBe('stopped');
  });

  it('reads a run it already found ended only once, however many windows open', async () => {
    const store = runsFolder({ 'a.json': run('a', 'success'), 'b.json': run('b', 'running') });
    const reads: string[] = [];
    const read = store.read;
    store.read = async (path: string) => {
      reads.push(path);
      return read(path);
    };
    helperWorkingOn('b');

    await new Jobs().settleInterrupted(store);
    await new Jobs().settleInterrupted(store);

    expect(reads.filter((path) => path === 'runs/a.json')).toHaveLength(1);
    // still going, so it might yet be interrupted: read every time
    expect(reads.filter((path) => path === 'runs/b.json')).toHaveLength(2);
  });

  it('does not read again a run it marked interrupted itself', async () => {
    const store = runsFolder({ 'a.json': run('a', 'running') });
    helperWorkingOn();
    await new Jobs().settleInterrupted(store);

    const reads: string[] = [];
    const read = store.read;
    store.read = async (path: string) => {
      reads.push(path);
      return read(path);
    };
    await new Jobs().settleInterrupted(store);
    expect(reads).toEqual([]);
  });

  it('marks a history already read in place, reading only the run it settles', async () => {
    const store = runsFolder({ 'a.json': run('a', 'running'), 'b.json': run('b', 'success') });
    helperWorkingOn();
    const history = [
      { ...run('a', 'running'), file: 'a.json' },
      { ...run('b', 'success'), file: 'b.json' },
    ] as unknown as RunHistory[];
    const reads: string[] = [];
    const read = store.read;
    store.read = async (path: string) => {
      reads.push(path);
      return read(path);
    };

    expect(await new Jobs().settleInterrupted(store, history)).toBe(1);

    expect(history[0].status).toBe('interrupted');
    expect(statusOf(store, 'a.json')).toBe('interrupted');
    expect(reads).toEqual(['runs/a.json']);
  });

  it('does nothing without a library', async () => {
    expect(await new Jobs().settleInterrupted(null)).toBe(0);
  });
});

describe('Jobs.forceStop', () => {
  afterEach(() => vi.unstubAllGlobals());

  function helperForceStops(record: object | null, status = 200) {
    const fetching = vi.fn(async (url: string) =>
      String(url).endsWith('/force-stop')
        ? new Response(JSON.stringify({ stopped: true, record }), { status })
        : new Response(JSON.stringify({ jobs: [] })));
    vi.stubGlobal('fetch', fetching);
    return fetching;
  }

  it('writes the record the helper hands back over the one in the library', async () => {
    const store = runsFolder({ 'a.json': run('a', 'running') });
    const fetching = helperForceStops({
      file: 'a.json',
      data: { ...run('a', 'stopped'), error: 'Force stopped from the History tab', log: ['bye'] },
    });

    await new Jobs().forceStop('a', store);

    expect(String(fetching.mock.calls[0][0])).toContain('/api/jobs/a/force-stop');
    expect(statusOf(store, 'a.json')).toBe('stopped');
    expect(JSON.parse(store.files.get('runs/a.json')!).log).toEqual(['bye']);
  });

  it('never writes a run that is not in this library', async () => {
    const store = runsFolder({});
    helperForceStops({ file: 'elsewhere.json', data: run('x', 'stopped') });

    await new Jobs().forceStop('x', store);

    expect(store.files.size).toBe(0);
  });

  it('says so when the helper will not', async () => {
    helperForceStops(null, 404);
    await expect(new Jobs().forceStop('gone', runsFolder({}))).rejects.toThrow();
  });
});

describe('Jobs.loadNewestFloor', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('stops reading at the first batch holding a scan to measure back to', async () => {
    const records: Record<string, object> = {};
    for (let n = 10; n < 40; n++) records[`2026${n}.json`] = run(`r${n}`, 'success');
    const store = runsFolder(records);
    const reads: string[] = [];
    const read = store.read;
    store.read = async (path: string) => {
      reads.push(path);
      return read(path);
    };
    // the helper says every run it is shown qualifies
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) =>
      new Response(JSON.stringify({ runs: JSON.parse(String(init?.body)).runs }))));

    const floor = await new Jobs().loadNewestFloor(store);

    expect(floor?.id).toBe('r39');
    // one batch of the thirty, not the whole history
    expect(reads.length).toBeLessThan(10);
  });
});

describe('Jobs.loadRetryableRun', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('judges one run against the history History already read, reading nothing', async () => {
    const store = runsFolder({ 'a.json': run('a', 'stopped'), 'b.json': run('b', 'success') });
    const reads: string[] = [];
    store.read = async (path: string) => {
      reads.push(path);
      return null;
    };
    const sent: RunHistory[][] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const runs = JSON.parse(String(init?.body)).runs as RunHistory[];
      sent.push(runs);
      return new Response(JSON.stringify({ runs: runs.map((r) => ({ ...r, retry: {}, warnings: [] })) }));
    }));
    const jobs = new Jobs();
    jobs.historyRead = {
      store,
      runs: [{ ...run('b', 'success'), file: 'b.json' }, { ...run('a', 'stopped'), file: 'a.json' }] as unknown as RunHistory[],
      at: new Date(),
    };

    const found = await jobs.loadRetryableRun(store, 'a');

    expect(found?.id).toBe('a');
    expect(reads).toEqual([]);
    // with the runs newer than it, for the helper's warnings, and nothing older
    expect(sent[0].map((r) => r.id)).toEqual(['b', 'a']);
  });
});

describe('Sync with Hardcover on the helper', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('starts the sync with the sign-in in the request, and says a run already going', async () => {
    const fetching = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return body.works.length
        ? new Response(JSON.stringify({ jobId: 'job-1' }), { status: 202 })
        : new Response(JSON.stringify({ error: 'busy', activeJob: 'other' }), { status: 409 });
    });
    vi.stubGlobal('fetch', fetching);
    const start = (works: Record<string, unknown>[]) =>
      new Jobs().startHardcover({ options: {}, works, background: false, hardcover: { sealed: 'SEALED-1' } });

    expect(await start([{ id: '1' }])).toBe('job-1');
    const sent = JSON.parse(String(fetching.mock.calls[0][1]!.body));
    expect(sent).toMatchObject({ action: 'hardcover', works: [{ id: '1' }], hardcover: { sealed: 'SEALED-1' } });
    await expect(start([])).rejects.toThrow('busy');
  });

  it('sends a long sealed Hardcover sign-in beside the encrypted login, never inside it', async () => {
    // a real one carries its access token - far longer than RSA-OAEP takes, which made every
    // hosted start fail with 'could not encrypt the login'
    const pair = await crypto.subtle.generateKey(
      { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['encrypt', 'decrypt'],
    );
    const spki = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey))));
    const helper = new HelperConnection();
    helper.settings.set({ ...readPageConfig({}), publicKey: `-----BEGIN PUBLIC KEY-----\n${spki}\n-----END PUBLIC KEY-----` });
    const fetching = vi.fn(async () => new Response(JSON.stringify({ jobId: 'job-1' }), { status: 202 }));
    vi.stubGlobal('fetch', fetching);
    const sealed = 'S'.repeat(3000);
    expect(await new Jobs(helper).startHardcover({ options: {}, works: [{ id: '1' }], background: false, hardcover: { sealed } })).toBe('job-1');
    const sent = JSON.parse(String((fetching.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(sent.hardcover).toEqual({ sealed });
    expect(typeof sent.credentials).toBe('string');
  });

  it('collects the sign-in back once the sync has ended, and tells going and gone apart', async () => {
    const answers: Record<string, Response> = {
      done: new Response(JSON.stringify({ sealed: 'SEALED-9' })),
      going: new Response('{}', { status: 409 }),
      gone: new Response('{}', { status: 404 }),
      ended: new Response(JSON.stringify({ ended: true })),
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => answers[String(url).split('/').at(-2)!]));
    const jobs = new Jobs();
    expect(await jobs.collectHardcoverSignIn('done')).toEqual({ state: 'back', sealed: 'SEALED-9' });
    expect(await jobs.collectHardcoverSignIn('going')).toEqual({ state: 'going' });
    expect(await jobs.collectHardcoverSignIn('gone')).toEqual({ state: 'gone' });
    expect(await jobs.collectHardcoverSignIn('ended')).toEqual({ state: 'ended' });
  });

  it('signs in, checks the account and signs out through the helper, sending it only the sealed sign-in', async () => {
    const asked: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      asked.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      if (String(url).endsWith('/sign-in')) return new Response(JSON.stringify({ sealed: 'S1', account: { id: 7, username: 'r', allowed: true } }));
      if (String(url).endsWith('/account')) {
        return asked.at(-1)!.body['sealed'] === 'old'
          ? new Response(JSON.stringify({ ended: true }), { status: 410 })
          : new Response(JSON.stringify({ sealed: 'S2', account: { id: 7, username: 'r', allowed: true } }));
      }
      return new Response(JSON.stringify({ revoked: true }));
    }));
    const jobs = new Jobs();

    expect(await jobs.hardcoverSignIn({ code: 'c', verifier: 'v', redirectUri: 'https://page/', clientId: 'id' }))
      .toMatchObject({ sealed: 'S1' });
    expect(asked[0].body).toMatchObject({ hardcover: { code: 'c', verifier: 'v' } });
    expect(await jobs.hardcoverAccount('S1')).toMatchObject({ state: 'ok', sealed: 'S2' });
    expect(await jobs.hardcoverAccount('old')).toEqual({ state: 'ended' });
    expect(await jobs.hardcoverSignOut('S2')).toBe(true);
    expect(asked.map((a) => a.url.replace(/^.*\/api/, '/api'))).toEqual([
      '/api/hardcover/sign-in', '/api/hardcover/account', '/api/hardcover/account', '/api/hardcover/sign-out',
    ]);
  });
});
