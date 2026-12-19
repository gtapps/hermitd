import { BROWSER_FLAGS, type BrowserSetting } from './browser-pins';
import { flagEq, isHelp } from './cli';

const SETTING_BY_FLAG = new Map(BROWSER_FLAGS.settings.flatMap(setting => setting.flags.map(flag => [flag, setting] as const)));
const OPTIONAL_BOOL_FLAGS = new Set(BROWSER_FLAGS.settings.flatMap(setting => setting.value ? [] : setting.flags));
// Commands whose detection a gate depends on.
const GATED_VERBS = new Set(['connect', 'doctor', 'poppy', 'skills', 'session', 'close', 'wait', 'set', 'save-login', 'delete-login', 'store-copied']);

// Preserve the wrapper's precedence for separate values over inline values.
function option(argv: string[], flag: string) {
  const index = argv.indexOf(flag);
  if (index >= 0) return { value: argv[index + 1] };
  const value = flagEq(argv, flag.slice(2));
  return value === undefined ? undefined : { value };
}

export function browserCommand(argv: string[], settingRefused: (setting: BrowserSetting | undefined) => boolean) {
  let commandAt = -1;
  let verbIndex = -1;
  // Strip wrapper-owned flags, hold back refused ones, and find the verb: the first token that is not
  // a known flag or its value. An unlisted flag is read as taking no value.
  const args: string[] = [];
  let verb: string | undefined;
  let flagRefusal: { flag: string; unsafe?: string } | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const flag = token.startsWith('-') && token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    const inline = flag !== token;
    if (flag === '--task') { if (!inline) i++; continue; }
    // `wait <selector> --state hidden` is a wait option; the global --state <file> comes before the verb.
    const setting = flag === '--state' && verb === 'wait' ? undefined : SETTING_BY_FLAG.get(flag);
    // Optional values, as upstream reads them: a bool after these flags, and a --restore name unless
    // the next token is a command.
    const next = argv[i + 1];
    const ownValue = !inline && (OPTIONAL_BOOL_FLAGS.has(flag) ? next === 'true' || next === 'false'
      : flag === '--restore' ? next !== undefined && !next.startsWith('-') && !GATED_VERBS.has(next)
      : !!setting?.value);
    const refused = setting?.verdict !== 'strip' && settingRefused(setting);
    if (refused) flagRefusal ??= { flag, ...setting?.verdict === 'unsafe' ? { unsafe: setting.key } : {} };
    if (refused || setting?.verdict === 'strip') {
      if (ownValue) i++;
      continue;
    }
    args.push(token);
    if (ownValue || (flag === '--session' && !inline)) { if (i + 1 < argv.length) args.push(argv[++i]); }
    else if (verb === undefined && !token.startsWith('-')) {
      verb = token;
      commandAt = i;
      verbIndex = args.length - 1;
    }
  }
  // Compare help against the original position, but use the forwarded position
  // for operands. A session or flag value can have the same spelling as the verb.
  const helpAt = argv.findIndex(isHelp);
  const help = helpAt >= 0 && (commandAt < 0 || helpAt <= commandAt + 1);
  return {
    args, verb, verbIndex, help, flagRefusal,
    operand: verbIndex < 0 ? undefined : args[verbIndex + 1],
    sessionOption: option(argv, '--session'), taskOption: option(argv, '--task'), engineArg: option(argv, '--engine')?.value,
  };
}
