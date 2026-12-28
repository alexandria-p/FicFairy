import { describe, expect, it } from 'vitest';
import { Bookmark } from './bookmarks';
import { HardcoverAccount, HardcoverApi } from './hardcover';
import {
  DEFAULT_SYNC_OPTIONS,
  DEFAULT_FILING,
  FAN_FICTION,
  HardcoverSync,
  SyncFile,
  SyncOptions,
  creationOrder,
  descriptionFor,
  filingFrom,
  gql,
  isSyncFile,
  payloadFor,
  ficTagsOf,
  isSpoiler,
  EVERY_FIC_TAG,
  ratingFromTags,
  sameBook,
  syncFilePath,
  worksToSync,
} from './hardcover-sync';
import { MemoryStore } from './memory-store';

const ACCOUNT: HardcoverAccount = { id: 7, username: 'reader', allowed: true, checkedAt: 0 };
const NOW = Date.parse('2026-12-28T12:00:00Z');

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

/**
 * Hardcover, standing in: answers each query by what it asks for, and records every request with
 * how many fields it held - so a test can count what the sync spent, and what it asked to make.
 */
class FakeHardcover {
  requests: { query: string; variables: Record<string, unknown>; cost: number }[] = [];
  /** books on Hardcover, by title */
  /** a book's description: a fake book has one unless set to '' */
  books: { id: number; slug: string; title: string; authors: string[]; description?: string; category?: number; inSeries?: boolean }[] = [];
  /** series on Hardcover, by name, as `series(where: {name...})` finds them */
  series: { id: number; name: string }[] = [];
  /** how many books this account made in the last day, as Hardcover counts */
  madeToday = 0;
  /** a new book's page address only once its details are set ('update'), or only later ('later') */
  slugLate: '' | 'update' | 'later' = '';
  /** throttle every insert_book after this many */
  throttleAfter = Infinity;
  made = 0;
  userBooks: { id: number; book_id: number; status_id: number; rating: number | null; privacy_setting_id: number }[] = [];
  lists: { id: number; name: string }[] = [];
  listBooks: { id: number; list_id: number; book_id: number }[] = [];
  categoryAfterUpdate = FAN_FICTION;
  /** tags this account already gave books */
  /** books this account has any reading journal entry for */
  journaled: number[] = [];
  taggings: { taggable_id: number; spoiler: boolean; tag: { tag: string; tag_category: { category: string } } }[] = [];
  private next = 1000;

  async query<T>(query: string, variables: Record<string, unknown> = {}, cost = 1): Promise<T> {
    this.requests.push({ query, variables, cost });
    return this.answer(query, variables) as T;
  }

  get mutations(): string[] {
    return this.requests.filter((r) => r.query.startsWith('mutation')).map((r) => r.query);
  }

  inserted(name: string): number {
    return this.mutations.reduce((n, q) => n + (q.match(new RegExp(`${name}\\(`, 'g'))?.length ?? 0), 0);
  }

  tagCategories: { category: string; slug: string }[] = [];
  /** set by the sync, as on the real api */
  onFailure: ((line: string) => void) | null = null;
  onWaiting: ((seconds: number) => void) | null = null;

  private answer(query: string, variables: Record<string, unknown>): unknown {
    if (query.includes('tag_categories')) return { tag_categories: this.tagCategories };
    if (query.includes('books_aggregate')) return { books_aggregate: { aggregate: { count: this.madeToday } } };
    if (query.includes('book_category_id: {_eq: 5}') && query.startsWith('query {')) {
      return { books: [{ literary_type_id: 1, editions: [{ reading_format_id: 4, edition_format: 'Web' }] }] };
    }
    if (query.includes('books(where: {title')) {
      const titles = variables['titles'] as string[];
      return {
        books: this.books
          .filter((b) => titles.includes(b.title))
          .map((b) => ({ id: b.id, slug: b.slug, title: b.title, contributions: b.authors.map((name) => ({ author: { name } })) })),
      };
    }
    if (query.includes('books(where: {id')) {
      const ids = variables['ids'] as number[];
      return {
        books: this.books
          .filter((b) => ids.includes(b.id))
          .map((b) => ({
            id: b.id,
            slug: b.slug,
            title: b.title,
            description: b.description ?? 'Already described.',
            book_category_id: b.category ?? 5,
            contributions: b.authors.map((name, i) => ({ author: { id: 900 + i, name } })),
            book_series: b.inSeries ? [{ id: 1 }] : [],
          })),
      };
    }
    if (query.includes('series(where: {name')) {
      return { series: this.series.filter((x) => x.name === variables['name']).map((x) => ({ id: x.id })) };
    }
    if (query.includes('search(')) return { search: { results: { hits: [] } } };
    if (query.includes('authors(where')) return { authors: [] };
    if (query.includes('lists(where')) return { lists: this.lists };
    if (query.includes('user_books(where')) {
      const ids = variables['ids'] as number[];
      return { user_books: this.userBooks.filter((u) => ids.includes(u.book_id)) };
    }
    if (query.includes('distinct_on: book_id')) {
      const ids = variables['ids'] as number[];
      return { reading_journals: this.journaled.filter((id) => ids.includes(id)).map((book_id) => ({ book_id })) };
    }
    if (query.includes('reading_journals(where')) return { reading_journals: [] };
    if (query.includes('list_books(where')) return { list_books: this.listBooks };
    if (query.includes('taggings(where')) {
      const ids = variables['ids'] as number[];
      return { taggings: this.taggings.filter((t) => ids.includes(t.taggable_id)) };
    }
    if (query.startsWith('mutation')) {
      const data: Record<string, unknown> = {};
      const fields = [...query.matchAll(/(m\d+): (\w+)\(/g)];
      if (!fields.length) {
        const name = /mutation \{ (\w+)\(/.exec(query)![1];
        data[name] = this.mutate(name, query);
        return data;
      }
      for (const [, alias, name] of fields) data[alias] = this.mutate(name, query);
      return data;
    }
    throw new Error(`unexpected query: ${query}`);
  }

  private mutate(name: string, query: string): unknown {
    const id = this.next++;
    switch (name) {
      case 'insert_book':
        if (this.made >= this.throttleAfter) return { id: null, created: false, throttled: true, errors: null, edition: null };
        this.made++;
        if (this.slugLate) this.books.push({ id, slug: `fic-${id}`, title: `made ${id}`, authors: [] });
        return { id, created: true, throttled: false, errors: null, edition: { book: { id, slug: this.slugLate ? '' : `fic-${id}` } } };
      case 'update_book': {
        const bookId = Number(/update_book\(id: (\d+)/.exec(query)?.[1]);
        return { errors: null, book: { book_category_id: this.categoryAfterUpdate, slug: this.slugLate === 'update' ? `fic-${bookId}` : null } };
      }
      case 'insert_author':
        return { id, errors: null };
      case 'insert_serie': {
        this.series.push({ id, name: /name: "([^"]+)"/.exec(query)?.[1] ?? '' });
        return { id, errors: null };
      }
      case 'insert_list': {
        const listName = /name: "([^"]+)"/.exec(query)?.[1] ?? '';
        this.lists.push({ id, name: listName });
        return { id, errors: null };
      }
      default:
        return { id, error: null, errors: null };
    }
  }
}

function sync(
  fake: FakeHardcover,
  store: MemoryStore,
  options: Partial<SyncOptions> = {},
  lines: string[] = [],
  steps: [number, number, string][] = [],
) {
  return new HardcoverSync(
    fake as unknown as HardcoverApi,
    store,
    ACCOUNT,
    { ...DEFAULT_SYNC_OPTIONS, ...options },
    { line: (text) => lines.push(text), progress: (done, total, label) => steps.push([done, total, label]) },
    () => NOW,
  );
}

function fileIn(store: MemoryStore): SyncFile {
  return JSON.parse(store.files.get(syncFilePath(ACCOUNT.id))!) as SyncFile;
}

describe('Hardcover sync', () => {
  // region what a fic sends

  describe('a star rating from bookmark tags', () => {
    it('reads every accepted form', () => {
      expect(ratingFromTags(['4'])).toBe(4);
      expect(ratingFromTags(['4.5'])).toBe(4.5);
      expect(ratingFromTags(['4 star'])).toBe(4);
      expect(ratingFromTags(['3.5 stars'])).toBe(3.5);
      expect(ratingFromTags(['⭐️⭐️⭐️⭐️'])).toBe(4);
      expect(ratingFromTags(['★★'])).toBe(2);
    });

    it('takes no rating from other tags, or outside 0.5 to 5 in halves', () => {
      expect(ratingFromTags(['Fluff', 'reread'])).toBeNull();
      expect(ratingFromTags(['0'])).toBeNull();
      expect(ratingFromTags(['6 stars'])).toBeNull();
      expect(ratingFromTags(['4.3'])).toBeNull();
    });

    it('gives no rating, and says so, when the tags disagree', () => {
      expect(ratingFromTags(['4', '5 stars'])).toBe('conflict');
      expect(ratingFromTags(['4', '4 stars'])).toBe(4);
    });
  });

  it("describes a created fic page by its summary, a blank line, then its fandoms' fanfiction", () => {
    expect(descriptionFor(work('1', { fandoms: ['Heated Rivalry', 'Hockey RPF'] }))).toBe(
      'A summary.\n\n(Heated Rivalry, Hockey RPF fanfiction)',
    );
    expect(descriptionFor(work('2', { fandoms: [], summary: '' }))).toBe('(Fanfiction)');
  });

  it('writes the comment as the journal entry - never the summary - tagged with the fandoms and rec', () => {
    const payload = payloadFor(
      work('1', { bookmark_rec: true, bookmark_notes: '<p>Loved it &amp; more</p>', bookmark_tags: ['4 stars', 'comfort'] }),
      { ...DEFAULT_SYNC_OPTIONS, bookmarkTags: true },
    );
    expect(payload.entry).toBe('Loved it & more');
    expect(payload.rating).toBe(4);
    expect(payload.tags).toEqual(['Heated Rivalry', 'rec', 'comfort']);
    expect(payload.lists).toEqual(['Fanfiction', 'Fanfiction recs']);
  });

  it('gives each fandom a list of its own when asked, but never a fandom left out, whatever its case', () => {
    const fic = work('1', { fandoms: ['Heated Rivalry', 'Hockey RPF'] });
    expect(payloadFor(fic, { ...DEFAULT_SYNC_OPTIONS, fandomLists: true }).lists).toEqual(['Fanfiction', 'Heated Rivalry', 'Hockey RPF']);
    expect(payloadFor(fic, { ...DEFAULT_SYNC_OPTIONS, fandomLists: true, skipFandoms: ['hockey  rpf'] }).lists).toEqual([
      'Fanfiction',
      'Heated Rivalry',
    ]);
    // a fandom left out is still a tag on the journal entry - only its list is left out
    expect(payloadFor(fic, { ...DEFAULT_SYNC_OPTIONS, fandomLists: true, skipFandoms: ['Hockey RPF'] }).tags).toContain('Hockey RPF');
    expect(payloadFor(fic, DEFAULT_SYNC_OPTIONS).lists).toEqual(['Fanfiction']);
  });

  it('never writes the comment into the private notes, journal entry or not', () => {
    const loved = work('1', { bookmark_notes: 'Loved it' });
    expect(payloadFor(loved, { ...DEFAULT_SYNC_OPTIONS, journal: false }).entry).toBeNull();
    expect(payloadFor(loved, DEFAULT_SYNC_OPTIONS).entry).toBe('Loved it');
    expect('notes' in payloadFor(loved, DEFAULT_SYNC_OPTIONS)).toBe(false);
  });

  it('makes a journal entry only for a fic with something chosen to put in it', () => {
    const options = { ...DEFAULT_SYNC_OPTIONS, bookmarkTags: true };
    // fandoms, rec and a rating never make an entry on their own
    const bare = work('1', { bookmark_rec: true, bookmark_tags: ['4 stars', 'rec'] });
    expect(payloadFor(bare, options).entry).toBeNull();
    expect(payloadFor(work('1', { bookmark_notes: 'yes' }), options).entry).toBe('yes');
    expect(payloadFor(work('1', { bookmark_tags: ['comfort'] }), options).entry).toBe('');
    // tags not being copied count for nothing
    expect(payloadFor(work('1', { bookmark_tags: ['comfort'] }), DEFAULT_SYNC_OPTIONS).entry).toBeNull();
    // nor does a comment not being written into it
    expect(payloadFor(work('1', { bookmark_notes: 'yes' }), { ...options, journalComment: false }).entry).toBeNull();
    // the fic's own AO3 tags, when chosen, make one
    expect(payloadFor(bare, { ...options, journalRelationships: true, journalCharacters: true, journalAdditional: true }).entry).toBe('');
    // and so do custom tags, on every fic
    expect(payloadFor(bare, { ...options, useEntryTag: true, entryTag: 'fanfic' }).entry).toBe('');
    expect(payloadFor(bare, { ...options, useEntryTag: true, entryTag: ' , ' }).entry).toBeNull();
    // and none at all when no journal entries are asked for
    expect(payloadFor(work('1', { bookmark_notes: 'yes' }), { ...options, journal: false, useEntryTag: true, entryTag: 'x' }).entry).toBeNull();
  });

  it("puts the reader's custom tags, typed comma separated, on every journal entry only when asked", () => {
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, entryTag: 'fic' }).tags).not.toContain('fic');
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, useEntryTag: true, entryTag: 'fic' }).tags).toEqual(['fic', 'Heated Rivalry']);
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, useEntryTag: true, entryTag: ' from FicFairy , ao3,,AO3 ' }).tags).toEqual([
      'from FicFairy',
      'ao3',
      'Heated Rivalry',
    ]);
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, useEntryTag: true, entryTag: ' ' }).tags).toEqual(['Heated Rivalry']);
  });

  it('tags a recommended bookmark rec on its journal entry unless unticked, and on its book only when asked', () => {
    const rec = work('1', { bookmark_rec: true });
    expect(payloadFor(rec, DEFAULT_SYNC_OPTIONS).tags).toContain('rec');
    expect(payloadFor(rec, { ...DEFAULT_SYNC_OPTIONS, journalRecTag: false }).tags).not.toContain('rec');
    expect(payloadFor(rec, { ...DEFAULT_SYNC_OPTIONS, bookWarnings: false }).bookTags).toBeNull();
    expect(payloadFor(rec, { ...DEFAULT_SYNC_OPTIONS, bookRecTag: true }).bookTags).toEqual(['rec']);
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, bookRecTag: true }).bookTags).toEqual([]);
    expect(payloadFor(rec, { ...DEFAULT_SYNC_OPTIONS, bookAo3Tags: true, bookFandoms: true, bookRelationships: true, bookCharacters: true, bookAdditional: true, bookRecTag: true }).bookTags).toContain('rec');
    // the tag is the reader's to name, on each
    expect(payloadFor(rec, { ...DEFAULT_SYNC_OPTIONS, journalRecName: ' recommended ' }).tags).toContain('recommended');
    expect(payloadFor(rec, { ...DEFAULT_SYNC_OPTIONS, journalRecName: 'recommended' }).tags).not.toContain('rec');
    expect(payloadFor(rec, { ...DEFAULT_SYNC_OPTIONS, bookRecTag: true, bookRecName: 'must read' }).bookTags).toEqual(['must read']);
  });

  it('takes each kind of AO3 tag only when it is ticked, in AO3\'s order', () => {
    const none = { fandoms: false, relationships: false, characters: false, additional: false, rating: false };
    const fic = work('1');
    expect(ficTagsOf(fic, none)).toEqual([]);
    expect(ficTagsOf(fic, { ...none, fandoms: true })).toEqual(['Heated Rivalry']);
    expect(ficTagsOf(fic, { ...none, relationships: true })).toEqual(['A/B']);
    expect(ficTagsOf(fic, { ...none, characters: true })).toEqual(['A', 'B']);
    expect(ficTagsOf(fic, { ...none, additional: true })).toEqual(['Fluff']);
    expect(ficTagsOf(fic, { ...none, rating: true })).toEqual(['Explicit', 'M/M']);
    expect(ficTagsOf(fic, EVERY_FIC_TAG)).toEqual(['Explicit', 'M/M', 'Heated Rivalry', 'A/B', 'A', 'B', 'Fluff']);
    // no rating or category on the work: nothing for them
    expect(ficTagsOf(work('1', { tags: { rating: '', categories: [], relationships: [], characters: [], additional: [] } }), EVERY_FIC_TAG)).toEqual([
      'Heated Rivalry',
    ]);
  });

  it('puts the fandoms on a journal entry only while ticked - on to begin with - and never makes an entry for them alone', () => {
    expect(payloadFor(work('1', { bookmark_notes: 'yes' }), DEFAULT_SYNC_OPTIONS).tags).toEqual(['Heated Rivalry']);
    expect(payloadFor(work('1', { bookmark_notes: 'yes' }), { ...DEFAULT_SYNC_OPTIONS, journalFandoms: false }).tags).toEqual([]);
    expect(payloadFor(work('1'), DEFAULT_SYNC_OPTIONS).entry).toBeNull();
    // any other kind makes one
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, journalRating: true }).entry).toBe('');
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, journalRating: true }).tags).toEqual(['Heated Rivalry', 'Explicit', 'M/M']);
  });

  it("gives the book the kinds of AO3 tag only under its own box", () => {
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, bookCharacters: true, bookWarnings: false }).bookTags).toBeNull();
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, journalAo3Tags: false }).tags).toEqual([]);
  });

  it('sends only the freeform tags when "Add any additional freeform tags" is the only kind ticked - no fandom, relationship, character, rating, category or warning', async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    const fic = work('1', {
      fandoms: ['Heated Rivalry'],
      warnings: ['Major Character Death'],
      tags: { rating: 'Explicit', categories: ['M/M'], relationships: ['A/B'], characters: ['A', 'B'], additional: ['Fluff', 'Slow Burn'] },
    });
    const only = {
      bookAo3Tags: true,
      bookAdditional: true,
      bookWarnings: false,
      journalAo3Tags: true,
      journalFandoms: false,
      journalAdditional: true,
    };
    const payload = payloadFor(fic, { ...DEFAULT_SYNC_OPTIONS, ...only });
    expect(payload.bookTags).toEqual(['Fluff', 'Slow Burn']);
    expect(payload.tags).toEqual(['Fluff', 'Slow Burn']);
    await sync(fake, new MemoryStore(), only).run([fic]);
    const sent = fake.mutations.flatMap((q) => q.split(/m\d+: /));
    for (const q of [sent.find((q) => q.includes('upsert_tags(id: 1,'))!, sent.find((q) => q.includes('insert_reading_journal'))!]) {
      expect([...q.matchAll(/tag: "([^"]+)"/g)].map((m) => m[1])).toEqual(['Fluff', 'Slow Burn']);
      for (const other of ['Heated Rivalry', 'A/B', '"A"', '"B"', 'Explicit', 'M/M', 'Major Character Death']) expect(q).not.toContain(other);
    }
  });

  it('gives the book only the kinds of AO3 tag ticked on the Library entries page', () => {
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, bookWarnings: false }).bookTags).toBeNull();
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, bookAo3Tags: true, bookCharacters: true }).bookTags).toEqual(['A', 'B']);
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, bookAo3Tags: true, bookRating: true, bookAdditional: true }).bookTags).toEqual(['Explicit', 'M/M', 'Fluff']);
    // the journal's boxes say nothing about the book, and the book's nothing about the journal
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, journalCharacters: true, bookWarnings: false }).bookTags).toBeNull();
    expect(payloadFor(work('1', { bookmark_notes: 'x' }), { ...DEFAULT_SYNC_OPTIONS, bookAo3Tags: true, bookCharacters: true }).tags).toEqual(['Heated Rivalry']);
  });

  it('sends the kinds ticked to Hardcover: the book its tags, the journal entry its own', async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    await sync(fake, new MemoryStore(), { bookAo3Tags: true, bookRating: true, bookRelationships: true, journalFandoms: false, journalCharacters: true }).run([work('1')]);
    const sent = fake.mutations.flatMap((q) => q.split(/m\d+: /));
    const upsert = sent.find((q) => q.includes('upsert_tags(id: 1,'))!;
    for (const tag of ['Explicit', 'M/M', 'A/B']) expect(upsert).toContain(`tag: "${tag}"`);
    for (const tag of ['Heated Rivalry', 'Fluff', '"A"']) expect(upsert).not.toContain(tag);
    const note = sent.find((q) => q.includes('insert_reading_journal'))!;
    expect(note).toContain('tag: "A"');
    expect(note).toContain('tag: "B"');
    expect(note).not.toContain('Heated Rivalry');
    expect(note).not.toContain('Explicit');
  });

  it("marks the reader's bookmark tags as spoilers and every other tag never, on the journal entry and the book", async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    // 'Fluff' is a bookmark tag and the fic's own AO3 tag too: the AO3 tag wins, so not a spoiler
    const fic = work('1', { bookmark_tags: ['dies at the end', 'fluff', '4 stars'] });
    const options = { bookmarkTags: true, bookBookmarkTags: true, bookAo3Tags: true, bookAdditional: true, journalAdditional: true, useEntryTag: true, entryTag: 'fic' };
    await sync(fake, new MemoryStore(), options).run([fic]);
    const sent = fake.mutations.flatMap((q) => q.split(/m\d+: /));
    for (const q of [sent.find((q) => q.includes('insert_reading_journal'))!, sent.find((q) => q.includes('upsert_tags(id: 1,'))!]) {
      expect(q).toContain('tag: "dies at the end", category: "Tag", spoiler: true');
      expect(q).toContain('tag: "Fluff", category: "Tag", spoiler: false');
      expect(q).not.toMatch(/tag: "fluff"/);
    }
    expect(sent.find((q) => q.includes('insert_reading_journal'))).toContain('tag: "fic", category: "Tag", spoiler: false');
    expect(sent.find((q) => q.includes('insert_reading_journal'))).toContain('tag: "Heated Rivalry", category: "Tag", spoiler: false');
  });

  it('marks a bookmark tag already on the book a spoiler, and only that, when the sync tags the book again', async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    fake.taggings = [
      { taggable_id: 1, spoiler: false, tag: { tag: 'dies at the end', tag_category: { category: 'Tag' } } },
      { taggable_id: 1, spoiler: true, tag: { tag: 'my own', tag_category: { category: 'Tag' } } },
    ];
    await sync(fake, new MemoryStore(), { bookBookmarkTags: true }).run([work('1', { bookmark_tags: ['dies at the end'] })]);
    const upsert = fake.mutations.flatMap((q) => q.split(/m\d+: /)).find((q) => q.includes('upsert_tags'))!;
    expect(upsert).toContain('tag: "dies at the end", category: "Tag", spoiler: true');
    // a tag of the reader's own, not ours, keeps its mark
    expect(upsert).toContain('tag: "my own", category: "Tag", spoiler: true');
  });

  it("puts the fic's archive warnings under Content Warnings, in Hardcover's own name for it, unless unticked", async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    fake.taggings = [{ taggable_id: 1, spoiler: false, tag: { tag: 'Major Character Death', tag_category: { category: 'Content Warnings' } } }];
    fake.books.push({ id: 2, slug: 'fic-2', title: 'Fic 2', authors: ['author2'] });
    fake.tagCategories = [
      { category: 'Genre', slug: 'genre' },
      { category: 'Content Warnings', slug: 'content-warning' },
    ];
    const warnings = ['Graphic Depictions Of Violence', 'Major Character Death'];
    const fic = work('1', { warnings });
    await sync(fake, new MemoryStore(), { bookWarnings: true }).run([fic, work('2', { warnings })]);
    const upsert = fake.mutations.flatMap((q) => q.split(/m\d+: /)).find((q) => q.includes('upsert_tags(id: 1,'))!;
    expect(upsert).toContain('tag: "Graphic Depictions Of Violence", category: "Content Warnings", spoiler: false');
    // one already there is kept as it is, not sent twice
    expect(upsert.match(/Major Character Death/g)).toHaveLength(1);
    // the category is read once a sync, however many books
    expect(fake.requests.filter((r) => r.query.includes('tag_categories'))).toHaveLength(1);
    // and with no list to read, the name the page shows
    const other = new FakeHardcover();
    other.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    await sync(other, new MemoryStore(), { bookWarnings: true }).run([fic]);
    expect(other.mutations.join('\n')).toContain('category: "Content Warning", spoiler: false');
    expect(payloadFor(work('1', { warnings: ['No Archive Warnings Apply'], tags: { ...work('1').tags!, rating: 'Mature' } }), { ...DEFAULT_SYNC_OPTIONS, bookWarnings: true }).bookWarnings).toEqual([]);
    expect(payloadFor(fic, { ...DEFAULT_SYNC_OPTIONS, bookWarnings: false }).bookWarnings).toEqual([]);
    // on to begin with - with an Explicit rating as a warning too
    expect(payloadFor(fic, DEFAULT_SYNC_OPTIONS).bookWarnings).toEqual(['Explicit', ...warnings]);
  });

  it("puts every request Hardcover refused into the sync's log", () => {
    const fake = new FakeHardcover();
    const lines: string[] = [];
    sync(fake, new MemoryStore(), {}, lines);
    fake.onFailure!('Hardcover request failed (insert_book): HTTP 400 - {"error":"Malformed request body"}');
    expect(lines).toEqual(['Hardcover request failed (insert_book): HTTP 400 - {"error":"Malformed request body"}']);
  });

  it('works out which tags are spoilers: the bookmark tags that are nothing else', () => {
    const fic = work('1', { bookmark_tags: ['dies at the end', 'fluff', 'fic', '4 stars', 'rec'] });
    expect(payloadFor(fic, { ...DEFAULT_SYNC_OPTIONS, useEntryTag: true, entryTag: 'fic' }).spoilers).toEqual(['dies at the end']);
    expect(isSpoiler(payloadFor(fic, DEFAULT_SYNC_OPTIONS), 'Dies At The End')).toBe(true);
    expect(isSpoiler(payloadFor(fic, DEFAULT_SYNC_OPTIONS), 'Heated Rivalry')).toBe(false);
  });

  it("puts the fic's own AO3 tags on its journal entry only when asked", () => {
    expect(payloadFor(work('1'), DEFAULT_SYNC_OPTIONS).tags).toEqual(['Heated Rivalry']);
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, journalRelationships: true, journalCharacters: true, journalAdditional: true }).tags).toEqual(['Heated Rivalry', 'A/B', 'A', 'B', 'Fluff']);
  });

  it('leaves the bookmark tags out unless asked, and each fandom gets a list when asked', () => {
    const payload = payloadFor(work('1', { bookmark_tags: ['comfort'] }), { ...DEFAULT_SYNC_OPTIONS, fandomLists: true });
    expect(payload.tags).toEqual(['Heated Rivalry']);
    expect(payload.lists).toEqual(['Fanfiction', 'Heated Rivalry']);
  });

  it('matches a fic by its title and an author in common', () => {
    expect(sameBook('Fic 1', ['author1'], work('1'))).toBe(true);
    expect(sameBook('fic  1', ['AUTHOR1'], work('1'))).toBe(true);
    expect(sameBook('Fic 1', ['someone else'], work('1'))).toBe(false);
    expect(sameBook('Another', ['author1'], work('1'))).toBe(false);
  });

  it('writes a value into a query with bare keys and escaped strings', () => {
    expect(gql({ name: 'A "quoted" list', ids: [1, 2], skip: undefined })).toBe('{name: "A \\"quoted\\" list", ids: [1, 2]}');
  });

  // endregion

  // region which fics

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
  });

  it('gives a book already on Hardcover with no description the fic\'s, once, without counting it toward the 50 a day', async () => {
    const fake = new FakeHardcover();
    fake.books = [
      { id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'], description: '' },
      { id: 2, slug: 'fic-2', title: 'Fic 2', authors: ['author2'], description: 'Written by a librarian.' },
    ];
    fake.madeToday = 50; // the daily allowance spent: filling a description needs none of it
    const store = new MemoryStore();
    const first = await sync(fake, store).run([work('1'), work('2')]);
    const filled = fake.mutations.filter((q) => q.includes('update_book('));
    expect(filled).toHaveLength(1);
    expect(filled[0]).toContain('update_book(id: 1,');
    expect(filled[0]).toContain('A summary.');
    expect(filled[0]).not.toContain('book_category_id');
    expect(first.describedIds).toEqual(['1']);
    expect(first.booksMade).toBe(0);
    const file = fileIn(store);
    expect(file.works['1'].described).toBe(true);
    expect(file.works['2'].described).toBe(true);

    // syncing again asks nothing about either
    const asked = fake.requests.length;
    await sync(fake, store).run([work('1'), work('2')]);
    expect(fake.requests.slice(asked).some((r) => r.query.includes('description'))).toBe(false);
    expect(fake.mutations.filter((q) => q.includes('update_book('))).toHaveLength(1);
  });

  it('files a book already on Hardcover by the fic\'s author as Fan Fiction, and leaves one by someone else alone', async () => {
    const fake = new FakeHardcover();
    fake.books = [
      { id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'], description: '', category: 1 },
      { id: 2, slug: 'fic-2', title: 'Fic 2', authors: ['author2'], description: '', category: 1 },
    ];
    const store = new MemoryStore();
    const lines: string[] = [];
    // work 2's book is known from an earlier sync - but its author is not the fic's
    store.files.set(syncFilePath(ACCOUNT.id), JSON.stringify({ version: 1, account: ACCOUNT, lists: {}, authors: {}, works: { '2': { book_id: 2 } } }));
    fake.books[1].authors = ['Someone Else'];
    const result = await sync(fake, store, {}, lines).run([work('1'), work('2')]);
    const edits = fake.mutations.flatMap((q) => q.split(/m\d+: /)).filter((q) => q.startsWith('update_book('));
    expect(edits).toHaveLength(1);
    expect(edits[0]).toContain('update_book(id: 1,');
    expect(edits[0]).toContain('book_category_id: 5');
    expect(edits[0]).toContain('A summary.');
    expect(result.filedIds).toEqual(['1']);
    expect(result.describedIds).toEqual(['1']);
    expect(lines.some((l) => l.includes('work 2: its book on Hardcover is not by author2'))).toBe(true);
    expect(fileIn(store).works['2'].described).toBe(true);
  });

  it('adds the fic\'s series to a book of the same author already on Hardcover with none, and checks it again when the fic changes', async () => {
    const fake = new FakeHardcover();
    fake.books = [
      { id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] },
      { id: 2, slug: 'fic-2', title: 'Fic 2', authors: ['author2'], inSeries: true },
    ];
    const store = new MemoryStore();
    const inSeries = (id: string, extra: Partial<Bookmark> = {}) => work(id, { series: [{ id: '55', title: 'The Saga', part: Number(id) }], ...extra });
    await sync(fake, store, { bookWarnings: false }).run([inSeries('1'), inSeries('2')]);
    const edits = () => fake.mutations.flatMap((q) => q.split(/m\d+: /)).filter((q) => q.includes('update_book('));
    expect(edits()).toHaveLength(1);
    expect(edits()[0]).toContain('update_book(id: 1,');
    expect(edits()[0]).toContain(`series: [{series_id: ${fake.series[0].id}, position: 1}]`);
    expect(fake.inserted('insert_author')).toBe(0); // the book's own author made the series

    // unchanged: not looked at again; changed: looked at again
    const before = fake.requests.length;
    await sync(fake, store, { bookWarnings: false }).run([inSeries('1'), inSeries('2')]);
    expect(fake.requests.slice(before).some((r) => r.query.includes('book_series'))).toBe(false);
    await sync(fake, store, { bookWarnings: false }).run([inSeries('1', { bookmark_notes: 'Changed my mind.' }), inSeries('2')]);
    expect(fake.requests.slice(before).some((r) => r.query.includes('book_series'))).toBe(true);
  });

  it('moves the bar for every fic and names every step, and says when Hardcover asks it to wait', async () => {
    const fake = new FakeHardcover();
    fake.books = [1, 2, 3].map((n) => ({ id: n, slug: `fic-${n}`, title: `Fic ${n}`, authors: [`author${n}`] }));
    const lines: string[] = [];
    const steps: [number, number, string][] = [];
    const sync1 = sync(fake, new MemoryStore(), {}, lines, steps);
    await sync1.run([work('1'), work('2'), work('3')]);
    const profile = steps.filter(([, , label]) => label === 'Syncing profile entries').map(([done]) => done);
    expect(profile).toEqual([1, 2, 3]);
    expect(steps.some(([, total, label]) => total === 0 && label === 'Reading what was synced before')).toBe(true);
    expect(steps.some(([, , label]) => label.startsWith('Syncing profile entries - reading'))).toBe(true);
    fake.onWaiting!(12);
    expect(lines.at(-1)).toBe('Hardcover asked FicFairy to slow down - waiting 12 seconds before carrying on.');
    expect(steps.at(-1)).toEqual([0, 0, 'Waiting 12 seconds - Hardcover asked FicFairy to slow down']);
  });

  it('makes a finished fic\'s book released on its last AO3 update, and an unfinished one with no date', async () => {
    const fake = new FakeHardcover();
    const store = new MemoryStore();
    await sync(fake, store).run([work('1', { date_updated: '14 Dec 2024' }), work('2', { chapters_published: 1, chapters_total: null })]);
    const made = fake.mutations.filter((q) => q.includes('insert_book('));
    expect(made.find((q) => q.includes('"Fic 1"'))).toContain('release_date: "2024-12-14"');
    expect(made.find((q) => q.includes('"Fic 2"'))).not.toContain('release_date');
  });

  it('puts a made book into its AO3 series on Hardcover - one the sync made before, else a new one', async () => {
    const fake = new FakeHardcover();
    const store = new MemoryStore();
    const inSeries = (id: string, part: number) => work(id, { series: [{ id: '55', title: 'The Saga', part }] });
    await sync(fake, store).run([inSeries('1', 1), inSeries('2', 2)]);
    expect(fake.inserted('insert_serie')).toBe(1);
    const seriesId = fake.series[0].id;
    const updates = fake.mutations.flatMap((q) => q.split(/m\d+: /))
      .filter((q) => q.includes('update_book('));
    expect(updates.some((q) => q.includes(`series: [{series_id: ${seriesId}, position: 1}]`))).toBe(true);
    expect(updates.some((q) => q.includes(`series: [{series_id: ${seriesId}, position: 2}]`))).toBe(true);
    expect(fileIn(store).series).toEqual({ '55': seriesId });
  });

  it('sends an Explicit rating as a content warning too', () => {
    const payload = payloadFor(work('1', { warnings: ['Graphic Depictions Of Violence'] }), { ...DEFAULT_SYNC_OPTIONS });
    expect(payload.bookWarnings).toEqual(['Explicit', 'Graphic Depictions Of Violence']);
    const mature = payloadFor(work('2', { tags: { ...work('2').tags!, rating: 'Mature' } }), { ...DEFAULT_SYNC_OPTIONS });
    expect(mature.bookWarnings).toEqual([]);
  });

  it('never sends a work without an index entry to Hardcover - not in a whole sync, and not when ticked', async () => {
    const index = [work('1'), work('4', { unindexed: true }), work('5', { placeholder: true })];
    for (const options of [{}, { workIds: ['1', '4', '5'] }, { workIds: ['4', '5'] }]) {
      const fake = new FakeHardcover();
      fake.books = [
        { id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] },
        { id: 4, slug: 'fic-4', title: 'Fic 4', authors: ['author4'] },
        { id: 5, slug: 'fic-5', title: 'Fic 5', authors: ['author5'] },
      ];
      const store = new MemoryStore();
      const result = await sync(fake, store, options).run(index);
      const asked = fake.requests.map((r) => r.query + JSON.stringify(r.variables)).join('\n');
      expect(asked).not.toMatch(/Fic 4|Fic 5|author4|author5/);
      expect(result.considered).toBe('workIds' in options && !(options.workIds as string[]).includes('1') ? 0 : 1);
      const file = store.files.get(syncFilePath(ACCOUNT.id));
      if (file) expect(Object.keys((JSON.parse(file) as SyncFile).works)).not.toContain('4');
    }
  });

  it('makes fic pages for recs first, then rated fics, then the newest bookmarks', () => {
    const works = [
      work('1', { date_bookmarked: '2026-01-01' }),
      work('2', { date_bookmarked: '2026-03-01' }),
      work('3', { bookmark_tags: ['4'], date_bookmarked: '2026-01-02' }),
      work('4', { bookmark_rec: true, date_bookmarked: '2025-01-01' }),
    ];
    expect(creationOrder(works, DEFAULT_SYNC_OPTIONS).map((w) => w.id)).toEqual(['4', '3', '2', '1']);
    expect(creationOrder(works, { ...DEFAULT_SYNC_OPTIONS, createOrder: 'oldest' }).map((w) => w.id)).toEqual(['4', '1', '3', '2']);
  });

  // endregion

  // region filed as fan fiction

  it("files new fic pages the way Hardcover's own fan fiction is filed", () => {
    expect(
      filingFrom([
        { literary_type_id: 1, editions: [{ reading_format_id: 4, edition_format: 'Web' }] },
        { literary_type_id: 1, editions: [{ reading_format_id: 4, edition_format: 'Web' }, { reading_format_id: 1, edition_format: null }] },
        { literary_type_id: null, editions: [] },
      ]),
    ).toEqual({ literary_type_id: 1, reading_format_id: 4, edition_format: 'Web' });
    expect(filingFrom([])).toEqual(DEFAULT_FILING);
  });

  it("saves a new book's page address in the same sync, though creating it gave none", async () => {
    for (const late of ['update', 'later'] as const) {
      const fake = new FakeHardcover();
      fake.slugLate = late;
      const store = new MemoryStore();
      await sync(fake, store).run([work('1')]);
      const path = [...store.files.keys()].find((key) => key.startsWith('hardcover/'))!;
      const saved = JSON.parse(store.files.get(path)!).works['1'];
      expect(saved.slug).toBe(`fic-${saved.book_id}`);
      // asked for by id only when the details' answer still had none
      expect(fake.requests.some((r) => r.query.includes('books(where: {id'))).toBe(late === 'later');
    }
  });

  it('makes a fic page by its title, sets it as Fan Fiction with its description, and says so if it did not take', async () => {
    const fake = new FakeHardcover();
    const store = new MemoryStore();
    const made = await sync(fake, store).run([work('1')]);
    const insert = fake.mutations.find((q) => q.includes('insert_book('))!;
    expect(insert).toContain('title: "Fic 1"');
    expect(insert).toContain('reading_format_id: 4');
    expect(insert).toContain('edition_format: "Web"');
    expect(insert).not.toContain('isbn');
    const update = fake.mutations.find((q) => q.includes('update_book('))!;
    expect(update).toContain(`book_category_id: ${FAN_FICTION}`);
    expect(update).toContain('description: "A summary.\\n\\n(Heated Rivalry fanfiction)"');
    expect(made.notFiled).toEqual([]);

    fake.categoryAfterUpdate = 1;
    const again = await sync(fake, new MemoryStore()).run([work('2')]);
    expect(again.notFiled?.map((p) => p.id)).toEqual(['2']);
  });

  // endregion

  // region never the 51st new book

  it('never asks for more new books than are left of the 50 a day, and carries on with the rest', async () => {
    const fake = new FakeHardcover();
    fake.madeToday = 48;
    fake.books = [{ id: 1, slug: 'on-hardcover', title: 'Fic 9', authors: ['author9'] }];
    const store = new MemoryStore();
    const works = ['1', '2', '3', '4', '9'].map((id) => work(id));
    const result = await sync(fake, store).run(works);
    expect(fake.inserted('insert_book')).toBe(2);
    expect(result.booksMade).toBe(2);
    expect(result.limitReached).toBe(true);
    expect(result.waiting).toHaveLength(2);
    // the fic already on Hardcover was still synced
    expect(fileIn(store).works['9'].book_id).toBe(1);
    expect(fileIn(store).works['9'].syncs?.length).toBe(1);
  });

  it('counts the fic pages this library made in the last day too, and takes the larger count', async () => {
    const fake = new FakeHardcover();
    fake.madeToday = 0;
    const store = new MemoryStore();
    const recent = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [String(100 + i), { book_id: i + 1, created_at: new Date(NOW - 60_000).toISOString() }]),
    );
    await store.write(syncFilePath(ACCOUNT.id), new Response(JSON.stringify({ account: ACCOUNT, works: recent, lists: {}, authors: {} })));
    const result = await sync(fake, store).run([work('1')]);
    expect(fake.inserted('insert_book')).toBe(0);
    expect(result.waiting.map((w) => w.id)).toEqual(['1']);
  });

  it('stops making fic pages at once when Hardcover says throttled, and never asks again', async () => {
    const fake = new FakeHardcover();
    fake.throttleAfter = 1;
    const result = await sync(fake, new MemoryStore()).run(['1', '2', '3', '4'].map((id) => work(id)));
    expect(fake.inserted('insert_book')).toBe(2);
    expect(result.booksMade).toBe(1);
    expect(result.limitReached).toBe(true);
    expect(result.waiting).toHaveLength(3);
  });

  it('makes no fic pages when not asked to, and lists the fics not on Hardcover', async () => {
    const fake = new FakeHardcover();
    const result = await sync(fake, new MemoryStore(), { create: false }).run([work('1')]);
    expect(fake.inserted('insert_book')).toBe(0);
    expect(result.waiting.map((w) => w.error)).toEqual(['not on Hardcover']);
  });

  // endregion

  // region the profile entry, and syncing again

  it('marks a new entry Read as an import, at the privacy asked for, with its note and lists', async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    const store = new MemoryStore();
    const result = await sync(fake, store, { entryPrivacy: 2 }).run([work('1', { bookmark_tags: ['5'], bookmark_notes: 'yes' })]);
    const all = fake.mutations.join('\n');
    expect(all).toContain('insert_user_book(object: {book_id: 1, status_id: 3, rating: 5, privacy_setting_id: 2, imported: true})');
    expect(all).toContain('insert_reading_journal(');
    expect(all).toContain('entry: "yes"');
    expect(all).toContain('privacy_setting_id: 3');
    expect(all).toContain('{tag: "Heated Rivalry", category: "Tag", spoiler: false}');
    expect(all).not.toContain('{tag: "fic"');
    expect(fake.inserted('insert_list_book')).toBe(1);
    expect(result.made).toBe(1);
    const file = fileIn(store);
    expect(isSyncFile(file)).toBe(true);
    expect(file.works['1'].syncs?.[0].did).toBe('made');
    expect(file.lists['Fanfiction']).toBeTruthy();
  });

  it('passes over a fic whose data has not changed, without asking Hardcover about it', async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    const store = new MemoryStore();
    await sync(fake, store).run([work('1')]);
    fake.requests = [];
    const result = await sync(fake, store).run([work('1')]);
    expect(result.unchanged).toBe(1);
    expect(fake.requests).toHaveLength(0);
  });

  it("adds the fic's own tags to its book only when asked, keeping the tags the account gave it, and once", async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    fake.taggings = [
      { taggable_id: 1, spoiler: false, tag: { tag: 'Romance', tag_category: { category: 'Genre' } } },
      { taggable_id: 1, spoiler: false, tag: { tag: 'fluff', tag_category: { category: 'Tag' } } },
    ];
    const store = new MemoryStore();
    await sync(fake, store, { bookWarnings: false }).run([work('1')]);
    expect(fake.inserted('upsert_tags')).toBe(0);
    expect(fake.requests.some((r) => r.query.includes('taggings('))).toBe(false);

    fake.requests = [];
    const lines: string[] = [];
    await sync(fake, store, { bookAo3Tags: true, bookFandoms: true, bookRelationships: true, bookCharacters: true, bookAdditional: true, bookWarnings: false }, lines).run([work('1')]);
    const upsert = fake.mutations.find((q) => q.includes('upsert_tags('))!;
    expect(upsert).toContain('upsert_tags(id: 1, type: "Book"');
    for (const tag of ['Romance', 'Heated Rivalry', 'A/B', 'A', 'B']) expect(upsert).toContain(`tag: "${tag}"`);
    // the account's own Fluff is kept as it was, not sent twice
    expect(upsert.match(/luff/g)).toHaveLength(1);
    // the rating, warnings and categories are not tags
    expect(upsert).not.toContain('Explicit');
    expect(upsert).not.toContain('M/M');
    expect(lines.find((l) => l.startsWith('work 1:'))).toContain('tags');

    fake.requests = [];
    expect((await sync(fake, store, { bookAo3Tags: true, bookFandoms: true, bookRelationships: true, bookCharacters: true, bookAdditional: true, bookWarnings: false }).run([work('1')])).unchanged).toBe(1);
    expect(fake.requests).toHaveLength(0);
  });

  it('sets every fic to the status chosen, once - and Read, the default, changes no fingerprint', async () => {
    const fake = new FakeHardcover();
    fake.books = [
      { id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] },
      { id: 2, slug: 'fic-2', title: 'Fic 2', authors: ['author2'] },
    ];
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 3, rating: null, privacy_setting_id: 3 }];
    const store = new MemoryStore();
    await sync(fake, store, { status: 4 }).run([work('1'), work('2')]);
    expect(fake.mutations.find((q) => q.includes('insert_user_book('))).toContain('status_id: 4');
    expect(fake.mutations.find((q) => q.includes('update_user_book('))).toContain('update_user_book(id: 50, object: {status_id: 4}');
    // moved back by hand on Hardcover: a sync with nothing new to say leaves it
    fake.userBooks[0].status_id = 3;
    fake.requests = [];
    const lines: string[] = [];
    await sync(fake, store, { status: 4, rate: false }, lines).run([work('1')]);
    expect(fake.inserted('update_user_book')).toBe(0);

    // Read adds nothing to what was sent, so a library synced before the choice is not sent again
    const read = new MemoryStore();
    await sync(fake, read).run([work('1')]);
    fake.requests = [];
    expect((await sync(fake, read, { status: 3 }).run([work('1')])).unchanged).toBe(1);
  });

  it("lists a fic's own tags in AO3's order, each once", () => {
    expect(ficTagsOf(work('1', { fandoms: ['Heated Rivalry', 'heated rivalry'] }))).toEqual(['Heated Rivalry', 'A/B', 'A', 'B', 'Fluff']);
    expect(payloadFor(work('1'), { ...DEFAULT_SYNC_OPTIONS, bookWarnings: false }).bookTags).toBeNull();
  });

  it("gives the book the fic's own tags, the bookmark tags and custom tags, each as chosen - never a rating or rec, each once", () => {
    const fic = work('1', { bookmark_rec: true, bookmark_tags: ['comfort', '4 stars', 'rec', 'fluff'] });
    expect(payloadFor(fic, { ...DEFAULT_SYNC_OPTIONS, bookAo3Tags: true, bookFandoms: true, bookRelationships: true, bookCharacters: true, bookAdditional: true, bookmarkTags: true }).bookTags).toEqual(['Heated Rivalry', 'A/B', 'A', 'B', 'Fluff']);
    expect(payloadFor(fic, { ...DEFAULT_SYNC_OPTIONS, bookAo3Tags: true, bookFandoms: true, bookRelationships: true, bookCharacters: true, bookAdditional: true, bookBookmarkTags: true }).bookTags).toEqual([
      'Heated Rivalry',
      'A/B',
      'A',
      'B',
      'Fluff',
      'comfort',
    ]);
    expect(payloadFor(fic, { ...DEFAULT_SYNC_OPTIONS, bookBookmarkTags: true }).bookTags).toEqual(['comfort', 'fluff']);
    expect(payloadFor(fic, { ...DEFAULT_SYNC_OPTIONS, useBookTags: true, bookCustomTags: 'fanfic, comfort' }).bookTags).toEqual(['fanfic', 'comfort']);
    // the journal's bookmark tags box says nothing about the book
    expect(payloadFor(fic, { ...DEFAULT_SYNC_OPTIONS, bookmarkTags: true, bookWarnings: false }).bookTags).toBeNull();
  });

  it("fetches a synced fic's book page address when it was saved without one - and asks nothing once known", async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: '', title: 'Fic 1', authors: ['author1'] }];
    const store = new MemoryStore();
    await sync(fake, store).run([work('1')]);
    const path = [...store.files.keys()].find((key) => key.startsWith('hardcover/'))!;
    expect(JSON.parse(store.files.get(path)!).works['1'].slug).toBeFalsy();

    fake.books[0].slug = 'fic-1';
    fake.requests = [];
    await sync(fake, store).run([work('1')]);
    expect(JSON.parse(store.files.get(path)!).works['1'].slug).toBe('fic-1');
    expect(fake.requests).toHaveLength(1);

    fake.requests = [];
    await sync(fake, store).run([work('1')]);
    expect(fake.requests).toHaveLength(0);
  });

  it('only adds fics not yet on the profile when asked, skipping any with a status or a journal entry', async () => {
    const fake = new FakeHardcover();
    fake.books = [1, 2, 3, 4].map((n) => ({ id: n, slug: `fic-${n}`, title: `Fic ${n}`, authors: [`author${n}`] }));
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 1, rating: null, privacy_setting_id: 3 }];
    fake.journaled = [2];
    const store = new MemoryStore();
    const lines: string[] = [];
    const result = await sync(fake, store, { onlyNew: true }, lines).run([work('1'), work('2'), work('3'), work('4')]);
    expect(result.skipped).toBe(2);
    expect(result.skippedIds).toEqual(['1', '2']);
    expect(result.made).toBe(2);
    expect(lines).toContain('2 skipped (already in your Hardcover).');
    const all = fake.mutations.join('\n');
    expect(all).not.toContain('book_id: 1,');
    expect(all).not.toContain('book_id: 2,');
    expect(fake.inserted('insert_user_book')).toBe(2);
    // and the books were looked for once, not again for the fics left
    expect(fake.requests.filter((r) => r.query.includes('books(where: {title')).length).toBe(1);
  });

  it('leaves the tags of a fic already on the profile as they were when asked, and still tags a new one', async () => {
    const fake = new FakeHardcover();
    fake.books = [1, 2, 3].map((n) => ({ id: n, slug: `fic-${n}`, title: `Fic ${n}`, authors: [`author${n}`] }));
    // 1 is in the library, 2 has only a journal entry of the reader's, 3 is new to the profile
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 3, rating: null, privacy_setting_id: 3 }];
    fake.journaled = [2];
    const fic = (id: string) => work(id, { bookmark_notes: 'yes', bookmark_tags: ['comfort'] });
    await sync(fake, new MemoryStore(), { keepBookTags: true, keepJournalTags: true, bookAo3Tags: true, bookFandoms: true, bookRelationships: true, bookCharacters: true, bookAdditional: true, bookBookmarkTags: true, bookmarkTags: true }).run([fic('1'), fic('2'), fic('3')]);
    const notes = fake.mutations.flatMap((q) => q.split(/m\d+: /)).filter((q) => q.includes('insert_reading_journal'));
    expect(notes).toHaveLength(3);
    expect(notes.find((q) => q.includes('book_id: 1,'))).toContain('tags: []');
    expect(notes.find((q) => q.includes('book_id: 2,'))).toContain('tags: []');
    expect(notes.find((q) => q.includes('book_id: 3,'))).toContain('tag: "comfort"');
    const upserts = fake.mutations.flatMap((q) => q.split(/m\d+: /)).filter((q) => q.includes('upsert_tags'));
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toContain('upsert_tags(id: 3,');
  });

  it("keeps only the tags asked to be kept: a fic already there can keep its journal entry's tags and still get book tags", async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 3, rating: null, privacy_setting_id: 3 }];
    await sync(fake, new MemoryStore(), { keepJournalTags: true, bookAo3Tags: true, bookFandoms: true, bookRelationships: true, bookCharacters: true, bookAdditional: true, bookmarkTags: true }).run([
      work('1', { bookmark_notes: 'yes', bookmark_tags: ['comfort'] }),
    ]);
    const sent = fake.mutations.flatMap((q) => q.split(/m\d+: /));
    expect(sent.find((q) => q.includes('insert_reading_journal'))).toContain('tags: []');
    expect(sent.filter((q) => q.includes('upsert_tags(id: 1,'))).toHaveLength(1);
  });

  it("keeps a book's tags and still tags the journal entry when only the book's are to be kept", async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 3, rating: null, privacy_setting_id: 3 }];
    await sync(fake, new MemoryStore(), { keepBookTags: true, bookAo3Tags: true, bookFandoms: true, bookRelationships: true, bookCharacters: true, bookAdditional: true, bookmarkTags: true }).run([
      work('1', { bookmark_notes: 'yes', bookmark_tags: ['comfort'] }),
    ]);
    const sent = fake.mutations.flatMap((q) => q.split(/m\d+: /));
    expect(sent.find((q) => q.includes('insert_reading_journal'))).toContain('tag: "comfort"');
    expect(sent.filter((q) => q.includes('upsert_tags'))).toEqual([]);
  });

  it('adds the tags it held back once new tags may be added again, and leaves alone what it already tagged', async () => {
    const fake = new FakeHardcover();
    fake.books = [1, 2].map((n) => ({ id: n, slug: `fic-${n}`, title: `Fic ${n}`, authors: [`author${n}`] }));
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 3, rating: null, privacy_setting_id: 3 }];
    fake.taggings = [{ taggable_id: 1, spoiler: false, tag: { tag: 'Heated Rivalry', tag_category: { category: 'Tag' } } }];
    const store = new MemoryStore();
    const fic = (id: string) => work(id, { bookmark_notes: 'yes', bookmark_tags: ['comfort'] });
    const options = { bookAo3Tags: true, bookFandoms: true, bookRelationships: true, bookCharacters: true, bookAdditional: true, bookBookmarkTags: true, bookmarkTags: true };
    await sync(fake, store, { ...options, keepBookTags: true, keepJournalTags: true }).run([fic('1'), fic('2')]);
    // held again: nothing to send while the setting stays
    fake.userBooks.push({ id: 51, book_id: 2, status_id: 3, rating: null, privacy_setting_id: 3 });
    fake.requests = [];
    const again = await sync(fake, store, { ...options, keepBookTags: true, keepJournalTags: true }).run([fic('1'), fic('2')]);
    expect(again.unchanged).toBe(2);
    expect(fake.mutations).toEqual([]);
    // allowed again: fic 1 gets the tags held back - only those not on Hardcover already - and fic 2 nothing new
    fake.requests = [];
    await sync(fake, store, options).run([fic('1'), fic('2')]);
    const sent = fake.mutations.flatMap((q) => q.split(/m\d+: /));
    const note = sent.find((q) => q.includes('update_reading_journal('))!;
    expect(note).toContain('tag: "comfort"');
    expect(sent.filter((q) => q.includes('update_reading_journal('))).toHaveLength(1);
    const upsert = sent.filter((q) => q.includes('upsert_tags'));
    expect(upsert).toHaveLength(1);
    expect(upsert[0]).toContain('upsert_tags(id: 1,');
    expect(upsert[0]).toContain('tag: "Heated Rivalry"');
    expect(upsert[0]).toContain('tag: "Fluff"');
    expect(upsert[0]).toContain('tag: "comfort"');
    expect(upsert[0].match(/Heated Rivalry/g)).toHaveLength(1);
  });

  it("updates the sync's own note on a fic already there without touching its tags, when asked", async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    const store = new MemoryStore();
    await sync(fake, store).run([work('1', { bookmark_notes: 'first' })]);
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 3, rating: null, privacy_setting_id: 3 }];
    fake.requests = [];
    await sync(fake, store, { keepJournalTags: true }).run([work('1', { bookmark_notes: 'second' })]);
    const update = fake.mutations.find((q) => q.includes('update_reading_journal('))!;
    expect(update).toContain('entry: "second"');
    expect(update).not.toContain('tags');
  });

  it('updates fics already on the profile by default', async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 1, rating: null, privacy_setting_id: 3 }];
    fake.journaled = [1];
    const result = await sync(fake, new MemoryStore()).run([work('1')]);
    expect(result.skipped).toBe(0);
    expect(result.updated).toBe(1);
    expect(fake.requests.some((r) => r.query.includes('distinct_on'))).toBe(false);
  });

  it("updates the star rating on Hardcover when the bookmark's rating tag changes, and leaves a hand-set one while it does not", async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    const store = new MemoryStore();
    await sync(fake, store, { journal: false }).run([work('1', { bookmark_tags: ['4 stars'] })]);
    expect(fake.mutations.join('\n')).toContain('rating: 4');
    // rated 3 by hand on Hardcover: kept while the tag still says 4
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 3, rating: 3, privacy_setting_id: 3 }];
    fake.requests = [];
    expect((await sync(fake, store, { journal: false }).run([work('1', { bookmark_tags: ['4 stars'] })])).unchanged).toBe(1);
    expect(fake.mutations).toEqual([]);
    // the tag changed to 5: the rating follows
    const result = await sync(fake, store, { journal: false }).run([work('1', { bookmark_tags: ['⭐️⭐️⭐️⭐️⭐️'] })]);
    expect(fake.mutations.find((q) => q.includes('update_user_book'))).toContain('update_user_book(id: 50, object: {rating: 5}');
    expect(result.updated).toBe(1);
    // and from 5 to 4.5
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 3, rating: 5, privacy_setting_id: 3 }];
    fake.requests = [];
    await sync(fake, store, { journal: false }).run([work('1', { bookmark_tags: ['4.5'] })]);
    expect(fake.mutations.find((q) => q.includes('update_user_book'))).toContain('rating: 4.5');
  });

  it('updates only what changed, and never sets Read again on an entry already read', async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    const store = new MemoryStore();
    await sync(fake, store, { journal: false }).run([work('1')]);
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 3, rating: null, privacy_setting_id: 3 }];
    fake.requests = [];
    const result = await sync(fake, store, { journal: false }).run([work('1', { bookmark_tags: ['4 stars'] })]);
    const update = fake.mutations.find((q) => q.includes('update_user_book'))!;
    expect(update).toContain('rating: 4');
    expect(update).not.toContain('status_id');
    expect(update).not.toContain('private_notes');
    expect(fake.inserted('insert_user_book')).toBe(0);
    expect(result.updated).toBe(1);
    expect(fileIn(store).works['1'].syncs?.map((s) => s.did)).toEqual(['made', 'updated']);
  });

  it('updates the journal entry in place when the comment changes, leaving the private notes alone', async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    const store = new MemoryStore();
    await sync(fake, store).run([work('1', { bookmark_notes: 'first' })]);
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 3, rating: null, privacy_setting_id: 3 }];
    fake.requests = [];
    await sync(fake, store).run([work('1', { bookmark_notes: 'second' })]);
    const all = fake.mutations.join('\n');
    expect(all).toContain('update_reading_journal(');
    expect(all).toContain('entry: "second"');
    expect(all).not.toContain('private_notes');
    expect(fake.inserted('insert_reading_journal')).toBe(0);
  });

  it('writes the journal entry at the privacy asked for, and updates it when that changes', async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    const store = new MemoryStore();
    await sync(fake, store).run([work('1', { bookmark_notes: 'yes' })]);
    expect(fake.mutations.find((q) => q.includes('insert_reading_journal'))).toContain('privacy_setting_id: 3');
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 3, rating: null, privacy_setting_id: 3 }];
    fake.requests = [];
    await sync(fake, store, { journalPrivacy: 1 }).run([work('1', { bookmark_notes: 'yes' })]);
    const update = fake.mutations.find((q) => q.includes('update_reading_journal'))!;
    expect(update).toContain('privacy_setting_id: 1');
    expect(fake.mutations.join('\n')).not.toContain('update_user_book');
  });

  it('writes no journal entry when none is asked for', async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    await sync(fake, new MemoryStore(), { journal: false }).run([work('1', { bookmark_notes: 'yes' })]);
    const all = fake.mutations.join('\n');
    expect(all).not.toContain('reading_journal');
    expect(all).not.toContain('private_notes');
  });

  it('takes a fic off the rec list it put it on once it is no longer a rec, and off no other list', async () => {
    const fake = new FakeHardcover();
    fake.books = [{ id: 1, slug: 'fic-1', title: 'Fic 1', authors: ['author1'] }];
    const store = new MemoryStore();
    await sync(fake, store).run([work('1', { bookmark_rec: true })]);
    fake.userBooks = [{ id: 50, book_id: 1, status_id: 3, rating: null, privacy_setting_id: 3 }];
    const listed = fileIn(store).works['1'].list_books!;
    fake.listBooks = Object.entries(listed).map(([list, id]) => ({ id, list_id: Number(list), book_id: 1 }));
    fake.requests = [];
    await sync(fake, store).run([work('1', { bookmark_rec: false })]);
    const deletes = fake.mutations.join('\n').match(/delete_list_book\(id: (\d+)\)/g) ?? [];
    const recListId = fileIn(store).lists['Fanfiction recs'];
    expect(deletes).toEqual([`delete_list_book(id: ${listed[String(recListId)]})`]);
  });

  it('keeps every request within Hardcover\u2019s burst', async () => {
    const fake = new FakeHardcover();
    fake.books = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, slug: `f${i}`, title: `Fic ${i + 1}`, authors: [`author${i + 1}`] }));
    await sync(fake, new MemoryStore()).run(fake.books.map((b) => work(String(b.id))));
    for (const request of fake.requests) {
      const fields = request.query.startsWith('mutation') ? (request.query.match(/m\d+: /g)?.length ?? 1) : 1;
      expect(fields).toBeLessThanOrEqual(10);
      expect(request.cost).toBe(fields);
    }
  });

  // endregion
});
