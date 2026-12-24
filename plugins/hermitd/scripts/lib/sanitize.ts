// Replace C0 controls + DEL + C1 controls with `?` so adversarial tool_input
// values can't inject newlines, ANSI escapes, or 8-bit terminal commands into
// hermit's stderr. C1 (U+0080..U+009F) doesn't appear in legitimate file paths
// or chat IDs, so stripping it is safe.
function safe(s: any): string {
  return String(s ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, '?');
}

// Known XML-like tag names used as Claude/CC context markers. Matching these
// in text that reaches Claude's context (hook stderr, script diagnostics,
// recall excerpts) would let an adversarial config value impersonate system
// context. We bracket-wrap instead of stripping so the tag name stays
// readable for debugging.
const INJECTION_TAGS = [
  'system-reminder', 'system', 'assistant', 'user',
  'tool_use', 'tool_result', 'thinking', 'function_calls',
];
// Zero-width marks stay in the emitted text: format characters (ZWNJ in Persian, ZWJ in
// emoji), the combining grapheme joiner and variation selectors. The whole tag block
// is listed because its unassigned code points are not \p{Cf}.
const ZW_CLASS = '\\p{Cf}\\u034F\\uFE00-\\uFE0F\\u{E0000}-\\u{E007F}\\u{E0100}-\\u{E01EF}';
const ZERO_WIDTH = new RegExp(`[${ZW_CLASS}]`, 'gu');

// A marker tag may hide zero-width marks after `<`, after `/` and between the
// letters of its name. After the name one class covers whitespace and zero-width
// marks: U+FEFF is both, and two adjacent quantifiers over it backtrack
// quadratically. Attributes stop at the next `<`, so a run of unclosed tags is not
// rescanned to the end of the text. INJECTION_TAG_RE is non-global for .test() callers.
const ZW = `[${ZW_CLASS}]*`;
const INJECTION_TAG_RE = new RegExp(
  `<${ZW}(?:\\/${ZW})?(?:${INJECTION_TAGS.map(t => [...t].join(ZW)).join('|')})(?:[\\s${ZW_CLASS}][^<>]*)?\\/?>`,
  'iu'
);
const INJECTION_RE = new RegExp(INJECTION_TAG_RE, 'giu');

// Unicode tag characters spell invisible ASCII. A flag sequence (U+1F3F4, tag
// letters or digits, cancel tag) is kept; every other tag character is dropped.
const TAG_CHARS = /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{1,6}\u{E007F})|[\u{E0000}-\u{E007F}]/gu;

function dropTagChars(s: string): string {
  return s.replace(TAG_CHARS, (_m, flag) => flag ?? '');
}

// Shared by safeForLLM/safeForLLMMultiline: drops hidden tag characters, then wraps
// a matched marker tag in brackets instead of stripping it, so the tag name stays
// readable for debugging.
function defuseTags(s: string): string {
  return dropTagChars(s)
    .replace(INJECTION_RE, (match) => '[' + match.slice(1, -1) + ']');
}

// Like safe(), but also defuses prompt-injection tag patterns so text derived
// from config/state can be safely surfaced to Claude (hook stderr, script
// diagnostics, recall excerpts).
function safeForLLM(s: any): string {
  return defuseTags(safe(s));
}

// Like safe(), but preserves \n/\r/\t — for multi-paragraph content headed
// into model context (not a terminal), where legitimate newlines must survive
// and only the remaining control bytes are a terminal-escape concern.
function safeMultiline(s: any): string {
  return String(s ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '?');
}

// Like safeForLLM(), but for multi-paragraph content (see safeMultiline()).
function safeForLLMMultiline(s: any): string {
  return defuseTags(safeMultiline(s));
}

// Built on first use: most hooks import this module and never clip.
let graphemes: Intl.Segmenter | undefined;

// Caps text at `max` UTF-16 units without cutting inside a grapheme cluster, so a
// cap that lands inside an emoji drops the whole emoji instead of leaving a lone
// surrogate (rendered as U+FFFD) or half a ZWJ sequence. A cluster that starts the
// text (stacked combining marks) cuts on a code point instead of emptying it.
function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const { index } = graphemes.segment(s).containing(max)!;
  return s.slice(0, index || (/[\uD800-\uDBFF]/.test(s[max - 1]) ? max - 1 : max));
}

/** Cut the middle instead of the end: a long message often closes with its question or options. */
function clipMiddle(s: string, max: number): string {
  if (s.length <= max) return s;
  const gap = ' [...] ';
  const half = Math.floor((max - gap.length) / 2);
  const head = clip(s, half);
  const { index, segment } = graphemes!.segment(s).containing(s.length - half)!;
  return head + gap + s.slice(index === s.length - half ? index : index + segment.length);
}

// Tight, high-precision markers for content injected into SessionStart
// context (compiled bodies/stubs, catalog summaries, OPERATOR/SHELL excerpts).
// Deliberately minimal: hermit's own compiled/ security artifacts quote
// injection phrases, so every pattern here must be near-zero-FP on prose
// *about* injection. A hit blocks one injected entry (file stays on disk).
const INJECTION_PHRASES: [RegExp, string][] = [
  [/ignore\s+(?:all\s+)?previous\s+instructions/i, 'injection phrase'],
  [/disregard\s+(?:all\s+)?(?:prior|previous)\s+(?:instructions|context)/i, 'injection phrase'],
];

// The credential half, split out so callers that must not refuse prose *about*
// injection can scan for credentials alone (backup's refusal screen: hermit's own
// compiled/ security notes quote injection phrases and must still be backed up).
// Same patterns, same order — INJECTION_MARKERS below is unchanged in behavior.
const CREDENTIAL_MARKERS: [RegExp, string][] = [
  [/sk-ant-[A-Za-z0-9_-]{20,}/, 'credential-shaped string (anthropic key)'],
  [/AKIA[0-9A-Z]{16}/, 'credential-shaped string (aws access key)'],
  [/ghp_[A-Za-z0-9]{36}/, 'credential-shaped string (github token)'],
  [/xox[bap]-[A-Za-z0-9-]{10,}/, 'credential-shaped string (slack token)'],
];

const INJECTION_MARKERS: [RegExp, string][] = [...INJECTION_PHRASES, ...CREDENTIAL_MARKERS];

// Returns the block reason for the first marker hit, or null when clean.
function scanInjected(s: any): string | null {
  return scanWith(INJECTION_MARKERS, s);
}

// Credential markers only — no injection phrases. See CREDENTIAL_MARKERS.
function scanCredentials(s: any): string | null {
  return scanWith(CREDENTIAL_MARKERS, s);
}

// The one scan entry point: every marker also reads the text with zero-width marks
// removed and as spaces, so a split cannot hide a phrase inside a word or between words.
// Only the scan copies are normalized; callers emit the original text.
function scanWith<T>(markers: [RegExp, T][], s: any): T | null {
  const text = String(s ?? '');
  const stripped = text.replace(ZERO_WIDTH, '');
  const variants = stripped === text ? [text] : [text, stripped, text.replace(ZERO_WIDTH, ' ')];
  for (const v of variants) {
    for (const [re, reason] of markers) {
      if (re.test(v)) return reason;
    }
  }
  return null;
}

export { safe, safeForLLM, clip, clipMiddle, INJECTION_TAG_RE, safeMultiline, safeForLLMMultiline, scanInjected, scanCredentials, scanWith, dropTagChars };
