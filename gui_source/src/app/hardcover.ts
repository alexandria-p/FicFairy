/**
 * Signing in to Hardcover - started from the page, finished and kept sealed by the helper.
 *
 * **OAuth with PKCE, as the Dropbox sign-in is** (`dropbox.ts`): FicFairy is registered with
 * Hardcover as a single page app (a public client). Its client id is public - it is in every
 * sign-in address - and reaches the page from `app-config.json` (`hardcoverClientId`), written by
 * the build; a page built with none offers no sync.
 *
 * **The page never holds a Hardcover token.** It sends the reader to Hardcover and checks the code
 * that comes back is its own; the helper trades the code for the tokens and answers them **sealed**
 * (`hardcover_seal`: AES-GCM under a key only that helper has). The page keeps only that blob, and
 * hands it to the helper to check the account (`checkAccount`), to start a sync (`lend` - taken
 * back sealed afresh once it ends, `collect`) and to sign out, which revokes on Hardcover. A copy
 * read out of this browser is of no use but through that helper, behind its passcode.
 *
 * **Hardcover replaces the refresh token on every use and treats a reused one as stolen**, so every
 * use of the blob runs under a Web Lock and saves what the helper answers before letting go.
 */

import { Injectable, computed, inject, signal } from '@angular/core';
import { base64url } from './dropbox';
import { deleteValue, getValue, putValue } from './folder-store';
import { HelperConnection } from './helper-connection';
import { Jobs } from './jobs';
import { VisitLog } from './visit-log';

export const HARDCOVER_ISSUER = 'https://api.hardcover.app';
const AUTHORIZE_URL = 'https://hardcover.app/oauth2/authorize';
const REVOKE_URL = 'https://api.hardcover.app/oauth2/revoke';
/** where a membership is bought, for the window that says the sync needs one */
export const MEMBERSHIP_URL = 'https://hardcover.app/supporter';
export const HARDCOVER_SITE = 'https://hardcover.app';

/** the least the sync needs - see claude_handover's notes for why each */
export const HARDCOVER_SCOPES = [
  'read:me',
  'read:catalog',
  'read:catalog:search',
  'read:library',
  'read:lists',
  'read:journal',
  'write:library',
  'write:lists',
  'write:catalog:append',
  'write:catalog:edit',
];

const SESSION_KEY = 'hardcover-session';
const PENDING_KEY = 'ao3.hardcoverPending';
const LOCK_NAME = 'ficfairy-hardcover-refresh';
/** how the tab that finished signing in tells the tab that started it */
const CHANNEL_NAME = 'ficfairy-hardcover-sign-in';

export type HardcoverStatus = 'unconfigured' | 'signed-out' | 'signing-in' | 'signed-in';

export interface HardcoverAccount {
  id: number;
  username: string;
  /** a supporter (`pro`) or a librarian: the only accounts the sync is for */
  allowed: boolean;
  /** when it was last checked, ms */
  checkedAt: number;
}

interface StoredSession {
  /**
   * The sign-in, sealed by the helper (`hardcover_seal`): only that helper can open it, so a copy
   * read out of this browser is of no use anywhere else. The page never holds a Hardcover token.
   */
  sealed: string;
  account: HardcoverAccount | null;
  /**
   * The sync on the helper the sign-in is lent to, by job id. While it is set `sealed` is empty:
   * Hardcover replaces the refresh token on every use and the helper is the one using it, so the
   * page takes the newest back (`collect`) before using it again.
   */
  lentTo?: string;
  /** how this page kept a sign-in before it was sealed - revoked and forgotten when found */
  refreshToken?: string;
}

interface Pending {
  verifier: string;
  state: string;
  redirectUri: string;
  /** started from another tab, which this one tells and then closes itself */
  tab?: boolean;
}

/** what the tab that finished signing in tells the tab that started it */
export interface SignInNews {
  signedIn: boolean;
  error: string;
}

/** A failed Hardcover call, with what Hardcover said when it said anything. */
export class HardcoverError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    /** on a 429, how many seconds Hardcover asked us to wait */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
  }
}

/**
 * The browser APIs this needs, behind a seam, as `DropboxBrowser` is: a test must never really
 * redirect the page, reach Hardcover or wait.
 */
@Injectable({ providedIn: 'root' })
export class HardcoverBrowser {
  fetch(url: string, init: RequestInit): Promise<Response> {
    return fetch(url, init);
  }

  currentUrl(): string {
    return location.href;
  }

  redirect(url: string): void {
    location.assign(url);
  }

  /**
   * A new tab, opened now - before anything is awaited, or a phone's browser takes it for a
   * pop-up and blocks it - to be sent to Hardcover once the address is ready. null when blocked.
   */
  openTab(): { go(url: string): void; close(): void } | null {
    const tab = window.open('', '_blank');
    if (!tab) return null;
    return {
      go: (url) => {
        tab.location.href = url;
      },
      close: () => tab.close(),
    };
  }

  /** close this tab - allowed for one a script opened, as the sign-in tab is */
  closeThisTab(): void {
    window.close();
  }

  /** tell the other tabs of this page how a sign-in ended */
  tell(news: SignInNews): void {
    try {
      const channel = new BroadcastChannel(CHANNEL_NAME);
      channel.postMessage(news);
      channel.close();
    } catch {
      // no BroadcastChannel: the tab that started it looks again when it is shown
    }
  }

  /** hear how a sign-in in another tab ended */
  listen(heard: (news: SignInNews) => void): void {
    try {
      new BroadcastChannel(CHANNEL_NAME).onmessage = (event) => heard(event.data as SignInNews);
    } catch {
      // as above
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') heard({ signedIn: false, error: '' });
    });
  }

  replaceUrl(url: string): void {
    history.replaceState(history.state, '', url);
  }

  random(length: number): Uint8Array {
    return crypto.getRandomValues(new Uint8Array(length));
  }

  sha256(text: string): Promise<ArrayBuffer> {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  }

  wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  now(): number {
    return Date.now();
  }

  /** one tab at a time; where the browser has no Web Locks, as it comes */
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const locks = (globalThis.navigator as Navigator | undefined)?.locks;
    if (!locks) return work();
    return locks.request(LOCK_NAME, work) as Promise<T>;
  }

  // localStorage, not sessionStorage: the sign-in finishes in a tab of its own
  getPending(): string {
    try {
      return localStorage.getItem(PENDING_KEY) ?? '';
    } catch {
      return '';
    }
  }

  setPending(value: string): void {
    try {
      localStorage.setItem(PENDING_KEY, value);
    } catch {
      // a private window - the sign-in fails on the way back and says so
    }
  }

  clearPending(): void {
    try {
      localStorage.removeItem(PENDING_KEY);
    } catch {
      // nothing to clean up
    }
  }

  load<T>(key: string): Promise<T | null> {
    return getValue<T>(key);
  }

  save(key: string, value: unknown): Promise<void> {
    return putValue(key, value);
  }

  remove(key: string): Promise<void> {
    return deleteValue(key);
  }
}

/** whether this load is the way back from Hardcover's sign-in: it alone sends `iss` */
export function isHardcoverReturn(url: string): boolean {
  try {
    return new URL(url).searchParams.get('iss') === HARDCOVER_ISSUER;
  } catch {
    return false;
  }
}

@Injectable({ providedIn: 'root' })
export class HardcoverSession {
  private readonly browser = inject(HardcoverBrowser);
  private readonly connection = inject(HelperConnection);
  private readonly visit = inject(VisitLog);
  private readonly jobs = inject(Jobs);

  /** the sync on the helper this browser's sign-in is lent to, by job id - '' when it is here */
  readonly lentTo = signal('');

  /** the client id this copy was built with; none, and the sync is not offered */
  readonly clientId = computed(() => this.connection.settings().hardcoverClientId);
  readonly status = signal<HardcoverStatus>('signed-out');
  readonly account = signal<HardcoverAccount | null>(null);
  readonly error = signal('');
  readonly configured = computed(() => !!this.clientId());
  /** the sign-in was started in a tab of its own, not finished yet */
  readonly inOtherTab = signal(false);
  private listening = false;

  /** Called at startup: finishes a sign-in coming back from Hardcover, or picks up the last one. */
  async restore(): Promise<void> {
    if (!this.configured()) return;
    this.listenForOtherTab();
    if (this.browser.getPending() && isHardcoverReturn(this.browser.currentUrl())) {
      await this.completeSignIn();
      return;
    }
    const session = await this.browser.load<StoredSession>(SESSION_KEY);
    if (!session) return;
    if (session.refreshToken && !session.sealed && !session.lentTo) {
      await this.retireUnsealed(session.refreshToken);
      return;
    }
    if (!session.sealed && !session.lentTo) return;
    this.account.set(session.account);
    this.status.set('signed-in');
    if (session.lentTo) {
      this.lentTo.set(session.lentTo);
      // a sync that ended while the page was closed hands the sign-in back now
      void this.collect();
    }
  }

  /**
   * A sign-in kept the way this page used to keep it - a refresh token anyone reading this
   * browser's storage could use. Revoked on Hardcover and forgotten: the reader signs in again,
   * and from then on only the sealed form is kept.
   */
  private async retireUnsealed(refreshToken: string): Promise<void> {
    await this.browser.exclusive(async () => {
      try {
        await this.browser.fetch(REVOKE_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: refreshToken, client_id: this.clientId() }),
        });
      } catch {
        // forgotten here either way; it lapses on Hardcover's own clock
      }
      await this.browser.remove(SESSION_KEY);
    });
    this.error.set('FicFairy now keeps your Hardcover sign-in so that only the helper can use it. Please sign in to Hardcover again.');
    this.visit.note('Hardcover: an unsealed sign-in from before was revoked and forgotten');
  }

  /**
   * Lend the sign-in to a sync on the helper (`run_hardcover`): `start` is handed the sealed
   * sign-in and answers the job id. Under the lock the account check takes, so no tab uses the
   * sign-in while it is handed over; afterwards this browser holds none until `collect`.
   */
  async lend(start: (signIn: { sealed: string }) => Promise<string>): Promise<string> {
    return this.browser.exclusive(async () => {
      const session = await this.browser.load<StoredSession>(SESSION_KEY);
      if (!session?.sealed) throw new HardcoverError('You are not signed in to Hardcover.', 401);
      const jobId = await start({ sealed: session.sealed });
      await this.browser.save(SESSION_KEY, { sealed: '', account: session.account, lentTo: jobId } satisfies StoredSession);
      this.lentTo.set(jobId);
      return jobId;
    });
  }

  /**
   * Take the sign-in back from the helper once its sync has ended - sealed afresh, since
   * Hardcover replaced the refresh token on the way. Left lent while the sync goes on, or when the
   * helper does not answer; signed out, saying so, when Hardcover ended it or the helper no longer
   * has it (it restarted, or the page stayed away an hour) - then signing in again is the only way back.
   */
  async collect(): Promise<void> {
    await this.browser.exclusive(async () => {
      const session = await this.browser.load<StoredSession>(SESSION_KEY);
      if (!session?.lentTo) {
        this.lentTo.set('');
        return;
      }
      const back = await this.jobs.collectHardcoverSignIn(session.lentTo);
      if (!back || back.state === 'going') return;
      if (back.state === 'back') {
        await this.browser.save(SESSION_KEY, { sealed: back.sealed, account: session.account } satisfies StoredSession);
        this.lentTo.set('');
        this.status.set('signed-in');
        return;
      }
      await this.forget();
      this.error.set(
        back.state === 'ended'
          ? 'Hardcover ended the sign-in during the sync. Please sign in again.'
          : 'Your Hardcover sign-in was with a sync on the helper, which no longer has it (it restarted, or an hour passed). Please sign in to Hardcover again.',
      );
      this.visit.note(`Hardcover: sign-in not collected from the helper (${back.state})`);
    });
  }

  /**
   * Sign in to Hardcover in a tab of its own, so this page stays as it is: the new tab comes back
   * from Hardcover to `restore`, finishes, tells this one (`listenForOtherTab`) and closes. Where
   * the browser will not open a tab, this one goes to Hardcover and comes back instead.
   */
  async signIn(): Promise<void> {
    if (!this.configured()) return;
    this.error.set('');
    this.listenForOtherTab();
    const tab = this.browser.openTab();
    const verifier = base64url(this.browser.random(64));
    const state = base64url(this.browser.random(16));
    // the page's own address with no query: it has to be a registered redirect uri exactly
    const here = new URL(this.browser.currentUrl());
    const redirectUri = here.origin + here.pathname;
    this.browser.setPending(JSON.stringify({ verifier, state, redirectUri, ...(tab ? { tab: true } : {}) } satisfies Pending));
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
      client_id: this.clientId(),
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: HARDCOVER_SCOPES.join(' '),
      state,
      code_challenge: base64url(new Uint8Array(await this.browser.sha256(verifier))),
      code_challenge_method: 'S256',
    }).toString();
    if (tab) {
      this.visit.note('Hardcover: sign-in opened in a new tab');
      this.inOtherTab.set(true);
      tab.go(url.toString());
      return;
    }
    this.visit.note('Hardcover: left to sign in');
    this.browser.redirect(url.toString());
  }

  /** stop waiting on the other tab - the reader closed it, or wants to start again */
  cancelOtherTab(): void {
    this.inOtherTab.set(false);
  }

  /**
   * How a sign-in in another tab ended - or, when this tab is shown again, whether one did: the
   * sealed sign-in is read from this browser's storage, which both tabs share.
   */
  private listenForOtherTab(): void {
    if (this.listening) return;
    this.listening = true;
    this.browser.listen(async (news) => {
      if (!this.inOtherTab() && !news.signedIn && !news.error) return;
      const session = await this.browser.load<StoredSession>(SESSION_KEY);
      if (session?.sealed && !session.lentTo) {
        this.account.set(session.account);
        this.status.set('signed-in');
        this.error.set('');
        this.inOtherTab.set(false);
        this.visit.note('Hardcover: signed in, in the other tab');
      } else if (news.error) {
        // the other tab's visit log is its own, and it closes: what went wrong is noted here
        this.visit.note(`Hardcover: the sign-in tab reported - ${news.error}`);
        this.error.set(news.error);
        this.inOtherTab.set(false);
      }
    });
  }

  /**
   * Sign out: revoked on Hardcover - so FicFairy leaves the reader's authorized apps rather than
   * sitting there as an idle session (Hardcover's own advice) - and forgotten in this browser, the
   * stored sign-in and any sign-in half made alike. The helper does the revoking, since only it can
   * open the sealed sign-in; lent to a sync, it stops the sync too. Answers whether Hardcover took
   * the revoke; this browser forgets the sign-in either way, and `error` says when it could not be told.
   */
  async signOut(): Promise<boolean> {
    return this.browser.exclusive(async () => {
      const session = await this.browser.load<StoredSession>(SESSION_KEY);
      let revoked = true;
      if (session?.lentTo) revoked = await this.jobs.signOutOfHardcover(session.lentTo);
      else if (session?.sealed) revoked = await this.jobs.hardcoverSignOut(session.sealed);
      await this.forget();
      this.browser.clearPending();
      this.error.set(
        revoked
          ? ''
          : 'Signed out in this browser, but Hardcover could not be told. To end the sign-in there too, remove FicFairy from the authorized apps in your Hardcover account settings.',
      );
      this.visit.note(`Hardcover: signed out${revoked ? ', revoked on Hardcover' : ' - Hardcover could not be told'}`);
      return revoked;
    });
  }

  /**
   * Ask Hardcover, through the helper, who is signed in and whether they may sync: a supporter, or
   * any librarian. Checked when the window opens - and by the helper at the start of every sync,
   * since a membership can end. The helper answers the sign-in sealed afresh, kept at once.
   */
  async checkAccount(): Promise<HardcoverAccount> {
    return this.browser.exclusive(async () => {
      const session = await this.browser.load<StoredSession>(SESSION_KEY);
      if (session?.lentTo) {
        if (session.account) return session.account;
        throw new HardcoverError('Your Hardcover sign-in is with a sync on the helper until it ends.', 409);
      }
      if (!session?.sealed) {
        await this.forget();
        throw new HardcoverError('You are not signed in to Hardcover.', 401);
      }
      const answer = await this.jobs.hardcoverAccount(session.sealed);
      if (answer.state === 'ended') {
        await this.forget();
        throw new HardcoverError('Your Hardcover sign-in has ended. Please sign in again.', 401);
      }
      const account = { ...answer.account, checkedAt: this.browser.now() };
      await this.browser.save(SESSION_KEY, { sealed: answer.sealed, account } satisfies StoredSession);
      this.account.set(account);
      return account;
    });
  }

  /** forget the sign-in in this browser */
  private async forget(): Promise<void> {
    await this.browser.remove(SESSION_KEY);
    this.lentTo.set('');
    this.account.set(null);
    this.status.set('signed-out');
  }

  /**
   * Back from Hardcover with a code: checked as this tab's own sign-in from Hardcover, then handed
   * to the helper to trade for the tokens - the browser never holds one it could use, only the
   * sealed sign-in the helper answers.
   */
  private async completeSignIn(): Promise<void> {
    const pending = this.readPending();
    this.browser.clearPending();
    const url = new URL(this.browser.currentUrl());
    const params = url.searchParams;
    const code = params.get('code') ?? '';
    const state = params.get('state') ?? '';
    const issuer = params.get('iss') ?? '';
    const denied = params.get('error') ?? '';
    const description = params.get('error_description') ?? '';
    for (const name of ['code', 'state', 'iss', 'error', 'error_description']) params.delete(name);
    this.browser.replaceUrl(url.pathname + (params.toString() ? `?${params}` : '') + url.hash);

    const where = pending?.tab ? 'in the new tab' : 'in this tab';
    this.visit.note(
      `Hardcover: back from Hardcover ${where} - ${code ? 'with a code' : 'no code'}${denied ? `, error ${denied}` : ''}` +
        `${pending ? '' : ', but no sign-in was started from this browser'}`,
    );
    if (denied) {
      this.finishedHere(
        pending,
        denied === 'access_denied' ? 'Hardcover sign-in was cancelled.' : `Hardcover would not sign you in: ${description || denied}`,
      );
      return;
    }
    if (!pending || !code) return;
    // the two checks that make the code one to trust: this page's own sign-in, from Hardcover
    if (state !== pending.state || issuer !== HARDCOVER_ISSUER) {
      this.finishedHere(pending, 'That Hardcover sign-in did not come from this page. Please try again.');
      return;
    }
    if (this.connection.guest()) {
      // the sign-in is finished by the helper, which a page in guest mode never asks
      this.finishedHere(
        pending,
        'Could not finish signing in to Hardcover: this page is in guest mode. Log in with the passcode (User settings, Advanced), then sign in to Hardcover again.',
      );
      return;
    }
    this.status.set('signing-in');
    this.visit.note('Hardcover: handing the sign-in to the helper to finish');
    try {
      const answer = await this.jobs.hardcoverSignIn({
        code,
        verifier: pending.verifier,
        redirectUri: pending.redirectUri,
        clientId: this.clientId(),
      });
      const account = { ...answer.account, checkedAt: this.browser.now() };
      await this.browser.save(SESSION_KEY, { sealed: answer.sealed, account } satisfies StoredSession);
      this.account.set(account);
      this.status.set('signed-in');
      this.visit.note('Hardcover: signed in');
      this.finishedHere(pending, '');
    } catch (error) {
      await this.forget();
      this.finishedHere(pending, `Could not finish signing in to Hardcover. ${error instanceof Error ? error.message : ''}`.trim());
    }
  }

  /**
   * Say how the sign-in ended: here, and to the tab that started it when it was started in
   * another - this tab, opened only to sign in, then closes. Where the browser keeps it open, it
   * shows the Hardcover window saying the same.
   */
  private finishedHere(pending: Pending | null, error: string): void {
    this.error.set(error);
    if (error) this.visit.note(`Hardcover: sign-in failed - ${error}`);
    if (!pending?.tab) return;
    this.browser.tell({ signedIn: !error, error });
    this.browser.closeThisTab();
  }

  private readPending(): Pending | null {
    try {
      const pending = JSON.parse(this.browser.getPending()) as Pending;
      return pending?.verifier && pending?.state ? pending : null;
    } catch {
      return null;
    }
  }
}
