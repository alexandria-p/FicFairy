import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HardcoverAccount, HardcoverSession } from './hardcover';
import { HardcoverDialog } from './hardcover-dialog';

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
  return { fixture, el, box, radio };
}

describe('the Sync with Hardcover window', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('remembers the list ticks in this browser, and a list name through being unticked', async () => {
    let w = await open();
    const name = w.el.querySelector<HTMLInputElement>('input[name=mainList]')!;
    name.value = 'Fic shelf';
    name.dispatchEvent(new Event('change'));
    w.box('useMainList').click();
    w.box('useRecList').click();
    w.fixture.destroy();

    w = await open();
    expect(w.box('useMainList').checked).toBe(false);
    expect(w.box('useRecList').checked).toBe(false);
    w.box('useMainList').click();
    w.fixture.detectChanges();
    expect(w.el.querySelector<HTMLInputElement>('input[name=mainList]')!.value).toBe('Fic shelf');
  });

  it('reads a choice saved before the lists had ticks of their own', async () => {
    localStorage.setItem('ao3.hardcoverOptions', JSON.stringify({ mainList: '', recList: 'Recs' }));
    const w = await open();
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
    const how = w.el.querySelector<HTMLDetailsElement>('details.how-it-works')!;
    expect(how.open).toBe(false);
    expect(how.querySelector('summary')!.textContent).toContain('Advanced - tell me more about how this sync works');
    expect(how.textContent).toContain('oldest bookmarks first');
    expect(how.textContent).toContain('50 new books');
    expect(how.textContent).toContain('updated in place');
  });

  it('offers no Sync selected fics for the whole index', async () => {
    const w = await open();
    expect(w.radio('selected')).toBeNull();
    expect(w.radio('all')!.disabled).toBe(false);
  });
});
