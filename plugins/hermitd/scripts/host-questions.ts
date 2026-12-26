// SessionStart hook: shows the person at the host which questions wait there, because no chat gets them.
// It prints only a `systemMessage`, which Claude Code shows in the terminal and never gives the model, so a
// question kept from the chats stays out of the context those chats share. Runs after every start, resume,
// clear and compaction, in the resident and in a guest session alike: whoever sees either one is on the host.
import { hermitDir } from './lib/cc-compat';
import { readSettledConfig } from './lib/config-read';
import { waitingOnHost } from './lib/decisions';
import { runHook } from './lib/hook-input';
import { hostQuestionLines } from './lib/host-questions';
import { loadMessages } from './lib/messages';

if (import.meta.main) await runHook(() => {
  const dir = hermitDir();
  const lines = hostQuestionLines(waitingOnHost(dir), loadMessages(dir, readSettledConfig(dir).language), '/hermitd:task-decide');
  if (lines.length) process.stdout.write(JSON.stringify({ systemMessage: lines.join('\n') }) + '\n');
});
