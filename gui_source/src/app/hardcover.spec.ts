import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { HARDCOVER_SCOPES, HardcoverBrowser, HardcoverSession, SignInNews, isHardcoverReturn } from './hardcover';
import { HelperConnection, readPageConfig } from './helper-connection';
import { Jobs } from './jobs';

const CLIENT = '00000000-1111-2222-3333-444444444444';
const READER = { id: 7, username: 'reader', allowed: true };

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
  /** a tab is opened unless a test says the browser blocks it */
  tabsBlocked = true;
  tabOpenedAt = '';
  told: SignInNews[] = [];
  closed = false;
  heard: ((news: SignInNews) => void) | null = null;
  override openTab(): { go(url: string): void; close(): void } | null {
    if (this.tabsBlocked) return null;
    return { go: (url) => (this.tabOpenedAt = url), close: () => undefined };
  }
  override closeThisTab(): void {
    this.closed = true;
  }
  override tell(news: SignInNews): void {
    this.told.push(news);
  }
  override listen(heard: (news: SignInNews) => void): void {
    this.heard = heard;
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

const form = (init: RequestInit) => new URLSearchParams(String(init.body));

describe('Hardcover sign-in', () => {
  let browser: FakeBrowser;
  let session: HardcoverSession;
  let jobs: Jobs;

  beforeEach(() => {
    browser = new FakeBrowser();
    TestBed.configureTestingModule({ providers: [{ provide: HardcoverBrowser, useValue: browser }] });
    TestBed.inject(HelperConnection).settings.set(readPageConfig({ hardcoverClientId: CLIENT }));
    session = TestBed.inject(HardcoverSession);
    jobs = TestBed.inject(Jobs);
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

  it('hands the code to the helper to finish signing in, and keeps only the sealed sign-in it answers', async () => {
    let finished: Record<string, string> = {};
    jobs.hardcoverSignIn = async (finish) => ((finished = finish), { sealed: 'SEALED-1', account: READER });

    await comeBack({ code: 'c1', iss: 'https://api.hardcover.app' });

    expect(session.status()).toBe('signed-in');
    expect(session.account()).toMatchObject(READER);
    expect(browser.url).toBe('http://localhost:4200/');
    expect(finished).toMatchObject({ code: 'c1', redirectUri: 'http://localhost:4200/', clientId: CLIENT });
    expect(finished['verifier']).toBeTruthy();
    // the browser never asks Hardcover for a token, and keeps none
    expect(browser.calls).toHaveLength(0);
    expect(browser.stored.get('hardcover-session')).toMatchObject({ sealed: 'SEALED-1', account: READER });
    expect(JSON.stringify([...browser.stored.values()])).not.toMatch(/refresh|access/i);
  });

  describe('in a tab of its own', () => {
    it('opens Hardcover in a new tab and leaves this page where it is', async () => {
      browser.tabsBlocked = false;
      await session.signIn();
      expect(browser.redirectedTo).toBe('');
      expect(new URL(browser.tabOpenedAt).origin).toBe('https://hardcover.app');
      expect(session.inOtherTab()).toBe(true);
      expect(JSON.parse(browser.pending).tab).toBe(true);
    });

    it('finishes in the new tab, tells the tab that started it, and closes', async () => {
      browser.tabsBlocked = false;
      jobs.hardcoverSignIn = async () => ({ sealed: 'SEALED-1', account: READER });
      await comeBack({ code: 'c1', iss: 'https://api.hardcover.app' });
      expect(browser.told).toEqual([{ signedIn: true, error: '' }]);
      expect(browser.closed).toBe(true);
    });

    it('tells the tab that started it when the sign-in failed, and why', async () => {
      browser.tabsBlocked = false;
      jobs.hardcoverSignIn = async () => {
        throw new Error('not found');
      };
      await comeBack({ code: 'c1', iss: 'https://api.hardcover.app' });
      expect(browser.told).toEqual([{ signedIn: false, error: 'Could not finish signing in to Hardcover. not found' }]);
    });

    it('takes the sign-in the other tab kept as soon as it hears, or when shown again', async () => {
      browser.tabsBlocked = false;
      await session.signIn();
      // shown again before the other tab is done: nothing yet, still waiting
      await browser.heard!({ signedIn: false, error: '' });
      expect(session.inOtherTab()).toBe(true);
      browser.stored.set('hardcover-session', { sealed: 'SEALED-1', account: READER });
      await browser.heard!({ signedIn: true, error: '' });
      expect(session.status()).toBe('signed-in');
      expect(session.account()).toMatchObject(READER);
      expect(session.inOtherTab()).toBe(false);
    });

    it('shows what went wrong in the other tab', async () => {
      browser.tabsBlocked = false;
      await session.signIn();
      await browser.heard!({ signedIn: false, error: 'Hardcover sign-in was cancelled.' });
      expect(session.error()).toBe('Hardcover sign-in was cancelled.');
      expect(session.inOtherTab()).toBe(false);
    });

    it('never hands the code to the pretend helper of guest mode, and says why', async () => {
      browser.tabsBlocked = false;
      let asked = false;
      jobs.hardcoverSignIn = async () => ((asked = true), { sealed: 'x', account: READER });
      TestBed.inject(HelperConnection).guest.set(true);
      await comeBack({ code: 'c1', iss: 'https://api.hardcover.app' });
      expect(asked).toBe(false);
      expect(browser.told[0].error).toContain('guest mode');
    });

    it('goes to Hardcover in this tab where a new one is blocked, and closes nothing on the way back', async () => {
      jobs.hardcoverSignIn = async () => ({ sealed: 'SEALED-1', account: READER });
      await comeBack({ code: 'c1', iss: 'https://api.hardcover.app' });
      expect(browser.redirectedTo).not.toBe('');
      expect(browser.told).toEqual([]);
      expect(browser.closed).toBe(false);
    });
  });

  it('refuses a code that did not come from Hardcover, or from this tab', async () => {
    let asked = false;
    jobs.hardcoverSignIn = async () => ((asked = true), { sealed: 'x', account: READER });
    await comeBack({ code: 'c1', iss: 'https://elsewhere.example' });
    expect(session.status()).toBe('signed-out');
    expect(asked).toBe(false);
    expect(isHardcoverReturn('http://localhost:4200/?iss=https%3A%2F%2Fapi.hardcover.app')).toBe(true);
  });

  it('says so when the helper cannot finish the sign-in, keeping nothing', async () => {
    jobs.hardcoverSignIn = async () => {
      throw new Error('Hardcover would not finish the sign-in (400).');
    };
    await comeBack({ code: 'c1', iss: 'https://api.hardcover.app' });
    expect(session.status()).toBe('signed-out');
    expect(browser.stored.has('hardcover-session')).toBe(false);
    expect(session.error()).toContain('(400)');
  });

  it('checks the account through the helper and keeps the sign-in it seals afresh', async () => {
    browser.stored.set('hardcover-session', { sealed: 'SEALED-1', account: null });
    let sent = '';
    jobs.hardcoverAccount = async (sealed) => ((sent = sealed), { state: 'ok', sealed: 'SEALED-2', account: { ...READER, allowed: false } });

    expect((await session.checkAccount()).allowed).toBe(false);

    expect(sent).toBe('SEALED-1');
    expect(browser.stored.get('hardcover-session')).toMatchObject({ sealed: 'SEALED-2' });
    expect(session.account()?.allowed).toBe(false);
  });

  it('signs out when the helper says the sign-in has ended', async () => {
    browser.stored.set('hardcover-session', { sealed: 'SEALED-1', account: READER });
    session.status.set('signed-in');
    jobs.hardcoverAccount = async () => ({ state: 'ended' });
    await expect(session.checkAccount()).rejects.toThrow('sign in again');
    expect(browser.stored.has('hardcover-session')).toBe(false);
    expect(session.status()).toBe('signed-out');
  });

  it('lends the sealed sign-in to a sync on the helper, and keeps the one it hands back', async () => {
    const account = { ...READER, checkedAt: 0 };
    browser.stored.set('hardcover-session', { sealed: 'SEALED-1', account });
    let lent = '';
    expect(await session.lend(async (signIn) => ((lent = signIn.sealed), 'job-1'))).toBe('job-1');
    expect(lent).toBe('SEALED-1');
    expect(session.lentTo()).toBe('job-1');
    expect(browser.stored.get('hardcover-session')).toMatchObject({ sealed: '', lentTo: 'job-1' });

    // still going: left lent, and the account is not asked about meanwhile
    jobs.collectHardcoverSignIn = async () => ({ state: 'going' });
    await session.collect();
    expect(session.lentTo()).toBe('job-1');
    expect(await session.checkAccount()).toEqual(account);

    jobs.collectHardcoverSignIn = async (id) => (id === 'job-1' ? { state: 'back', sealed: 'SEALED-5' } : null);
    await session.collect();
    expect(session.lentTo()).toBe('');
    expect(browser.stored.get('hardcover-session')).toEqual({ sealed: 'SEALED-5', account });
    expect(session.status()).toBe('signed-in');
  });

  it('signs out through the helper, which revokes on Hardcover, and forgets it in this browser', async () => {
    browser.stored.set('hardcover-session', { sealed: 'SEALED-1', account: READER });
    browser.pending = 'half-made sign-in';
    session.status.set('signed-in');
    let sent = '';
    jobs.hardcoverSignOut = async (sealed) => ((sent = sealed), true);

    expect(await session.signOut()).toBe(true);

    expect(sent).toBe('SEALED-1');
    expect(browser.stored.has('hardcover-session')).toBe(false);
    expect(browser.pending).toBe('');
    expect(session.status()).toBe('signed-out');
    expect(session.error()).toBe('');
  });

  it('still forgets the sign-in when Hardcover cannot be told, and says how to end it there', async () => {
    browser.stored.set('hardcover-session', { sealed: 'SEALED-1', account: null });
    jobs.hardcoverSignOut = async () => false;

    expect(await session.signOut()).toBe(false);

    expect(browser.stored.has('hardcover-session')).toBe(false);
    expect(session.error()).toContain('authorized apps');
  });

  it('signing out while the sign-in is lent asks the helper to stop the sync and revoke it', async () => {
    browser.stored.set('hardcover-session', { sealed: '', account: null, lentTo: 'job-1' });
    let asked = '';
    jobs.signOutOfHardcover = async (id) => ((asked = id), true);

    expect(await session.signOut()).toBe(true);

    expect(asked).toBe('job-1');
    expect(browser.stored.has('hardcover-session')).toBe(false);
    expect(session.lentTo()).toBe('');
  });

  it('asks the reader to sign in again when the helper no longer has the sign-in it was lent', async () => {
    browser.stored.set('hardcover-session', { sealed: '', account: null, lentTo: 'job-1' });
    jobs.collectHardcoverSignIn = async () => ({ state: 'gone' });
    await session.restore();
    await session.collect();
    expect(browser.stored.has('hardcover-session')).toBe(false);
    expect(session.status()).toBe('signed-out');
    expect(session.error()).toContain('sign in to Hardcover again');
  });

  it('revokes and forgets a sign-in kept unsealed by an older version, and asks for a new one', async () => {
    browser.stored.set('hardcover-session', { refreshToken: 'r1', account: READER });
    browser.handlers.push((url) => (url.endsWith('/oauth2/revoke') ? new Response('', { status: 200 }) : undefined));

    await session.restore();

    const revoke = browser.calls.find((c) => c.url.endsWith('/oauth2/revoke'))!;
    expect(form(revoke.init).get('token')).toBe('r1');
    expect(form(revoke.init).get('client_id')).toBe(CLIENT);
    expect(browser.stored.has('hardcover-session')).toBe(false);
    expect(session.status()).toBe('signed-out');
    expect(session.error()).toContain('sign in to Hardcover again');
  });
});
