import type { Messages } from './messages';

const AGE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86400], ['month', 30 * 86400], ['week', 7 * 86400], ['day', 86400],
  ['hour', 3600], ['minute', 60], ['second', 1],
];

// How long ago `start` was, as locale relative time ("3 hours ago").
export function relativeAge(start: number, m: Messages, now = Date.now()): string {
  const seconds = Math.max(0, (now - start) / 1000);
  const [unit, size] = AGE_UNITS.find(([, duration]) => seconds >= duration) ?? AGE_UNITS[AGE_UNITS.length - 1];
  return new Intl.RelativeTimeFormat(m.locale, { numeric: 'always' }).format(-Math.floor(seconds / size), unit);
}
