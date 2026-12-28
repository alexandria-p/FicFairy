import { Component, computed, inject, input, output, signal } from '@angular/core';
import { HardcoverApi, HardcoverBrowser, HardcoverSession, MEMBERSHIP_URL } from './hardcover';
import { HardcoverState } from './hardcover-state';
import {
  CreateOrder,
  DAILY_NEW_BOOKS,
  DEFAULT_SYNC_OPTIONS,
  PRIVACY,
  Privacy,
  READING_STATUSES,
  ReadingStatus,
  SyncOptions,
  SyncResult,
  fandomsAmong,
  sameListName,
  typedTags,
  FicTagKinds,
  bookKinds,
  journalKinds,
  worksToSync,
} from './hardcover-sync';
import { DummyData } from './dummy-data';
import { JobEvent, Jobs } from './jobs';
import { DropboxSession } from './dropbox';
import { DropboxLibraryStore, LibraryStore, StorageRequest } from './library-store';
import { HelperConnection } from './helper-connection';
import { savedRunLogLines, savedTrimOldRunLogs } from './run-logs';
import { Library } from './library';
import { ProgressBar } from './progress-bar';
import { VisitLog } from './visit-log';
import { safeGet, safeSet } from './storage';

const OPTIONS_KEY = 'ao3.hardcoverOptions';

type Stage = 'options' | 'running' | 'done';

/** the options last used in this browser, over the defaults - the ticked works are never kept */
function savedOptions(): SyncOptions {
  try {
    const saved = JSON.parse(safeGet(OPTIONS_KEY) || '{}') as Partial<SyncOptions>;
    // saved before each list had a tick of its own: an empty name was the list unticked
    if (saved.useMainList === undefined && saved.mainList === '') Object.assign(saved, { useMainList: false, mainList: DEFAULT_SYNC_OPTIONS.mainList });
    if (saved.useRecList === undefined && saved.recList === '') Object.assign(saved, { useRecList: false, recList: DEFAULT_SYNC_OPTIONS.recList });
    // saved with one box for both: "add new tags to fics already there" unticked keeps both as they were
    const old = saved as Partial<SyncOptions> & { tagExisting?: boolean };
    if (old.tagExisting === false && old.keepBookTags === undefined && old.keepJournalTags === undefined)
      Object.assign(saved, { keepBookTags: true, keepJournalTags: true });
    delete old.tagExisting;
    // saved with one box for all of a fic's AO3 tags: ticked meant fandoms, relationships, characters and additional tags
    const older = saved as Partial<SyncOptions> & { ficTags?: boolean; journalFicTags?: boolean };
    if (older.ficTags && older.bookFandoms === undefined)
      Object.assign(saved, { bookFandoms: true, bookRelationships: true, bookCharacters: true, bookAdditional: true });
    if (older.journalFicTags && older.journalRelationships === undefined)
      Object.assign(saved, { journalFandoms: true, journalRelationships: true, journalCharacters: true, journalAdditional: true });
    // saved before the kinds sat under one box of their own: a kind ticked means the box is too
    if (saved.bookAo3Tags === undefined && (['bookFandoms', 'bookRelationships', 'bookCharacters', 'bookAdditional', 'bookRating'] as const).some((k) => saved[k]))
      saved.bookAo3Tags = true;
    delete older.ficTags;
    delete older.journalFicTags;
    const skipFandoms = Array.isArray(saved.skipFandoms) ? saved.skipFandoms.filter((f) => typeof f === 'string') : [];
    return { ...DEFAULT_SYNC_OPTIONS, ...saved, skipFandoms, workIds: null };
  } catch {
    return { ...DEFAULT_SYNC_OPTIONS };
  }
}

/**
 * The Sync with Hardcover window: signing in, the options, the sync itself and how it went.
 *
 * The sync runs on the helper (`run_hardcover`), as a run does - one at a time with them, in
 * History, and able to carry on in the background on the hosted copy with a library in Dropbox.
 * This window asks the options, lends the Hardcover sign-in, sends the works from the index the
 * page holds, and follows the sync's account; it writes only `hardcover/<account>.json`.
 */
@Component({
  selector: 'app-hardcover-dialog',
  imports: [ProgressBar],
  templateUrl: './hardcover-dialog.html',
  styleUrl: './hardcover-dialog.css',
})
export class HardcoverDialog {
  protected readonly session = inject(HardcoverSession);
  private readonly browser = inject(HardcoverBrowser);
  private readonly state = inject(HardcoverState);
  private readonly library = inject(Library);
  private readonly jobs = inject(Jobs);
  private readonly visit = inject(VisitLog);
  private readonly dummyData = inject(DummyData);
  private readonly dropbox = inject(DropboxSession);
  private readonly connection = inject(HelperConnection);

  /** the works ticked on the Works tab, by number; null syncs the whole index */
  readonly workIds = input<string[] | null>(null);
  readonly closed = output<void>();

  protected readonly membershipUrl = MEMBERSHIP_URL;
  protected readonly privacy = PRIVACY;
  protected readonly statuses = READING_STATUSES;
  protected readonly statusLabel = computed(() => READING_STATUSES.find((s) => s.id === this.options().status)?.label ?? 'Read');
  protected readonly dailyLimit = DAILY_NEW_BOOKS;
  protected readonly options = signal<SyncOptions>(savedOptions());
  protected readonly stage = signal<Stage>('options');
  protected readonly checking = signal(false);
  protected readonly problem = signal('');
  protected readonly lines = signal<string[]>([]);
  protected readonly progress = signal<{ percent: number | null; caption: string }>({ percent: null, caption: '' });
  protected readonly result = signal<SyncResult | null>(null);
  /** the sync going on the helper, followed by this window */
  private jobId = '';
  private closeStream: (() => void) | null = null;
  private readonly handled = new Set<string>();
  private storageQueue: Promise<void> = Promise.resolve();
  /** whether to carry on with the page closed: the hosted copy, with a library in Dropbox */
  protected readonly background = signal(false);
  /** the sync being followed was started in the background, so the window may be left */
  protected readonly backgroundRun = signal(false);
  protected readonly offersBackground = computed(() => !this.connection.isLocal() && !this.connection.guest());
  protected readonly backgroundBlocked = computed(() => {
    if (!(this.library.store() instanceof DropboxLibraryStore)) {
      return 'Only for a library in Dropbox: a folder on this computer can only be reached while this page is open.';
    }
    if (this.dropbox.status() !== 'signed-in') return 'Sign in to Dropbox first.';
    return '';
  });

  protected readonly ticked = computed(() => this.workIds()?.length ?? 0);
  /** the options, a page at a time: which fics, the library entry, lists, then a review and Start */
  protected readonly pages = 5;
  protected readonly pageTitles = ['Which fics', 'Library entries', 'Journal entries', 'Lists', 'Review and start'];
  protected readonly page = signal(1);
  /** what the sync is about to do, in words, for the last page */
  protected readonly review = computed(() => {
    const o = this.options();
    const seen = (id: number) => (id === 1 ? 'everyone' : id === 2 ? 'your followers' : 'you only');
    const n = this.covered();
    const fics = `${n} ${n === 1 ? 'fic' : 'fics'}`;
    const lines = [
      this.workIds() ? `Sync the selected fics: ${fics}.` : o.scope === 'recs' ? `Sync only your recs: ${fics}.` : `Sync all: ${fics}.`,
      o.onlyNew
        ? 'Fics already on your Hardcover profile are skipped and left as they are.'
        : 'Fics already on your Hardcover profile are updated.',
      o.create
        ? `Fics not on Hardcover are added to its database (at most ${this.dailyLimit} a day), ${this.orderWords()}.`
        : "Fics not on Hardcover are left out - none are added to Hardcover's database.",
      `Each is marked ${this.statusLabel()} in your library, visible to ${seen(o.entryPrivacy)}.`,
      o.rate ? 'Rated from your bookmark rating tags.' : 'No rating is sent.',
    ];
    const custom = (on: boolean, text: string) => (on ? typedTags(text) : []);
    // the AO3 tag kinds chosen, in words
    const kindWords = (k: FicTagKinds) =>
      [k.rating ? 'rating and category' : '', k.fandoms ? 'fandoms' : '', k.relationships ? 'relationships' : '', k.characters ? 'characters' : '', k.additional ? 'additional freeform tags' : '']
        .filter(Boolean);
    const theFics = (words: string[]) => (words.length ? `its AO3 ${words.join(', ')}` : '');
    if (o.journal) {
      const entryCustom = custom(o.useEntryTag, o.entryTag);
      const tagged = [
        ...entryCustom.map((t) => `"${t}"`),
        theFics(kindWords({ ...journalKinds(o), fandoms: false })),
        o.bookmarkTags ? 'your bookmark tags' : '',
      ].filter(Boolean);
      const tagWords = [
        ...tagged,
        o.journalFandoms ? 'its fandoms' : '',
        o.journalRecTag && o.journalRecName.trim() ? `"${o.journalRecName.trim()}" for a recommended bookmark` : '',
      ]
        .filter(Boolean)
        .join(', ')
        .replace(/, ([^,]*)$/, ' and $1');
      const taggedWith = tagWords ? `, tagged with ${tagWords}` : '';
      const holding = o.journalComment ? ', holding your bookmark comment' : '';
      if (entryCustom.length) {
        lines.push(`A journal entry for every fic${holding}${taggedWith}, visible to ${seen(o.journalPrivacy)}.`);
      } else if (o.journalComment || tagged.length) {
        const any = [o.journalComment ? 'a bookmark comment' : '', ...tagged].filter(Boolean).join(' or ');
        lines.push(`A journal entry for each fic with ${any} to add${taggedWith}, visible to ${seen(o.journalPrivacy)}. Fics with none of that get no entry.`);
      } else {
        lines.push('No journal entries - nothing is chosen to put in one.');
      }
    } else {
      lines.push('No journal entries.');
    }
    const onBook = [
      theFics(kindWords(bookKinds(o))),
      o.bookBookmarkTags ? 'your bookmark tags' : '',
      ...custom(o.useBookTags, o.bookCustomTags).map((t) => `"${t}"`),
      o.bookRecTag && o.bookRecName.trim() ? `"${o.bookRecName.trim()}" for a recommended bookmark` : '',
    ].filter(Boolean);
    if (onBook.length) lines.push(`Each fic's book on Hardcover gets ${onBook.join(', ')} as Tags, which everyone can see.`);
    if (o.bookWarnings) lines.push("Each fic's AO3 archive warnings go on its book's Content Warnings, which everyone can see.");
    if (!o.onlyNew && (o.keepJournalTags || o.keepBookTags)) {
      const kept = [o.keepJournalTags ? 'journal entries' : '', o.keepBookTags ? 'books' : ''].filter(Boolean).join(' and ');
      lines.push(`Fics already in your Hardcover profile keep the tags on their ${kept} as they are: no new tags are added.`);
    }
    const lists = [
      o.useMainList && o.mainList.trim() ? `every fic added to "${o.mainList.trim()}" list on Hardcover` : '',
      o.useRecList && o.recList.trim() ? `any recs added to "${o.recList.trim()}" list on Hardcover` : '',
      o.fandomLists
        ? `each fic added to a list for each of its fandoms${this.fandoms().length > this.fandomsTicked() ? ` (${this.fandomsTicked()} of ${this.fandoms().length} fandoms)` : ''}`
        : '',
    ].filter(Boolean);
    const seenBy = o.listPrivacy === 2 ? 'your followers' : 'you';
    lines.push(
      lists.length
        ? `Lists: ${lists.join(', ')}. If a new list needs to be made, it will ${o.listPrivacy === 1 ? 'be visible to everyone' : `only be visible to ${seenBy}`}.`
        : 'No lists.',
    );
    return lines;
  });
  /** the order fics are worked through, in words, for the how-it-works section */
  protected readonly orderWords = computed(() => {
    switch (this.options().createOrder) {
      case 'newest':
        return 'newest bookmarks first';
      case 'oldest':
        return 'oldest bookmarks first';
      default:
        return 'recs first, then fics with a rating tag, then the newest bookmarks';
    }
  });
  protected readonly title = computed(() => {
    const n = this.ticked();
    if (!this.workIds()) return 'Sync with Hardcover';
    return `Sync ${n} ${n === 1 ? 'work' : 'works'} with Hardcover`;
  });
  /** the fics this sync covers, with the options as they stand */
  private readonly coveredWorks = computed(() =>
    worksToSync(this.library.worksById().values(), { ...this.options(), workIds: this.workIds() }),
  );
  protected readonly covered = computed(() => this.coveredWorks().length);
  /** every fandom among those fics, ticked unless left out before - for "Make a list for each fandom" */
  protected readonly fandoms = computed(() => {
    const skipped = this.options().skipFandoms;
    return fandomsAmong(this.coveredWorks()).map((f) => ({ ...f, ticked: !skipped.some((s) => sameListName(s, f.name)) }));
  });
  protected readonly fandomsTicked = computed(() => this.fandoms().filter((f) => f.ticked).length);
  /** the creation order matters only when more than a day's worth of fic pages could be wanted */
  protected readonly asksOrder = computed(() => this.options().create && (!this.workIds() || this.ticked() > DAILY_NEW_BOOKS));
  protected readonly runGoing = computed(() => this.jobs.activeRuns().length > 0);
  protected readonly dummy = computed(() => this.dummyData.active());
  protected readonly canStart = computed(
    () =>
      this.session.status() === 'signed-in' &&
      !!this.session.account()?.allowed &&
      !!this.library.store() &&
      !this.runGoing() &&
      // made-up fics never reach a real Hardcover profile
      !this.dummyData.active() &&
      this.covered() > 0 &&
      !this.checking(),
  );

  constructor() {
    // a sync already going on the helper - one left in the background - is followed again,
    // its account replayed from the start
    const lent = this.session.lentTo();
    const going = lent && this.jobs.activeRuns().some((run) => run.id === lent);
    if (going) {
      this.backgroundRun.set(true);
      this.follow(lent, null);
      return;
    }
    // a sync over since: its sign-in comes back first
    if (lent) void this.session.collect().then(() => { if (this.session.status() === 'signed-in') void this.check(); });
    // a membership can end: checked again whenever the window opens signed in
    else if (this.session.status() === 'signed-in') void this.check();
  }

  protected next(): void {
    if (this.page() < this.pages) this.page.update((n) => n + 1);
    else void this.start();
  }


  /** a fandom ticked or unticked for a list of its own - remembered for next time */
  protected tickFandom(name: string, ticked: boolean): void {
    const rest = this.options().skipFandoms.filter((s) => !sameListName(s, name));
    this.set('skipFandoms', ticked ? rest : [...rest, name]);
  }

  protected tickAllFandoms(ticked: boolean): void {
    const shown = this.fandoms().map((f) => f.name);
    const rest = this.options().skipFandoms.filter((s) => !shown.some((name) => sameListName(s, name)));
    this.set('skipFandoms', ticked ? rest : [...rest, ...shown]);
  }

  protected back(): void {
    this.page.update((n) => Math.max(1, n - 1));
  }

  protected set<K extends keyof SyncOptions>(key: K, value: SyncOptions[K]): void {
    this.options.update((o) => ({ ...o, [key]: value }));
    const { workIds: _ignored, ...kept } = this.options();
    void _ignored;
    safeSet(OPTIONS_KEY, JSON.stringify(kept));
  }

  protected setPrivacy(key: 'entryPrivacy' | 'journalPrivacy' | 'listPrivacy', value: string): void {
    this.set(key, Number(value) as Privacy);
  }

  protected setStatus(value: string): void {
    const status = Number(value) as ReadingStatus;
    if (READING_STATUSES.some((s) => s.id === status)) this.set('status', status);
  }

  protected setOrder(value: string): void {
    this.set('createOrder', value as CreateOrder);
  }

  protected signIn(): void {
    void this.session.signIn();
  }

  protected async signOut(): Promise<void> {
    await this.session.signOut();
  }

  private api(): HardcoverApi {
    return new HardcoverApi(this.session, this.browser);
  }

  private async check(): Promise<void> {
    this.checking.set(true);
    this.problem.set('');
    try {
      await this.session.checkAccount(this.api());
    } catch (error) {
      this.problem.set(`Could not check your Hardcover account. ${error instanceof Error ? error.message : ''}`.trim());
    } finally {
      this.checking.set(false);
    }
  }

  /**
   * Start the sync on the helper (`run_hardcover`): the sign-in is lent to it for the sync, the
   * works go from the index this page holds, and the window follows it as a run's does.
   */
  protected async start(): Promise<void> {
    const store = this.library.store();
    if (!this.canStart() || !store) return;
    this.problem.set('');
    this.lines.set([]);
    this.result.set(null);
    this.stage.set('running');
    this.state.busy.set(true);
    this.progress.set({ percent: null, caption: 'Starting...' });
    const options = { ...this.options(), workIds: this.workIds() };
    // the reading history stays behind: the sync reads only the newest reading
    const works = this.coveredWorks().map(({ indexes: _history, ...work }) => (void _history, work as Record<string, unknown>));
    const background = this.background() && !this.backgroundBlocked();
    const logLines = savedRunLogLines();
    const trimLogs = savedTrimOldRunLogs();
    this.visit.note(`Hardcover: sync started (${this.workIds() ? `${this.ticked()} ticked works` : options.scope}${background ? ', in the background' : ''})`);
    try {
      const jobId = await this.session.lend((hardcover) =>
        this.jobs.startHardcover({
          options: options as unknown as Record<string, unknown>,
          works,
          background,
          hardcover,
          dropbox: background ? this.dropbox.handover() : null,
          ...(this.connection.isLocal() || logLines === null ? {} : { runLogMaxLines: logLines }),
          ...(this.connection.isLocal() || trimLogs === null ? {} : { trimOldRunLogs: trimLogs }),
        }),
      );
      this.backgroundRun.set(background);
      void this.jobs.refreshActiveRuns();
      this.follow(jobId, store);
    } catch (error) {
      this.problem.set(`The sync could not start: ${error instanceof Error ? error.message : String(error)}`);
      this.state.busy.set(false);
      this.stage.set('options');
    }
  }

  /** a sync going on the helper: its account, read from the start (a background one's replayed) */
  private follow(jobId: string, store: LibraryStore | null): void {
    this.jobId = jobId;
    this.stage.set('running');
    this.state.busy.set(true);
    this.closeStream?.();
    this.closeStream = this.jobs.stream(
      jobId,
      (event) => this.onEvent(event, store),
      () => void this.ended(store),
    );
  }

  private onEvent(event: JobEvent, store: LibraryStore | null): void {
    switch (event.type) {
      case 'storage': {
        // a sync this page started reaches the library through it, as a run does
        const request = event as unknown as StorageRequest;
        if (!store || !this.jobId || this.handled.has(request.id)) return;
        this.handled.add(request.id);
        const jobId = this.jobId;
        this.storageQueue = this.storageQueue.then(() => this.jobs.answerStorage(jobId, request, store));
        return;
      }
      case 'message':
        if (event.text) this.lines.update((lines) => [...lines, event.text!]);
        return;
      case 'hardcoverProgress': {
        const total = event.total ?? 0;
        const done = event.done ?? 0;
        const label = event.label ?? '';
        this.progress.set({ percent: total ? Math.round((done / total) * 100) : null, caption: total ? `${label} (${done} of ${total})` : `${label}...` });
        return;
      }
      case 'hardcoverResult':
        this.result.set(event.result as SyncResult);
        return;
      case 'failed':
        this.problem.set(event.signInEnded ? 'Hardcover ended the sign-in. Please sign in again.' : event.error ?? 'The sync stopped.');
        this.visit.note('Hardcover: sync failed');
        return;
      case 'finished':
        if (event.cancelled) this.visit.note('Hardcover: sync stopped');
        return;
    }
  }

  /** the event stream ended: the sync is over (or the helper went away) - take back the sign-in */
  private async ended(store: LibraryStore | null): Promise<void> {
    const jobId = this.jobId;
    this.closeStream = null;
    if (!jobId) return;
    await this.storageQueue;
    const result = this.result();
    if (result) this.visit.note(`Hardcover: sync ended - ${result.made} added, ${result.updated} updated, ${result.waiting.length} waiting, ${result.failures.length} failed`);
    await this.session.collect();
    await this.state.load(store ?? this.library.store());
    this.jobs.forgetHistory();
    void this.jobs.refreshActiveRuns();
    this.state.busy.set(false);
    this.stage.set('done');
  }

  protected async stop(): Promise<void> {
    if (!this.jobId) return;
    try {
      await this.jobs.cancel(this.jobId);
    } catch {
      // the stream ending says how it went
    }
  }

  /** a background sync goes on without this window: closing it stops nothing */
  protected leaveInBackground(): void {
    this.closeStream?.();
    this.closeStream = null;
    this.state.busy.set(false);
    this.closed.emit();
  }

  protected close(): void {
    if (this.stage() === 'running') return;
    this.closeStream?.();
    this.closed.emit();
  }
}
