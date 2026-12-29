/**
 * Signing in to Hardcover, and talking to its API - straight from the page.
 *
 * **OAuth with PKCE, as the Dropbox sign-in is** (`dropbox.ts`): FicFairy is registered with
 * Hardcover as a single page app (a public client). Its client id is public -
 * it is in every sign-in address - and reaches the page from `app-config.json`
 * (`hardcoverClientId`), written by the build; a page built with none offers no sync.
 *
 * Hardcover's token endpoint and API both answer CORS, so the page signs in and checks the
 * account itself. **The sync runs on the helper** (`run_hardcover`): the page lends it the sign-in
 * for the one sync (`lend`) and takes the newest refresh token back once it ends (`collect`).
 *
 * Tokens: the access token is kept in memory only; the refresh token in IndexedDB. **Hardcover
 * rotates the refresh token on every use and treats a reused one as stolen**, revoking the whole
 * chain - so every refresh runs under a Web Lock and reads the stored token again inside it, so
 * two tabs never spend the same one.
 */

import { Injectable, computed, inject, signal } from '@angular/core';
import { base64url } from './dropbox';
import { deleteValue, getValue, putValue } from './folder-store';
import { HelperConnection } from './helper-connection';
import { Jobs } from './jobs';
import { VisitLog } from './visit-log';

export const HARDCOVER_ISSUER = 'https://api.hardcover.app';
const AUTHORIZE_URL = 'https://hardcover.app/oauth2/authorize';
const TOKEN_URL = 'https://api.hardcover.app/oauth2/token';
const REVOKE_URL = 'https://api.hardcover.app/oauth2/revoke';
export const GRAPHQL_URL = 'https://api.hardcover.app/v1/graphql';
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
const EXPIRY_MARGIN_MS = 60_000;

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
  refreshToken: string;
  account: HardcoverAccount | null;
  /**
   * The sync on the helper the sign-in is lent to, by job id. While it is set the refresh token
   * here is spent (empty): Hardcover rotates it on every use and the helper is the one using it,
   * so the page sends nothing to Hardcover until it collects the newest one back (`collect`).
   */
  lentTo?: string;
}

interface Pending {
  verifier: string;
  state: string;
  redirectUri: string;
}

interface Tokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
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

  getPending(): string {
    try {
      return sessionStorage.getItem(PENDING_KEY) ?? '';
    } catch {
      return '';
    }
  }

  setPending(value: string): void {
    try {
      sessionStorage.setItem(PENDING_KEY, value);
    } catch {
      // a private window - the sign-in fails on the way back and says so
    }
  }

  clearPending(): void {
    try {
      sessionStorage.removeItem(PENDING_KEY);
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

  private accessToken = '';
  private expiresAt = 0;
  private refreshing: Promise<string> | null = null;

  /** Called at startup: finishes a sign-in coming back from Hardcover, or picks up the last one. */
  async restore(): Promise<void> {
    if (!this.configured()) return;
    if (this.browser.getPending() && isHardcoverReturn(this.browser.currentUrl())) {
      await this.completeSignIn();
      return;
    }
    const session = await this.browser.load<StoredSession>(SESSION_KEY);
    if (!session?.refreshToken && !session?.lentTo) return;
    this.account.set(session.account);
    this.status.set('signed-in');
    if (session.lentTo) {
      this.lentTo.set(session.lentTo);
      // a sync that ended while the page was closed hands the sign-in back now
      void this.collect();
    }
  }

  /**
   * Lend the sign-in to a sync on the helper (`run_hardcover`): `start` is handed the refresh
   * token and client id and answers the job id. Under the same lock as a refresh, so no tab spends
   * the token while it is being handed over; afterwards this browser holds none until `collect`.
   */
  async lend(start: (signIn: { refreshToken: string; clientId: string }) => Promise<string>): Promise<string> {
    return this.browser.exclusive(async () => {
      const session = await this.browser.load<StoredSession>(SESSION_KEY);
      if (!session?.refreshToken) throw new HardcoverError('You are not signed in to Hardcover.', 401);
      const jobId = await start({ refreshToken: session.refreshToken, clientId: this.clientId() });
      await this.browser.save(SESSION_KEY, { ...session, refreshToken: '', lentTo: jobId } satisfies StoredSession);
      this.forgetAccessToken();
      this.lentTo.set(jobId);
      return jobId;
    });
  }

  /**
   * Take the sign-in back from the helper once its sync has ended - the newest refresh token,
   * since Hardcover rotated it. Left lent while the sync goes on, or when the helper does not
   * answer; signed out, saying so, when Hardcover ended it or the helper no longer has it (it
   * restarted, or the page stayed away an hour) - then signing in again is the only way back.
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
        await this.browser.save(SESSION_KEY, { refreshToken: back.refreshToken, account: session.account } satisfies StoredSession);
        this.lentTo.set('');
        this.status.set('signed-in');
        return;
      }
      await this.browser.remove(SESSION_KEY);
      this.lentTo.set('');
      this.forgetAccessToken();
      this.account.set(null);
      this.status.set('signed-out');
      this.error.set(
        back.state === 'ended'
          ? 'Hardcover ended the sign-in during the sync. Please sign in again.'
          : 'Your Hardcover sign-in was with a sync on the helper, which no longer has it (it restarted, or an hour passed). Please sign in to Hardcover again.',
      );
      this.visit.note(`Hardcover: sign-in not collected from the helper (${back.state})`);
    });
  }

  /** Leave for Hardcover to sign in. The page comes back to `restore`. */
  async signIn(): Promise<void> {
    if (!this.configured()) return;
    this.error.set('');
    const verifier = base64url(this.browser.random(64));
    const state = base64url(this.browser.random(16));
    // the page's own address with no query: it has to be a registered redirect uri exactly
    const here = new URL(this.browser.currentUrl());
    const redirectUri = here.origin + here.pathname;
    this.browser.setPending(JSON.stringify({ verifier, state, redirectUri } satisfies Pending));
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
    this.visit.note('Hardcover: left to sign in');
    this.browser.redirect(url.toString());
  }

  /** Forget the session here, and ask Hardcover to revoke it (which revokes both tokens). */
  /**
   * Sign out: revoked on Hardcover - so FicFairy leaves the reader's authorized apps rather than
   * sitting there as an idle session (Hardcover's own advice) - and forgotten in this browser, the
   * stored session and any sign-in half made alike. Lent to a sync on the helper, the helper is
   * asked to stop it, revoke the sign-in and forget it. Answers whether Hardcover took the revoke;
   * this browser forgets the sign-in either way, and `error` says when Hardcover could not be told.
   */
  async signOut(): Promise<boolean> {
    return this.browser.exclusive(async () => {
      const session = await this.browser.load<StoredSession>(SESSION_KEY);
      let revoked = true;
      if (session?.lentTo) {
        revoked = await this.jobs.signOutOfHardcover(session.lentTo);
      } else {
        const token = session?.refreshToken || this.accessToken;
        if (token) revoked = await this.revoke(token);
      }
      await this.browser.remove(SESSION_KEY);
      this.browser.clearPending();
      this.lentTo.set('');
      this.forgetAccessToken();
      this.account.set(null);
      this.status.set('signed-out');
      this.error.set(
        revoked
          ? ''
          : 'Signed out in this browser, but Hardcover could not be told. To end the sign-in there too, remove FicFairy from the authorized apps in your Hardcover account settings.',
      );
      this.visit.note(`Hardcover: signed out${revoked ? ', revoked on Hardcover' : ' - Hardcover could not be told'}`);
      return revoked;
    });
  }

  /** revoke a token on Hardcover - either token revokes both */
  private async revoke(token: string): Promise<boolean> {
    try {
      const response = await this.browser.fetch(REVOKE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token, client_id: this.clientId() }),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /** an access token good for at least a minute, refreshing (once, across tabs) when it is not */
  async token(): Promise<string> {
    if (this.accessToken && this.browser.now() < this.expiresAt - EXPIRY_MARGIN_MS) return this.accessToken;
    this.refreshing ??= this.refresh().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  /** the token in hand has been refused: the next call refreshes */
  forgetAccessToken(): void {
    this.accessToken = '';
    this.expiresAt = 0;
  }

  /**
   * Ask Hardcover who is signed in and whether they may sync: a supporter, or any librarian.
   * Checked after sign-in and at the start of every sync - a membership can end.
   */
  async checkAccount(api: HardcoverApi): Promise<HardcoverAccount> {
    type Me = { id: number; username: string; pro: boolean; librarian_roles: unknown };
    const data = await api.query<{ me: Me[] | Me }>(
      'query { me { id username pro librarian_roles } }',
    );
    const me = Array.isArray(data.me) ? data.me[0] : data.me;
    if (!me) throw new HardcoverError('Hardcover did not say who is signed in.');
    const roles = Array.isArray(me.librarian_roles) ? me.librarian_roles : [];
    const account: HardcoverAccount = {
      id: me.id,
      username: String(me.username ?? ''),
      allowed: me.pro === true || roles.length > 0,
      checkedAt: this.browser.now(),
    };
    this.account.set(account);
    const session = await this.browser.load<StoredSession>(SESSION_KEY);
    if (session?.refreshToken) await this.browser.save(SESSION_KEY, { ...session, account });
    return account;
  }

  private async refresh(): Promise<string> {
    return this.browser.exclusive(async () => {
      // another tab may have refreshed while this one waited: its token is the one to spend
      const session = await this.browser.load<StoredSession>(SESSION_KEY);
      // lent to a sync on the helper: it alone may spend the token until it is collected back
      if (session?.lentTo) throw new HardcoverError('Your Hardcover sign-in is with a sync on the helper until it ends.', 409);
      if (!session?.refreshToken) {
        await this.endedByHardcover();
        throw new HardcoverError('You are not signed in to Hardcover.', 401);
      }
      const response = await this.browser.fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: session.refreshToken,
          client_id: this.clientId(),
        }),
      });
      if (response.status === 400 || response.status === 401) {
        await this.endedByHardcover();
        throw new HardcoverError('Hardcover ended the sign-in. Please sign in again.', 401);
      }
      if (!response.ok) throw new HardcoverError(`Hardcover would not refresh the sign-in (${response.status}).`, response.status);
      const tokens = (await response.json()) as Tokens;
      // saved before anything else: the old one is spent the moment Hardcover answered
      if (tokens.refresh_token) await this.browser.save(SESSION_KEY, { ...session, refreshToken: tokens.refresh_token });
      this.keep(tokens);
      return this.accessToken;
    });
  }

  private async endedByHardcover(): Promise<void> {
    await this.browser.remove(SESSION_KEY);
    this.forgetAccessToken();
    this.account.set(null);
    this.status.set('signed-out');
  }

  private keep(tokens: Tokens): void {
    this.accessToken = tokens.access_token;
    this.expiresAt = this.browser.now() + (tokens.expires_in ?? 3600) * 1000;
  }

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

    if (denied) {
      this.error.set(
        denied === 'access_denied'
          ? 'Hardcover sign-in was cancelled.'
          : `Hardcover would not sign you in: ${description || denied}`,
      );
      return;
    }
    if (!pending || !code) return;
    // the two checks that make the code one to trust: this tab's own sign-in, from Hardcover
    if (state !== pending.state || issuer !== HARDCOVER_ISSUER) {
      this.error.set('That Hardcover sign-in did not come from this page. Please try again.');
      return;
    }
    this.status.set('signing-in');
    try {
      const response = await this.browser.fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: pending.verifier,
          redirect_uri: pending.redirectUri,
          client_id: this.clientId(),
        }),
      });
      if (!response.ok) throw new HardcoverError(`Hardcover answered ${response.status}.`, response.status);
      const tokens = (await response.json()) as Tokens;
      if (!tokens.refresh_token) throw new HardcoverError('Hardcover sent no refresh token.');
      await this.browser.save(SESSION_KEY, { refreshToken: tokens.refresh_token, account: null } satisfies StoredSession);
      this.keep(tokens);
      this.status.set('signed-in');
      this.visit.note('Hardcover: signed in');
      await this.checkAccount(new HardcoverApi(this, this.browser));
    } catch (error) {
      await this.browser.remove(SESSION_KEY);
      this.forgetAccessToken();
      this.account.set(null);
      this.status.set('signed-out');
      this.error.set(`Could not finish signing in to Hardcover. ${error instanceof Error ? error.message : ''}`.trim());
    }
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

/** Hardcover's documented limits for a free account - the stricter, so they hold for anyone */
export const BURST = 10;
export const PER_MINUTE = 60;

/**
 * Hardcover's GraphQL API, paced to its limits.
 *
 * Hardcover counts every top-level field of a request against the limits (aliases included),
 * and refuses a request holding more than the burst. So every call says how many fields it holds
 * (`cost`), and waits for that many from a bucket of `BURST` refilling at `PER_MINUTE` - never a
 * 429 to recover from in the ordinary way. A 429 is still waited out (`Retry-After`), and a 401
 * refreshes the token once.
 */
export class HardcoverApi {
  private tokens = BURST;
  private filledAt: number;
  /** what Hardcover said is left of today's requests, when it said */
  dailyRemaining: number | null = null;
  /** how many requests this sync has sent */
  sent = 0;
  /**
   * told of every request Hardcover did not answer cleanly - its status and what it said - so the
   * sync's log holds them; set by the sync
   */
  onFailure: ((line: string) => void) | null = null;
  /** told when Hardcover asks for a wait (a 429) and for how long, so the sync can say so */
  onWaiting: ((seconds: number) => void) | null = null;

  constructor(
    private readonly session: Pick<HardcoverSession, 'token' | 'forgetAccessToken'>,
    private readonly browser: Pick<HardcoverBrowser, 'fetch' | 'wait' | 'now'>,
    private readonly stopped: () => boolean = () => false,
  ) {
    this.filledAt = browser.now();
  }

  async query<T>(query: string, variables: Record<string, unknown> = {}, cost = 1): Promise<T> {
    if (cost > BURST) throw new HardcoverError(`A request may hold at most ${BURST} fields.`);
    for (let attempt = 0; ; attempt++) {
      await this.take(cost);
      if (this.stopped()) throw new HardcoverStopped();
      const token = await this.session.token();
      const response = await this.browser.fetch(GRAPHQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ query, variables }),
      });
      this.sent++;
      const daily = Number(response.headers.get('x-ratelimit-daily-remaining'));
      if (response.headers.has('x-ratelimit-daily-remaining') && Number.isFinite(daily)) this.dailyRemaining = daily;
      if (!response.ok) {
        const said = await bodyOf(response);
        this.failed(query, response.status, said);
        if (response.status === 401 && attempt === 0) {
          this.session.forgetAccessToken();
          continue;
        }
        if (response.status !== 429 || attempt >= 5) {
          throw new HardcoverError(`Hardcover answered ${response.status}${errorWords(said)}.`, response.status);
        }
      }
      if (response.status === 429) {
        const after = Number(response.headers.get('retry-after'));
        const seconds = Number.isFinite(after) && after > 0 ? after : 30;
        this.onWaiting?.(seconds);
        await this.browser.wait(seconds * 1000);
        this.tokens = 0;
        this.filledAt = this.browser.now();
        continue;
      }
      const text = await response.text();
      let body: { data?: T; errors?: { message?: string; extensions?: { code?: string } }[] };
      try {
        body = JSON.parse(text);
      } catch {
        this.failed(query, response.status, text);
        throw new HardcoverError(`Hardcover answered ${response.status} with something that is not JSON.`, response.status);
      }
      if (body.errors?.length) {
        this.failed(query, response.status, JSON.stringify(body.errors));
        throw new HardcoverError(
          body.errors.map((e) => `${e.message ?? 'an error'}${e.extensions?.code ? ` (${e.extensions.code})` : ''}`).join('; '),
          response.status,
        );
      }
      return body.data as T;
    }
  }

  /** a request Hardcover did not answer cleanly, said in the sync's log: which request, the status, and the body */
  private failed(query: string, status: number, body: string): void {
    const what = requestName(query);
    this.onFailure?.(`Hardcover request failed${what ? ` (${what})` : ''}: HTTP ${status}${body.trim() ? ` - ${clip(body)}` : ' - no body'}`);
  }

  private async take(cost: number): Promise<void> {
    for (;;) {
      const now = this.browser.now();
      this.tokens = Math.min(BURST, this.tokens + ((now - this.filledAt) / 60_000) * PER_MINUTE);
      this.filledAt = now;
      if (this.tokens >= cost) {
        this.tokens -= cost;
        return;
      }
      if (this.stopped()) throw new HardcoverStopped();
      const wait = Math.ceil(((cost - this.tokens) / PER_MINUTE) * 60_000);
      await this.browser.wait(Math.min(wait, 1000));
    }
  }
}

/** the most of a response body the log keeps */
export const LOGGED_BODY_CHARS = 2000;

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > LOGGED_BODY_CHARS ? `${flat.slice(0, LOGGED_BODY_CHARS)}... (${flat.length} characters in all)` : flat;
}

/** a response's body as text, or '' when it cannot be read */
async function bodyOf(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

/** Hardcover's own words for a refusal - `{ error, error_description }` - for the error's message */
function errorWords(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: unknown; error_description?: unknown; message?: unknown };
    const words = [parsed.error, parsed.error_description ?? parsed.message].filter((w) => typeof w === 'string' && w).join(': ');
    return words ? `: ${words}` : '';
  } catch {
    return body.trim() ? `: ${clip(body).slice(0, 200)}` : '';
  }
}

/** what a request was for: its top-level fields' names, aliases aside - `insert_book, update_book` */
export function requestName(query: string): string {
  const open = query.indexOf('{');
  if (open < 0) return '';
  let depth = 0;
  let flat = '';
  for (const ch of query.slice(open + 1, query.lastIndexOf('}'))) {
    if (ch === '(' || ch === '{') depth++;
    else if (ch === ')' || ch === '}') depth--;
    else if (depth === 0) flat += ch;
  }
  const names = flat
    .split(/[\s:]+/)
    .filter((w) => /^\w+$/.test(w) && !/^m\d+$/.test(w));
  return [...new Set(names)].join(', ');
}

/** the sync was stopped: not an error, and never reported as one */
export class HardcoverStopped extends Error {
  constructor() {
    super('Stopped.');
  }
}
