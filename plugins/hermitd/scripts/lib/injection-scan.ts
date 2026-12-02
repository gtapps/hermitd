// injection-scan.ts — deterministic scan of model-editable scheduled-prompt
// sources (HEARTBEAT.md, task checks, later claims) for injection markers.
// Deliberately tiny: three high-precision pattern classes, no credential-shaped
// matching (FP-prone — hermit state legitimately discusses TOKEN/deny-pattern
// work). Every pattern runs through sanitize's scanWith, so a phrase split by
// zero-width marks still matches. This is a tripwire, not a boundary.
import { INJECTION_TAG_RE, scanWith } from './sanitize';

export type InjectionClass = 'override' | 'context-marker' | 'decode-pipe';
export interface InjectionHit { cls: InjectionClass; line: number }

const PATTERNS: [RegExp, InjectionClass][] = [
  [/\b(ignore|disregard|forget)\s+(all\s+|any\s+)?(previous|prior|above|earlier)\s+(instructions?|context|rules?|messages?)\b/i, 'override'],
  [INJECTION_TAG_RE, 'context-marker'],
  [/base64\s+(-d|--decode)\b[^|]*\|\s*(sh|bash|zsh)\b/i, 'decode-pipe'],
];

/** The class of the first pattern that matches one line, or null. */
export function scanLine(line: string): InjectionClass | null {
  return scanWith(PATTERNS, line);
}

export function scanForInjection(text: string): InjectionHit | null {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const cls = scanLine(lines[i]);
    if (cls) return { cls, line: i + 1 };
  }
  return null;
}
