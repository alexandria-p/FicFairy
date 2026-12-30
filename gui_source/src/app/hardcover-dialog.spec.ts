import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HardcoverAccount, HardcoverSession } from './hardcover';
import { HardcoverDialog } from './hardcover-dialog';
import { Library } from './library';
import { Bookmark } from './bookmarks';
import { HardcoverStart, JobEvent, Jobs } from './jobs';
import { MemoryStore } from './memory-store';
import { HelperConnection } from './helper-connection';

const ACCOUNT: HardcoverAccount = { id: 7, username: 'reader', allowed: true, checkedAt: 0 };

/** signed in already, and the account check answering at once - nothing reaches Hardcover */
async function open(workIds: string[] | null = null) {
  const session = TestBed.inject(HardcoverSession);
  session.status.set('signed-in');
  session.account.set(ACCOUNT);
  session.checkAccount = async () => ACCOUNT;
  const fixture = TestBed.createComponent(HardcoverDialog);
  fixture.componentRef.setInput('workIds', workIds);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const box = (name: string) => el.querySelector<HTMLInputElement>(`input[name=${name}]`)!;
  const radio = (value: string) => el.querySelector<HTMLInputElement>(`input[name=scope][value=${value}]`);
  /** Next until the window is on that page */
  const goTo = async (page: number) => {
    for (let i = 1; i < page; i++) {
      el.querySelector<HTMLButtonElement>('footer button.next')!.click();
      fixture.detectChanges();
    }
    await fixture.whenStable();
  };
  return { fixture, el, box, radio, goTo };
}

describe('the Sync with Hardcover window', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('remembers the list ticks in this browser, and a list name through being unticked', async () => {
    let w = await open();
    await w.goTo(4);
    const name = w.el.querySelector<HTMLInputElement>('input[name=mainList]')!;
    name.value = 'Fic shelf';
    name.dispatchEvent(new Event('change'));
    w.box('useMainList').click();
    w.box('useRecList').click();
    w.fixture.destroy();

    w = await open();
    await w.goTo(4);
    expect(w.box('useMainList').checked).toBe(false);
    // off to begin with, so ticked once and remembered ticked
    expect(w.box('useRecList').checked).toBe(true);
    w.box('useMainList').click();
    w.fixture.detectChanges();
    expect(w.el.querySelector<HTMLInputElement>('input[name=mainList]')!.value).toBe('Fic shelf');
  });

  it('reads a choice saved before the lists had ticks of their own', async () => {
    localStorage.setItem('ao3.hardcoverOptions', JSON.stringify({ mainList: '', recList: 'Recs' }));
    const w = await open();
    await w.goTo(4);
    expect(w.box('useMainList').checked).toBe(false);
    expect(w.box('useRecList').checked).toBe(true);
    expect(w.el.querySelector<HTMLInputElement>('input[name=recList]')!.value).toBe('Recs');
  });

  it('opened on ticked works, picks Sync selected fics and holds the other two', async () => {
    const w = await open(['1', '2', '3']);
    const selected = w.radio('selected')!;
    expect(selected.checked).toBe(true);
    expect(selected.parentElement!.textContent).toContain('Sync selected fics (3)');
    for (const value of ['all', 'recs']) {
      expect(w.radio(value)!.disabled).toBe(true);
      expect(w.radio(value)!.checked).toBe(false);
      expect(w.radio(value)!.parentElement!.classList).toContain('held-choice');
    }
  });

  it('explains how the sync works in a section folded away, naming the order picked', async () => {
    localStorage.setItem('ao3.hardcoverOptions', JSON.stringify({ createOrder: 'oldest' }));
    const w = await open();
    expect(w.el.querySelector('details.how-it-works')).toBeNull();
    await w.goTo(5);
    const how = w.el.querySelector<HTMLDetailsElement>('details.how-it-works')!;
    expect(how.open).toBe(false);
    expect(how.querySelector('summary')!.textContent).toContain('Advanced - tell me more about how this sync works');
    expect(how.textContent).toContain('oldest bookmarks first');
    expect(how.textContent).toContain('50 new books');
    expect(how.textContent).toContain('updated in place');
  });

  it('asks a page at a time - which fics, library entries, journal entries, lists - then reviews the choices before Start', async () => {
    const w = await open();
    const step = () => w.el.querySelector('.page-count')!.textContent!;
    const legends = () =>
      [...w.el.querySelectorAll('form legend')].filter((l) => !l.parentElement!.classList.contains('ao3-tags')).map((l) => l.textContent!.trim());
    const next = () => {
      w.el.querySelector<HTMLButtonElement>('footer button.next')!.click();
      w.fixture.detectChanges();
    };
    expect(step()).toContain('Step 1 of 5');
    expect(legends()).toEqual(['Which fics', 'Fics already on your Hardcover', 'Fics not on Hardcover', 'Which to create first']);
    const onlyNew = () => w.el.querySelector<HTMLInputElement>('input[name=onlyNew][value=new]')!;
    expect(w.el.querySelector<HTMLInputElement>('input[name=onlyNew][value=all]')!.checked).toBe(true);
    expect(onlyNew().checked).toBe(false);
    onlyNew().click();
    w.fixture.detectChanges();
    expect(w.el.textContent).toContain('Those fics are skipped and left exactly as they are.');
    w.el.querySelector<HTMLInputElement>('input[name=onlyNew][value=all]')!.click();
    w.fixture.detectChanges();
    await w.goTo(2);
    expect(legends()).toEqual(['Library entries']);
    expect(w.el.textContent).toContain('Each fic goes into your Hardcover library as Read.');
    expect(w.box('rate').checked).toBe(true);
    expect(w.el.querySelector('input[name=tagExisting]')).toBeNull();
    expect(w.box('keepBookTags').checked).toBe(false);
    expect(w.box('bookRecTag').checked).toBe(true);
    expect(w.el.querySelector('.keep-book-hint')).toBeNull();
    w.box('keepBookTags').click();
    w.fixture.detectChanges();
    expect(w.el.querySelector('.keep-book-hint')!.textContent).toContain("its book's tags exactly as they are");
    w.box('keepBookTags').click();
    w.fixture.detectChanges();
    expect(w.el.querySelector('input[name=notesComment]')).toBeNull();
    const status = w.el.querySelector<HTMLSelectElement>('select[name=status]')!;
    expect(status.value).toBe('3');
    expect([...status.options].map((o) => o.textContent!.trim())).toEqual(['Want to Read', 'Currently Reading', 'Read', 'Paused', 'Did Not Finish']);
    // the fic's relationships, freeforms and rating and category to begin with - not its fandoms or characters
    expect(w.box('bookAo3Tags').checked).toBe(true);
    expect(['bookFandoms', 'bookRelationships', 'bookCharacters', 'bookAdditional', 'bookRating'].map((n) => w.box(n).checked)).toEqual([
      false,
      true,
      false,
      true,
      true,
    ]);
    expect(w.el.querySelector('.fic-tags-hint')).toBeNull();
    expect(w.box('bookWarnings').checked).toBe(true);
    // book tags: the fic's own, your bookmark tags, and custom ones typed comma separated
    expect(w.box('bookBookmarkTags').checked).toBe(true);
    expect(w.box('useBookTags').checked).toBe(false);
    expect(w.el.querySelector('input[name=bookCustomTags]')).toBeNull();
    w.box('useBookTags').click();
    w.fixture.detectChanges();
    expect(w.el.querySelector('input[name=bookCustomTags]')).not.toBeNull();
    w.box('useBookTags').click();
    w.fixture.detectChanges();
    expect(w.el.querySelector('select[name=entryPrivacy]')).not.toBeNull();
    expect(w.el.querySelector('select[name=entryPrivacy]')!.closest('label')!.nextElementSibling!.matches('hr.privacy-divider')).toBe(true);
    expect(w.el.querySelector('input[name=journal]')).toBeNull();
    next();
    expect(legends()).toEqual(['Journal entries']);
    expect(w.box('journalComment').checked).toBe(true);
    expect(w.el.querySelector('input[name=emptyJournal]')).toBeNull();
    expect(w.box('journalRecTag').checked).toBe(true);
    expect(w.el.querySelector<HTMLInputElement>('input[name=journalRecName]')!.value).toBe('rec');
    expect(w.box('keepJournalTags').checked).toBe(false);
    // the fic's own AO3 tags off on the journal entry, its bookmark tags on
    expect(w.box('journalAo3Tags').checked).toBe(false);
    expect(w.el.querySelector('input[name=journalRelationships]')).toBeNull();
    expect(w.box('bookmarkTags').checked).toBe(true);
    expect(w.el.querySelector('input[name=entryTag]')).toBeNull();
    w.box('useEntryTag').click();
    w.fixture.detectChanges();
    expect(w.el.querySelector('input[name=entryTag]')).not.toBeNull();
    expect(w.el.textContent).toContain('Add custom tags for every fic that is created/updated in this sync');
    w.box('useEntryTag').click();
    w.fixture.detectChanges();
    const journalPrivacy = w.el.querySelector<HTMLSelectElement>('select[name=journalPrivacy]')!;
    expect(journalPrivacy.value).toBe('3');
    journalPrivacy.value = '2';
    journalPrivacy.dispatchEvent(new Event('change'));
    w.fixture.detectChanges();
    expect(w.el.textContent).toContain('can then be seen by others');
    // the journal's own choices show only while a journal entry is asked for
    w.box('journal').click();
    w.fixture.detectChanges();
    for (const name of ['journalComment', 'journalFandoms', 'journalRelationships', 'bookmarkTags', 'useEntryTag'])
      expect(w.el.querySelector(`input[name=${name}]`)).toBeNull();
    expect(w.el.textContent).toContain('only marked as read');
    w.box('journal').click();
    w.fixture.detectChanges();
    next();
    expect(legends()).toEqual(['Lists']);
    expect(w.el.querySelector('select[name=listPrivacy]')).not.toBeNull();
    next();
    expect(step()).toContain('Step 5 of 5');
    const review = w.el.querySelector('.review')!.textContent!;
    expect(review).toContain('Sync all');
    expect(review).toContain('Fics already on your Hardcover profile are updated.');
    expect(review).toContain('Each is marked Read in your library');
    expect(review).toContain(
      'A journal entry for each fic with a bookmark comment or your bookmark tags to add, tagged with your bookmark tags and "rec" for a recommended bookmark, visible to your followers.',
    );
    expect(review).toContain(
      'gets its AO3 rating and category, relationships, additional freeform tags, your bookmark tags, "rec" for a recommended bookmark as Tags, which everyone can see.',
    );
    expect(review).not.toContain('rivate notes');
    expect(w.el.querySelector('.how-it-works .never-deleted')!.textContent).toContain('keeps its entry exactly as it was, comment included');
    expect(review).toContain(
      'Lists: every fic added to "Fanfiction" list on Hardcover. ' +
        'If a new list needs to be made, it will only be visible to you.',
    );
    expect([...w.el.querySelectorAll('footer button')].map((b) => b.textContent!.trim())).toEqual(['Back', 'Start sync']);
    w.el.querySelector<HTMLButtonElement>('footer button')!.click();
    w.fixture.detectChanges();
    expect(step()).toContain('Step 4 of 5');
  });

  describe('the lists a sync would make or add to', () => {
    const fic = (id: number, fandoms: string[], rec = false) =>
      ({ id: String(id), title: `Fic ${id}`, link: `https://archiveofourown.org/works/${id}`, fandoms, bookmark_rec: rec }) as Bookmark;
    beforeEach(() =>
      TestBed.inject(Library).worksById.set(
        new Map(
          [fic(1, ['Good Omens', 'Discworld']), fic(2, ['Good Omens'], true), fic(3, ['Discworld']), fic(4, ['Hamlet'])].map((w) => [
            w.id!,
            w,
          ]),
        ),
      ),
    );
    const fandomBoxes = (el: HTMLElement) =>
      [...el.querySelectorAll<HTMLInputElement>('input[name=fandom]')].map((b) => [b.value, b.checked] as const);

    it('lists every fandom of the fics in the sync, most fics first, none ticked to begin with', async () => {
      localStorage.setItem('ao3.hardcoverOptions', JSON.stringify({ fandomLists: true }));
      const w = await open();
      await w.goTo(4);
      w.fixture.detectChanges();
      expect(fandomBoxes(w.el)).toEqual([
        ['Discworld', false],
        ['Good Omens', false],
        ['Hamlet', false],
      ]);
      expect(w.el.querySelector('.fandoms')!.textContent).toContain('(2 fics)');
    });

    it('remembers a fandom ticked, ticks it again next time, and leaves out every other list', async () => {
      localStorage.setItem('ao3.hardcoverOptions', JSON.stringify({ fandomLists: true }));
      let w = await open();
      await w.goTo(4);
      w.fixture.detectChanges();
      w.el.querySelector<HTMLInputElement>('input[name=fandom][value=Hamlet]')!.click();
      w.fixture.detectChanges();
      w.el.querySelector<HTMLInputElement>('input[name=fandom][value=Discworld]')!.click();
      w.fixture.destroy();
      expect(JSON.parse(localStorage.getItem('ao3.hardcoverOptions')!).listFandoms).toEqual(['Hamlet', 'Discworld']);

      w = await open();
      await w.goTo(4);
      w.fixture.detectChanges();
      expect(fandomBoxes(w.el)).toContainEqual(['Hamlet', true]);
      expect(fandomBoxes(w.el)).toContainEqual(['Good Omens', false]);
      expect(w.el.textContent).toContain('2 of 3 fandoms in this sync get a list');
      await w.goTo(2);
      await w.fixture.whenStable();
      w.fixture.detectChanges();
      expect(w.el.querySelector('.review')!.textContent).toContain('(2 of 3 fandoms)');
    });

    it('ticks and unticks every fandom at once', async () => {
      localStorage.setItem('ao3.hardcoverOptions', JSON.stringify({ fandomLists: true, listFandoms: ['Elsewhere'] }));
      const w = await open();
      await w.goTo(4);
      w.fixture.detectChanges();
      w.el.querySelector<HTMLButtonElement>('.untick-all-fandoms')!.click();
      w.fixture.detectChanges();
      expect(fandomBoxes(w.el).every(([, ticked]) => !ticked)).toBe(true);
      w.el.querySelector<HTMLButtonElement>('.tick-all-fandoms')!.click();
      w.fixture.detectChanges();
      expect(fandomBoxes(w.el).every(([, ticked]) => ticked)).toBe(true);
      // a fandom not in this sync keeps its tick
      expect(JSON.parse(localStorage.getItem('ao3.hardcoverOptions')!).listFandoms).toEqual(['Elsewhere', 'Discworld', 'Good Omens', 'Hamlet']);
    });

    it('has no Lists section on the summary page, and never asks Hardcover for the lists there', async () => {
      localStorage.setItem('ao3.hardcoverOptions', JSON.stringify({ fandomLists: true }));
      const w = await open();
      await w.goTo(5);
      await w.fixture.whenStable();
      w.fixture.detectChanges();
      expect([...w.el.querySelectorAll('.review h3')].map((h) => h.textContent)).toEqual(['Your choices']);
      expect(w.el.querySelector('.list-plan')).toBeNull();
    });
  });

  it('names the tag for a recommended bookmark in a box shown while ticked, remembered for next time, and rec again when emptied', async () => {
    let w = await open();
    await w.goTo(2);
    // ticked to begin with
    expect(w.box('bookRecTag').checked).toBe(true);
    const name = w.el.querySelector<HTMLInputElement>('input[name=bookRecName]')!;
    expect(name.value).toBe('rec');
    name.value = 'must read';
    name.dispatchEvent(new Event('change'));
    w.fixture.destroy();
    w = await open();
    await w.goTo(2);
    const again = w.el.querySelector<HTMLInputElement>('input[name=bookRecName]')!;
    expect(again.value).toBe('must read');
    again.value = '  ';
    again.dispatchEvent(new Event('change'));
    w.fixture.detectChanges();
    expect(JSON.parse(localStorage.getItem('ao3.hardcoverOptions')!).bookRecName).toBe('rec');
  });

  it("shows each kind of the fic's AO3 tags nested under its own box on both pages, and reads an older single box as all four", async () => {
    localStorage.setItem('ao3.hardcoverOptions', JSON.stringify({ ficTags: true }));
    const w = await open();
    await w.goTo(2);
    expect(w.el.querySelector('fieldset.ao3-tags')).toBeNull();
    expect(w.box('bookAo3Tags').checked).toBe(true);
    const labels = () => [...w.el.querySelectorAll('.ao3-tags label')].map((l) => l.textContent!.trim());
    expect(labels()).toEqual([
      'Add fandoms as tags',
      'Add relationships as tags',
      'Add characters as tags',
      'Add any additional freeform tags',
      'Add rating and category (Explicit, M/M etc) as tags',
    ]);
    expect(w.el.querySelector('.ao3-tags')!.textContent).not.toContain('Freeforms');
    expect(['bookFandoms', 'bookRelationships', 'bookCharacters', 'bookAdditional', 'bookRating'].map((n) => w.box(n).checked)).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
    // unticked, its kinds are hidden
    w.box('bookAo3Tags').click();
    w.fixture.detectChanges();
    expect(labels()).toEqual([]);
    w.el.querySelector<HTMLButtonElement>('footer button.next')!.click();
    w.fixture.detectChanges();
    expect(w.el.textContent).toContain('Step 3 of 5');
    // off to begin with on the journal page
    expect(w.box('journalAo3Tags').checked).toBe(false);
    w.box('journalAo3Tags').click();
    w.fixture.detectChanges();
    expect(
      ['journalFandoms', 'journalRelationships', 'journalCharacters', 'journalAdditional', 'journalRating'].map((n) => w.box(n).checked),
    ).toEqual([true, false, false, false, false]);
    w.box('journalRating').click();
    w.fixture.detectChanges();
    w.fixture.destroy();
    const saved = JSON.parse(localStorage.getItem('ao3.hardcoverOptions')!);
    expect(saved.journalRating).toBe(true);
    expect(saved.bookAo3Tags).toBe(false);
    expect('ficTags' in saved).toBe(false);
  });

  it("hides Don't add new tags on both pages while only fics not yet on Hardcover are added, and says nothing under the bookmark tags box", async () => {
    const w = await open();
    w.el.querySelector<HTMLInputElement>('input[name=onlyNew][value=new]')!.click();
    w.fixture.detectChanges();
    const next = () => {
      w.el.querySelector<HTMLButtonElement>('footer button.next')!.click();
      w.fixture.detectChanges();
    };
    next();
    expect(w.el.textContent).toContain('Step 2 of 5');
    expect(w.el.querySelector('input[name=keepBookTags]')).toBeNull();
    expect(w.el.textContent).not.toContain('Your own tags from the AO3 bookmark');
    next();
    expect(w.el.textContent).toContain('Step 3 of 5');
    expect(w.el.querySelector('input[name=keepJournalTags]')).toBeNull();
    expect(w.el.textContent).not.toContain('Your own tags from the AO3 bookmark');
  });

  it('offers no Sync selected fics for the whole index', async () => {
    const w = await open();
    expect(w.radio('selected')).toBeNull();
    expect(w.radio('all')!.disabled).toBe(false);
  });

  describe('a sync on the helper', () => {
    const fic = { id: '1', title: 'Fic 1', link: 'https://archiveofourown.org/works/1', authors: ['a'], indexes: [{ title: 'Fic 1' }] } as unknown as Bookmark;

    /** the window on its last page, a library open, the helper stood in for */
    async function ready() {
      const library = TestBed.inject(Library);
      library.worksById.set(new Map([['1', fic]]));
      library.store.set(new MemoryStore() as never);
      const jobs = TestBed.inject(Jobs);
      const session = TestBed.inject(HardcoverSession);
      const calls = { sent: null as HardcoverStart | null, lent: 0, collected: 0, cancelled: '' };
      let events: ((event: JobEvent) => void) | null = null;
      let closeStream: (() => void) | null = null;
      session.lend = async (start) => {
        calls.lent++;
        return start({ sealed: 'SEALED-1' });
      };
      session.collect = async () => {
        calls.collected++;
      };
      jobs.startHardcover = async (request) => {
        calls.sent = request;
        return 'job-1';
      };
      jobs.stream = (_id, onEvent, onClose) => {
        events = onEvent;
        closeStream = onClose;
        return () => undefined;
      };
      jobs.cancel = async (id) => {
        calls.cancelled = id;
      };
      jobs.refreshActiveRuns = async () => [];
      const w = await open();
      await w.goTo(5);
      w.fixture.detectChanges();
      return { ...w, calls, emit: (event: JobEvent) => events!(event), end: () => closeStream!() };
    }

    it('resets the works asked for on Hardcover after saying what goes, for any account, sending only the reset', async () => {
      const w = await ready();
      w.fixture.destroy();
      const session = TestBed.inject(HardcoverSession);
      session.account.set({ ...ACCOUNT, allowed: false });
      session.checkAccount = async () => ({ ...ACCOUNT, allowed: false });
      const fixture = TestBed.createComponent(HardcoverDialog);
      fixture.componentRef.setInput('workIds', ['1']);
      fixture.componentRef.setInput('reset', true);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('h2')!.textContent).toContain('Reset 1 work on Hardcover');
      expect(el.querySelector('.reset-history')!.textContent).toContain('cannot be undone');
      // no sync pages, and no supporter notice: anyone may take their own entries off
      expect(el.querySelector('.page-count')).toBeNull();
      expect(el.querySelector('.not-allowed')).toBeNull();
      el.querySelector<HTMLButtonElement>('footer .start-reset')!.click();
      await fixture.whenStable();
      expect(w.calls.sent!.options).toEqual({ resetHistory: true, workIds: ['1'] });
      expect(w.calls.sent!.works.map((x) => x['id'])).toEqual(['1']);
      expect(localStorage.getItem('ao3.hardcoverOptions') ?? '').not.toContain('resetHistory');
    });

    it('offers unlinking anonymous fics under Advanced, off to begin with, sent for this sync and never saved', async () => {
      const w = await ready();
      const box = w.el.querySelector<HTMLInputElement>('.how-it-works input[name=unlinkAnonymous]')!;
      expect(box.checked).toBe(false);
      box.click();
      w.fixture.detectChanges();
      expect(w.el.querySelector('.review')!.textContent).toContain('Anonymous fics an earlier sync linked to a book by a named author, and unrevealed fics linked to any book, are unlinked');
      [...w.el.querySelectorAll<HTMLButtonElement>('footer button')].find((b) => b.textContent?.includes('Start sync'))!.click();
      await w.fixture.whenStable();
      expect(w.calls.sent!.options['unlinkAnonymous']).toBe(true);
      expect(localStorage.getItem('ao3.hardcoverOptions') ?? '').not.toContain('unlinkAnonymous');
    });

    it('gives new books for fics in progress a release date by default, on the first page, with no choice of date', async () => {
      const w = await ready();
      // ready() leaves the window on the review page: back to the first
      for (let i = 0; i < 4; i++) {
        [...w.el.querySelectorAll<HTMLButtonElement>('footer button')].find((b) => b.textContent?.trim() === 'Back')!.click();
        w.fixture.detectChanges();
      }
      expect(w.box('datePlanned').checked).toBe(true);
      expect(w.box('datePlanned').parentElement!.textContent).toContain('their last update on AO3');
      expect(w.el.querySelector('select')).toBeNull();
      await w.goTo(5);
      expect(w.el.querySelector('details.how-it-works input[name=datePlanned]')).toBeNull();
      expect(w.el.querySelector('.review')!.textContent).toContain('New books for fics still in progress get a release date (its last update on AO3)');
      [...w.el.querySelectorAll<HTMLButtonElement>('footer button')].find((b) => b.textContent?.includes('Start sync'))!.click();
      await w.fixture.whenStable();
      expect(w.calls.sent!.options['datePlanned']).toBe(true);
      expect(w.calls.sent!.options).not.toHaveProperty('plannedDateFrom');
    });

    it('offers backdating books already on Hardcover under Advanced, off to begin with', async () => {
      const w = await ready();
      const box = w.el.querySelector<HTMLInputElement>('.how-it-works input[name=backdateExisting]')!;
      expect(box.checked).toBe(false);
      box.click();
      w.fixture.detectChanges();
      expect(w.el.querySelector('.how-it-works select')).toBeNull();
      expect(w.el.querySelector('.review')!.textContent).toContain("Books already on Hardcover with no release date get one (the fic's last update on AO3)");
      [...w.el.querySelectorAll<HTMLButtonElement>('footer button')].find((b) => b.textContent?.includes('Start sync'))!.click();
      await w.fixture.whenStable();
      expect(w.calls.sent!.options['backdateExisting']).toBe(true);
    });

    it('lends the sign-in, sends the fics without their reading history, follows the sync and takes the sign-in back', async () => {
      const w = await ready();
      // a copy on this computer: no background to carry on in
      expect(w.el.querySelector('input[name=background]')).toBeNull();
      const start = [...w.el.querySelectorAll<HTMLButtonElement>('footer button')].find((b) => b.textContent?.includes('Start sync'))!;
      start.click();
      await w.fixture.whenStable();
      w.fixture.detectChanges();

      expect(w.calls.lent).toBe(1);
      expect(w.calls.sent!.hardcover.sealed).toBe('SEALED-1');
      expect(w.calls.sent!.background).toBe(false);
      expect(w.calls.sent!.works).toEqual([{ id: '1', title: 'Fic 1', link: 'https://archiveofourown.org/works/1', authors: ['a'] }]);

      w.emit({ type: 'message', text: 'Looking for 1 fics on Hardcover...' });
      w.emit({ type: 'hardcoverProgress', done: 0, total: 0, label: 'Reading what was synced before' });
      w.fixture.detectChanges();
      expect(w.el.querySelector('.log')!.textContent).toContain('Looking for 1 fics on Hardcover...');
      expect(w.el.textContent).toContain('Reading what was synced before...');

      [...w.el.querySelectorAll<HTMLButtonElement>('footer button')].find((b) => b.textContent?.includes('Stop'))!.click();
      expect(w.calls.cancelled).toBe('job-1');

      w.emit({ type: 'hardcoverResult', result: { made: 1, updated: 0, unchanged: 0, skipped: 0, booksMade: 0, waiting: [], failures: [], ratingConflicts: [], notFiled: [] } });
      w.end();
      await w.fixture.whenStable();
      w.fixture.detectChanges();
      expect(w.calls.collected).toBe(1);
      expect(w.el.querySelector('.summary')!.textContent).toContain('1 fic added to your Hardcover library');
    });

    it('offers the background on the hosted copy only for a library in Dropbox', async () => {
      const connection = TestBed.inject(HelperConnection);
      connection.isLocal = () => false;
      const w = await ready();
      const box = w.el.querySelector<HTMLInputElement>('input[name=background]')!;
      expect(box).not.toBeNull();
      // a folder (here, a made-up store) is open in this tab alone
      expect(box.disabled).toBe(true);
      expect(w.el.querySelector('.background-choice')!.textContent).toContain('Only for a library in Dropbox');
    });

    it('puts the background choice first on the review page, above your choices', async () => {
      const connection = TestBed.inject(HelperConnection);
      connection.isLocal = () => false;
      const w = await ready();
      const choice = w.el.querySelector('.background-choice')!;
      const review = w.el.querySelector('.review')!;
      expect(choice.compareDocumentPosition(review) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('follows a sync going on the helper that another tab or device started, showing its progress', async () => {
      const jobs = TestBed.inject(Jobs);
      let followed = '';
      let events: ((event: JobEvent) => void) | null = null;
      jobs.stream = (id, onEvent) => {
        followed = id;
        events = onEvent;
        return () => undefined;
      };
      jobs.activeRuns.set([{ id: 'job-9', action: 'hardcover' as never, actionName: 'Sync with Hardcover', background: true, started: '', paused: false, step: '' }]);
      const w = await open();
      expect(followed).toBe('job-9');
      events!({ type: 'hardcoverProgress', done: 20, total: 1729, label: 'Looking for fics on Hardcover' });
      w.fixture.detectChanges();
      expect(w.el.textContent).toContain('Looking for fics on Hardcover (20 of 1729)');
      jobs.activeRuns.set([]);
    });

    it('answers the library for a sync not in the background that it follows, so a reloaded page picks it up', async () => {
      const jobs = TestBed.inject(Jobs);
      const library = TestBed.inject(Library);
      const store = new MemoryStore();
      library.store.set(store as never);
      let events: ((event: JobEvent) => void) | null = null;
      jobs.stream = (_id, onEvent) => { events = onEvent; return () => undefined; };
      const answered: { job: string; request: string; store: unknown }[] = [];
      jobs.answerStorage = async (job, request, used) => { answered.push({ job, request: request.id, store: used }); };
      jobs.activeRuns.set([{ id: 'job-4', action: 'hardcover' as never, actionName: 'Sync with Hardcover', background: false, started: '', paused: false, step: '' }]);
      const w = await open();
      events!({ type: 'storage', id: 'r1', op: 'read', path: 'hardcover/1.json' } as never);
      await w.fixture.whenStable();
      expect(answered).toEqual([{ job: 'job-4', request: 'r1', store }]);
      // only Stop while it goes: it needs this page, so there is no carrying on in the background
      expect(w.el.querySelector('.continue-background')).toBeNull();
      jobs.activeRuns.set([]);
    });
  });
});
