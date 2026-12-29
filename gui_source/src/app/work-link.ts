/**
 * A link to a work on AO3 that opens your own downloaded copy first.
 *
 * Put `[appWorkLink]="id"` on any `<a>` that names a work by number - History's lists, the
 * run window's, a collection's unindexed works. A plain click opens the work's html from the
 * library in a new tab when the library holds one; otherwise the link goes to AO3 as before.
 * A click with a modifier (ctrl, cmd, shift, a middle click) is left to the browser, so the
 * AO3 page is still a click away. With `[toWorks]="true"` (History's lists) a plain click goes
 * to the Works tab instead, filtered to that work.
 */

import { Directive, computed, inject, input } from '@angular/core';
import { Library } from './library';
import { Jobs } from './jobs';

@Directive({
  selector: 'a[appWorkLink]',
  host: {
    '(click)': 'open($event)',
    '[class.local]': 'local()',
    '[attr.title]': "toWorks() ? 'Show this work on the Works tab' : local() ? 'Open your downloaded copy' : null",
  },
})
export class WorkLink {
  private readonly library = inject(Library);
  private readonly jobs = inject(Jobs);
  /** the work's AO3 number */
  readonly appWorkLink = input<string | null | undefined>(null);
  /**
   * A plain click shows the work on the Works tab, filtered to it, rather than opening a copy -
   * History's lists. A new tab opened for a copy came up blank on a phone.
   */
  readonly toWorks = input(false);
  protected readonly local = computed(() => {
    const id = this.appWorkLink();
    return !!id && this.library.htmlFiles().has(id);
  });

  protected open(event: MouseEvent): void {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const id = this.appWorkLink();
    if (this.toWorks() && id) {
      event.preventDefault();
      this.jobs.showWorksAsked.set([id]);
      return;
    }
    const link = (event.currentTarget as HTMLAnchorElement | null)?.href ?? null;
    if (this.library.openWorkCopy(this.appWorkLink(), link)) event.preventDefault();
  }
}
