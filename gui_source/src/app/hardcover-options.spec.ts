import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { HardcoverOptions } from './hardcover-options';
import { DEFAULT_SYNC_OPTIONS, SyncOptions } from './hardcover-sync';
import { Library } from './library';
import { Collection } from './collections';

describe('Import collections as lists', () => {
  it('adds a collection from the dropdown, its list named after it, and names or removes it', async () => {
    await TestBed.configureTestingModule({ imports: [HardcoverOptions] }).compileComponents();
    TestBed.inject(Library).collections.set([
      { name: 'spooky', title: 'Spooky Fics', work_ids: ['1', '2'] } as unknown as Collection,
      { name: 'custom-0123456789', title: 'Mine', work_ids: [] } as unknown as Collection,
    ]);
    const fixture = TestBed.createComponent(HardcoverOptions);
    let options: SyncOptions = { ...DEFAULT_SYNC_OPTIONS, collectionLists: true };
    fixture.componentRef.setInput('part', 'lists');
    fixture.componentRef.setInput('options', options);
    fixture.componentInstance.changed.subscribe((change) => {
      options = { ...options, ...change };
      fixture.componentRef.setInput('options', options);
    });
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;

    const select = element.querySelector<HTMLSelectElement>('select[name="collectionToAdd"]')!;
    expect(Array.from(select.options).map((o) => o.textContent!.trim())).toEqual(['Mine (0 works)', 'Spooky Fics (2 works)']);
    select.value = 'spooky';
    select.dispatchEvent(new Event('change'));
    element.querySelector<HTMLButtonElement>('.add-collection-list')!.click();
    fixture.detectChanges();
    expect(options.listCollections).toEqual([{ collection: 'spooky', list: 'Spooky Fics' }]);

    const name = element.querySelector<HTMLInputElement>('input[name="collectionList"]')!;
    name.value = 'Halloween';
    name.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(options.listCollections).toEqual([{ collection: 'spooky', list: 'Halloween' }]);

    element.querySelector<HTMLButtonElement>('.remove-collection')!.click();
    fixture.detectChanges();
    expect(options.listCollections).toEqual([]);
  });
});
