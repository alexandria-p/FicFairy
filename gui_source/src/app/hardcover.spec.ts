import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  BURST,
  GRAPHQL_URL,
  HARDCOVER_SCOPES,
  HardcoverApi,
  HardcoverBrowser,
  HardcoverSession,
  isHardcoverReturn,
  requestName,
} from './hardcover';
import { HelperConnection, readPageConfig } from './helper-connection';
import { Jobs } from './jobs';

const CLIENT = '00000000-1111-2222-3333-444444444444';

type Handler = (url: string, init: RequestInit) => Response | undefined;

/** everything the session reaches outside itself, standing in */
class FakeBrowser extends HardcoverBrowser {
  url = 'http://localhost:4200/';
  redirectedTo = '';
  pending = '';
  stored = new Map<string, unknown>();
  calls: { url: string; init: RequestInit }[] = [];
  handlers: Handler[] = [];
  clock = 1_000_000;
  waited = 0;

  override fetch(url: string, init: RequestInit): Promise<Response> {
    this.calls.push({ url, init });
    for (const handler of this.handlers) {
      const response = handler(url, init);
      if (response) return Promise.resolve(response);
    }
    return Promise.resolve(new Response('{}', { status: 404 }));
  }
  override currentUrl(): string {
    return this.url;
  }
  override redirect(url: string): void {
    this.redirectedTo = url;
  }
  override replaceUrl(url: string): void {
    this.url = new URL(url, this.url).toString();
  }
  override random(length: number): Uint8Array {
    return new Uint8Array(length).fill(7);
  }
  override async sha256(): Promise<ArrayBuffer> {
    return new Uint8Array(32).fill(1).buffer;
  }
  override async wait(ms: number): Promise<void> {
    this.waited += ms;
    this.clock += ms;
  }
  override now(): number {
    return this.clock;
  }
  override async exclusive<T>(work: () => Promise<T>): Promise<T> {
    return work();
  }
  override getPending(): string {
    return this.pending;
  }
  override setPending(value: string): void {
    this.pending = value;
  }
  override clearPending(): void {
    this.pending = '';
  }
  override async load<T>(key: string): Promise<T | null> {
    return (this.stored.get(key) as T) ?? null;
  }
  override async save(key: string, value: unknown): Promise<void> {
    this.stored.set(key, value);
  }
  override async remove(key: string): Promise<void> {
    this.stored.delete(key);
  }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const form = (init: RequestInit) => new URLSearchParams(String(init.body));

describe('Hardcover sign-in', () => {
  let browser: FakeBrowser;
  let session: HardcoverSession;

  beforeEach(() => {
    browser = new FakeBrowser();
    TestBed.configureTestingModule({ providers: [{ provide: HardcoverBrowser, useValue: browser }] });
    TestBed.inject(HelperConnection).settings.set(readPageConfig({ hardcoverClientId: CLIENT }));
    session = TestBed.inject(HardcoverSession);
  });

  it('is not offered by a page built with no client id', () => {
    TestBed.inject(HelperConnection).settings.set(readPageConfig({}));
    expect(session.configured()).toBe(false);
  });

  it('sends the reader to Hardcover with PKCE, the scopes and this page as the way back', async () => {
    await session.signIn();
    const url = new URL(browser.redirectedTo);
    expect(url.origin + url.pathname).toBe('https://hardcover.app/oauth2/authorize');
    expect(url.searchParams.get('client_id')).toBe(CLIENT);
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:4200/');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('scope')).toBe(HARDCOVER_SCOPES.join(' '));
    expect(url.searchParams.get('scope')).not.toContain('write:reviews');
    expect(JSON.parse(browser.pending).redirectUri).toBe('http://localhost:4200/');
  });

  async function comeBack(params: Record<string, string>): Promise<void> {
    await session.signIn();
    const state = JSON.parse(browser.pending).state;
    browser.url = `http://localhost:4200/?${new URLSearchParams({ state, ...params })}`;
    await session.restore();
  }

  it('finishes signing in coming back from Hardcover, and checks the account may sync', async () => {
    browser.handlers.push((url) =>
      url.endsWith('/oauth2/token') ? json({ access_token: 'a1', refresh_token: 'r1', expires_in: 3600 }) : undefined,
    );
    browser.handlers.push((url) =>
      url === GRAPHQL_URL ? json({ data: { me: [{ id: 7, username: 'reader', pro: true, librarian_roles: [] }] } }) : undefined,
    );
    await comeBack({ code: 'c1', iss: 'https://api.hardcover.app' });
    expect(session.status()).toBe('signed-in');
    expect(session.account()).toMatchObject({ id: 7, username: 'reader', allowed: true });
    expect(browser.url).toBe('http://localhost:4200/');
    const exchange = form(browser.calls.find((c) => c.url.endsWith('/oauth2/token'))!.init);
    expect(exchange.get('code_verifier')).toBeTruthy();
    expect(exchange.get('client_id')).toBe(CLIENT);
    expect((browser.stored.get('hardcover-session') as { refreshToken: string }).refreshToken).toBe('r1');
  });

  it('refuses a code that did not come from Hardcover, or from this tab', async () => {
    await comeBack({ code: 'c1', iss: 'https://elsewhere.example' });
    expect(session.status()).toBe('signed-out');
    expect(browser.calls).toHaveLength(0);
    expect(isHardcoverReturn('http://localhost:4200/?iss=https%3A%2F%2Fapi.hardcover.app')).toBe(true);
  });

  it('lets only a supporter or a librarian sync', async () => {
    const answering = (me: object) => ({ query: async () => ({ me: [me] }) }) as unknown as HardcoverApi;
    expect((await session.checkAccount(answering({ id: 1, username: 'x', pro: false, librarian_roles: [] }))).allowed).toBe(false);
    expect((await session.checkAccount(answering({ id: 1, username: 'x', pro: true, librarian_roles: [] }))).allowed).toBe(true);
    expect((await session.checkAccount(answering({ id: 1, username: 'x', pro: false, librarian_roles: ['Librarian'] }))).allowed).toBe(true);
  });

  it('keeps the new refresh token Hardcover hands back on every refresh, never spending one twice', async () => {
    browser.stored.set('hardcover-session', { refreshToken: 'r1', account: null });
    let n = 1;
    browser.handlers.push((url, init) => {
      if (!url.endsWith('/oauth2/token')) return undefined;
      expect(form(init).get('refresh_token')).toBe(`r${n}`);
      n++;
      return json({ access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 60 });
    });
    expect(await session.token()).toBe('a2');
    browser.clock += 120_000;
    expect(await session.token()).toBe('a3');
    expect((browser.stored.get('hardcover-session') as { refreshToken: string }).refreshToken).toBe('r3');
  });

  it('signs out when Hardcover ends the sign-in', async () => {
    browser.stored.set('hardcover-session', { refreshToken: 'gone', account: null });
    browser.handlers.push((url) => (url.endsWith('/oauth2/token') ? json({ error: 'invalid_grant' }, 400) : undefined));
    await expect(session.token()).rejects.toThrow('sign in again');
    expect(browser.stored.has('hardcover-session')).toBe(false);
    expect(session.status()).toBe('signed-out');
  });

  it('lends the sign-in to a sync on the helper, spends nothing meanwhile, and keeps the newest token it hands back', async () => {
    const jobs = TestBed.inject(Jobs);
    browser.stored.set('hardcover-session', { refreshToken: 'r1', account: { id: 7, username: 'reader', allowed: true, checkedAt: 0 } });
    let lent = '';
    expect(await session.lend(async (signIn) => ((lent = signIn.refreshToken), 'job-1'))).toBe('job-1');
    expect(lent).toBe('r1');
    expect(session.lentTo()).toBe('job-1');
    expect(browser.stored.get('hardcover-session')).toMatchObject({ refreshToken: '', lentTo: 'job-1' });
    // the helper is spending it: the page asks Hardcover nothing
    await expect(session.token()).rejects.toThrow('with a sync on the helper');
    expect(browser.calls).toHaveLength(0);

    // still going: left lent
    jobs.collectHardcoverSignIn = async () => ({ state: 'going' });
    await session.collect();
    expect(session.lentTo()).toBe('job-1');

    jobs.collectHardcoverSignIn = async (id) => (id === 'job-1' ? { state: 'back', refreshToken: 'r5' } : null);
    await session.collect();
    expect(session.lentTo()).toBe('');
    expect(browser.stored.get('hardcover-session')).toEqual({ refreshToken: 'r5', account: { id: 7, username: 'reader', allowed: true, checkedAt: 0 } });
    expect(session.status()).toBe('signed-in');
  });

  it('revokes the sign-in on Hardcover when signing out, and forgets it in this browser', async () => {
    browser.stored.set('hardcover-session', { refreshToken: 'r1', account: null });
    browser.pending = 'half-made sign-in';
    session.status.set('signed-in');
    browser.handlers.push((url) => (url.endsWith('/oauth2/revoke') ? new Response('', { status: 200 }) : undefined));

    expect(await session.signOut()).toBe(true);

    const revoke = browser.calls.find((c) => c.url.endsWith('/oauth2/revoke'))!;
    expect(form(revoke.init).get('token')).toBe('r1');
    expect(form(revoke.init).get('client_id')).toBe(CLIENT);
    expect(browser.stored.has('hardcover-session')).toBe(false);
    expect(browser.pending).toBe('');
    expect(session.status()).toBe('signed-out');
    expect(session.error()).toBe('');
  });

  it('still forgets the sign-in when Hardcover cannot be told, and says how to end it there', async () => {
    browser.stored.set('hardcover-session', { refreshToken: 'r1', account: null });
    browser.handlers.push((url) => (url.endsWith('/oauth2/revoke') ? new Response('', { status: 503 }) : undefined));

    expect(await session.signOut()).toBe(false);

    expect(browser.stored.has('hardcover-session')).toBe(false);
    expect(session.error()).toContain('authorized apps');
  });

  it('signing out while the sign-in is lent asks the helper to stop the sync and revoke it', async () => {
    browser.stored.set('hardcover-session', { refreshToken: '', account: null, lentTo: 'job-1' });
    let asked = '';
    TestBed.inject(Jobs).signOutOfHardcover = async (id) => ((asked = id), true);

    expect(await session.signOut()).toBe(true);

    expect(asked).toBe('job-1');
    expect(browser.calls).toHaveLength(0);
    expect(browser.stored.has('hardcover-session')).toBe(false);
    expect(session.lentTo()).toBe('');
  });

  it('asks the reader to sign in again when the helper no longer has the sign-in it was lent', async () => {
    browser.stored.set('hardcover-session', { refreshToken: '', account: null, lentTo: 'job-1' });
    TestBed.inject(Jobs).collectHardcoverSignIn = async () => ({ state: 'gone' });
    await session.restore();
    await session.collect();
    expect(browser.stored.has('hardcover-session')).toBe(false);
    expect(session.status()).toBe('signed-out');
    expect(session.error()).toContain('sign in to Hardcover again');
  });
});

describe('the Hardcover API', () => {
  const tokens = { token: async () => 'a', forgetAccessToken: () => {} };

  it('paces requests to Hardcover\u2019s burst and per-minute limits, counting every field', async () => {
    const browser = new FakeBrowser();
    browser.handlers.push(() => json({ data: {} }));
    const api = new HardcoverApi(tokens, browser);
    for (let i = 0; i < BURST; i++) await api.query('query { a }');
    expect(browser.waited).toBe(0);
    await api.query('mutation { m0: a m1: b }', {}, 2);
    // two more fields at 60 a minute is two seconds' wait
    expect(browser.waited).toBeGreaterThanOrEqual(2000);
  });

  it('never sends a request holding more fields than the burst', async () => {
    const api = new HardcoverApi(tokens, new FakeBrowser());
    await expect(api.query('mutation {}', {}, BURST + 1)).rejects.toThrow('at most');
  });

  it('waits out a 429 as long as Hardcover asks, then asks again', async () => {
    const browser = new FakeBrowser();
    let first = true;
    browser.handlers.push(() => {
      if (first) {
        first = false;
        return json({}, 429, { 'retry-after': '7' });
      }
      return json({ data: { ok: true } }, 200, { 'x-ratelimit-daily-remaining': '4321' });
    });
    const api = new HardcoverApi(tokens, browser);
    const waits: number[] = [];
    api.onWaiting = (seconds) => waits.push(seconds);
    expect(await api.query<{ ok: boolean }>('query { ok }')).toEqual({ ok: true });
    expect(browser.waited).toBeGreaterThanOrEqual(7000);
    // said, so a sync held up by it never looks stuck
    expect(waits).toEqual([7]);
    expect(api.dailyRemaining).toBe(4321);
  });

  it('says what Hardcover refused', async () => {
    const browser = new FakeBrowser();
    browser.handlers.push(() => json({ errors: [{ message: 'field not found' }] }));
    await expect(new HardcoverApi(tokens, browser).query('query { x }')).rejects.toThrow('field not found');
  });

  it('logs every failed request with its status and body, and puts Hardcover\'s own words in the error', async () => {
    const browser = new FakeBrowser();
    browser.handlers.push(() => json({ error: 'invalid_query', error_description: 'unexpected token at 1:12' }, 400));
    const api = new HardcoverApi(tokens, browser);
    const logged: string[] = [];
    api.onFailure = (line) => logged.push(line);
    await expect(api.query('mutation { m0: insert_book(object: {title: "x"}) { id } m1: update_book(id: 1) { id } }', {}, 2)).rejects.toThrow(
      'Hardcover answered 400: invalid_query: unexpected token at 1:12.',
    );
    expect(logged).toEqual([
      'Hardcover request failed (insert_book, update_book): HTTP 400 - {"error":"invalid_query","error_description":"unexpected token at 1:12"}',
    ]);
  });

  it('logs a malformed-body refusal, GraphQL errors on a 200, a body that is not JSON, and a 429 waited out', async () => {
    const answers = [
      json({ error: 'Malformed request body' }, 400),
      json({ errors: [{ message: 'field "x" not found', extensions: { code: 'validation-failed' } }] }),
      new Response('<html>Bad gateway</html>', { status: 200 }),
      json({}, 429, { 'retry-after': '1' }),
      json({ data: { ok: true } }),
    ];
    const browser = new FakeBrowser();
    browser.handlers.push(() => answers.shift()!);
    const api = new HardcoverApi(tokens, browser);
    const logged: string[] = [];
    api.onFailure = (line) => logged.push(line);
    await expect(api.query('query { a }')).rejects.toThrow('Hardcover answered 400: Malformed request body.');
    await expect(api.query('query ($me: Int!) { x(where: {id: {_eq: $me}}) { id } }')).rejects.toThrow('field "x" not found (validation-failed)');
    await expect(api.query('query { b }')).rejects.toThrow('not JSON');
    expect(await api.query('query { ok }')).toEqual({ ok: true });
    expect(logged).toEqual([
      'Hardcover request failed (a): HTTP 400 - {"error":"Malformed request body"}',
      'Hardcover request failed (x): HTTP 200 - [{"message":"field \\"x\\" not found","extensions":{"code":"validation-failed"}}]',
      'Hardcover request failed (b): HTTP 200 - <html>Bad gateway</html>',
      'Hardcover request failed (ok): HTTP 429 - {}',
    ]);
  });

  it('keeps only the start of a long body in the log', async () => {
    const browser = new FakeBrowser();
    browser.handlers.push(() => new Response('x'.repeat(5000), { status: 500 }));
    const api = new HardcoverApi(tokens, browser);
    const logged: string[] = [];
    api.onFailure = (line) => logged.push(line);
    await expect(api.query('query { a }')).rejects.toThrow('Hardcover answered 500');
    expect(logged[0]).toContain('... (5000 characters in all)');
    expect(logged[0].length).toBeLessThan(2200);
  });

  it('names a request by its top-level fields, aliases and arguments aside', () => {
    expect(requestName('query ($me: Int!) { me { id } user_books(where: {id: {_eq: 1}}) { id } }')).toBe('me, user_books');
    expect(requestName('mutation { m0: insert_list_book(object: {list_id: 1}) { id } m1: insert_list_book(object: {}) { id } }')).toBe(
      'insert_list_book',
    );
  });
});
