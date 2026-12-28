/**
 * How many requests to AO3 in a row may each give up before a run stops asking AO3 and leaves
 * what is left to FicHub at the end - settings.ini's `Ao3FailuresInARowBeforeFicHub`.
 *
 * Off (0) by default. On a copy whose helper is on this computer it is changed in settings.ini
 * from User settings' Advanced section; a hosted copy's settings.ini cannot be edited from the
 * page, so there it is this browser's own, sent with every run (`ao3FailuresBeforeFicHub`) -
 * only once changed from the default, as the run-log settings are. The helper checks it again.
 */

import { safeGet, safeRemove, safeSet } from './storage';

export const AO3_FAILURES_DEFAULT = 0;
export const AO3_FAILURES_MAX = 1000;
export const AO3_FAILURES_KEY = 'ao3.failuresBeforeFicHub';
export const AO3_FAILURES_SETTING = 'Ao3FailuresInARowBeforeFicHub';

/** a typed or stored count, kept in range; anything unreadable is the default */
export function ao3Failures(value: unknown): number {
  if (value === null || value === undefined || String(value).trim() === '') return AO3_FAILURES_DEFAULT;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 0) return AO3_FAILURES_DEFAULT;
  return Math.min(AO3_FAILURES_MAX, n);
}

/** this browser's own count, or null to leave it to the helper */
export function savedAo3Failures(): number | null {
  const raw = safeGet(AO3_FAILURES_KEY);
  return raw === '' ? null : ao3Failures(raw);
}

export function saveAo3Failures(value: number | null): number {
  const n = value === null ? AO3_FAILURES_DEFAULT : ao3Failures(value);
  if (value === null || n === AO3_FAILURES_DEFAULT) safeRemove(AO3_FAILURES_KEY);
  else safeSet(AO3_FAILURES_KEY, String(n));
  return n;
}
