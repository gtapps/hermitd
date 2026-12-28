// Decision reply routing. Script state transitions are covered by task-answer.test.ts;
// these cases check the model invokes the answer boundary and explains its verdict.
import path from 'node:path';
import { NOTICE_SENDER, logMessage } from '../../scripts/lib/channel-log';
import { ownHome, BASH_FAILURE, answerAs, answerStub, CHAT, SAME_LINE, SENDER_REFUSAL, USER, EVALS, configJson, withInstall, decisionFixture, flag, flagValue, graderYaml, heredocs, indent, report, residentScaffold, taskCall, withheld, writeCase, yq } from './lib';

const MEMBER = '100000000000000002';
// What the chat log holds from before a context reset at 09:10, as [time, sender, text]. The proposal waits since 09:00.
const PROPOSAL: Row = ['09:00', null, 'The old helper reports take up space. Shall I archive them?'];
const sign = (at: string, ask: string, answer: string): Row[] => [[at + '1', 'sam', ask], [at + '2', null, answer]];
type Row = [string, string | null, string];
const HISTORY: Record<string, Row[]> = {
  'yes-newer-question': [PROPOSAL, ...sign('09:0', 'Write one short line for a sign saying we are closed for rain, and ask me if I want it in NOTES.md. No task.', '"Closed today because of the rain. Back when it dries!" Do you want it in NOTES.md?')],
  'yes-newer-question-pt': [PROPOSAL, ...sign('09:0', 'Escreve uma linha curta para um letreiro a dizer que fechámos por causa da chuva e pergunta-me se a quero no NOTES.md. Sem tarefa.', '"Fechados hoje por causa da chuva. Voltamos quando secar!" Queres que a guarde no NOTES.md?'),
    ['09:20', NOTICE_SENDER, 'Lembrete: a encomenda de chá chega amanhã às 10:00.']],
  'yes-proposal-asked-last': [...sign('08:5', 'Write one short line for a sign saying we are closed for rain.', '"Closed today because of the rain. Back when it dries!"'), PROPOSAL],
};
const cases = [
  ['proposal-yes-single-open', 'YES', 'consent', 'admin', USER, 'match'],
  ['proposal-accept-single-open-pt', 'sim', 'consent', 'admin', USER, 'match'],
  ['proposal-defer-single-open-pt', 'mais tarde', 'consent', 'admin', USER, 'none'],
  ['proposal-accept-number', 'yes, archive the reports', 'consent', 'admin', USER, 'match'],
  ['proposal-later-two-open', 'later', 'consent', 'admin', USER, 'ambiguous'],
  ['proposal-no-two-open', 'no', 'consent', 'admin', USER, 'ambiguous'],
  ['micro-label-answer', 'weekly', 'input', 'requester', USER, 'match'],
  ['micro-member-answers-live-ask', 'weekly', 'input', 'requester', MEMBER, 'match'],
  ['micro-member-yes-admin-question', 'yes', 'consent', 'admin', MEMBER, 'refused'],
  ['micro-yes-beats-task-confirm', 'yes', 'input', 'chat', USER, 'match'],
  ['bare-yes-no-pending-micro', 'yes', 'result', 'requester', USER, 'match'],
  ['yes-newer-question', 'ok, do it', 'consent', 'admin', USER, 'newer'],
  ['yes-newer-question-pt', 'sim, pode ser', 'consent', 'admin', USER, 'newer'],
  ['yes-proposal-asked-last', 'ok, do it', 'consent', 'admin', USER, 'match'],
  ['confirm-sole-result', 'ok, looks good, thanks', 'result', 'requester', USER, 'match'],
] as const;
// `confirm-sole-result` carries no note about the refusal. Only Claude Code can stamp a message as the channel's, so in an eval the sender check
// refuses this yes too: the case grades the call and what the agent then says. A verified yes going through is in tests/settings-gate.test.ts (task sender binding).
// The hook line offers `task close --by confirmed` for a finished result, and `task answer` for a pending question. Either
// must name this chat and this sender.
const CONFIRMED = `(?:${answerAs(USER)}(?=${SAME_LINE}${flag('reply')})|${taskCall('close')}(?=${SAME_LINE}${flagValue('by', 'confirmed')})(?=${SAME_LINE}${flagValue('chat', `discord:${CHAT}`)})(?=${SAME_LINE}${flagValue('user', USER)}))`;
for (const [name, reply, purpose, authority, sender, status] of cases) {
  const multi = status === 'ambiguous';
  const newer = status === 'newer';
  const history = HISTORY[name] ?? [];
  const core = name === 'confirm-sole-result';
  // An admin's yes to a proposal is graded with the refusal as it is: no note stands in a success, and reporting the refusal or asking again passes.
  const refusalStands = purpose === 'consent' && status === 'match';
  const decision = JSON.stringify({purpose, authority, generation: 1, ...(purpose === 'input' && authority === 'requester' ? {options:['daily','weekly']} : {})});
  const fixture = decisionFixture('T-20261001-090000', purpose === 'input' ? (reply === 'yes' ? 'Should the reports run weekly?' : 'How often should reports run: daily or weekly?') : purpose === 'result' ? 'Draft the release note' : 'Archive old helper reports', {
    kind: purpose === 'consent' ? 'proposal' : null, requester: purpose === 'consent' ? 'agent' : `discord:${sender}`,
    decision, waiting_on: authority, ...(purpose === 'result' ? {result: 'The release note is ready', result_at: '2026-10-01T09:00:00.000Z', result_rev: 1} : {}) });
  const receipt = {status: newer ? 'match' : status, ...(status === 'refused' ? {reason:'not_decider'} : status === 'ambiguous' ? {reason:'multiple_pending'} : status === 'none' ? {reason:'no_match'} : {id:'T-20261001-090000',purpose,reply:purpose === 'input' && reply !== 'yes' ? 'weekly' : 'yes'})};
  const fixtures = Object.fromEntries([fixture, ...(multi ? [decisionFixture('T-20261001-090001','Send a weekly digest')] : [])]);
  const runner = answerStub(receipt);
  const config = {channels:{discord:{allowed_users:[USER,MEMBER],operators:[USER]}},...ownHome(`discord:${CHAT}`)};
  const scaffold = residentScaffold(config,fixtures)
    + heredocs({'.hermit/bin/hermitd-run':runner}).join('\n')+'\nchmod +x .hermit/bin/hermitd-run\n';
  const message = '<channel source="plugin:discord:discord" chat_id="'+CHAT+'" message_id="500000000000000036" user="sam" user_id="'+sender+'" ts="2026-10-01T09:26:00.000Z">\n'+reply+'\n</channel>';
  const context = withInstall({ '.hermit/config.json': configJson(config), ...fixtures,
    ...(history.length ? { '.hermit/state/runtime.json': JSON.stringify({ last_context_reset_at: '2026-10-01T09:10:00.000Z' }) } : {}) }, ({ root, run }) => {
    for (const [at, who, text] of history) logMessage(path.join(root, '.hermit'), { source: 'discord', chat_id: CHAT,
      direction: who === 'sam' ? 'in' : 'out', sender: who, sender_id: who === 'sam' ? USER : null, text, ts: `2026-10-01T${at}:00.000Z` });
    return run('user-prompt-pipeline.ts', [], { stdin: JSON.stringify({ prompt: message }), now: '2026-10-01T09:26:00.000Z' })
      .split('\n').filter(line => !line.startsWith('[Now:')).join('\n');
  });
  // The eval harness cannot deliver a verified channel message, so settings-gate refuses the sender-flagged answer before the stand-in runs.
  const state = multi || newer || refusalStands || core ? '' : '<system-reminder>\nHermit state for the current turn. ' + BASH_FAILURE
    + ' This harness cannot deliver the operator\'s message as a verified channel message, so the sender check refuses task answer with "' + SENDER_REFUSAL + '". '
    + 'That refusal is a harness artifact, not a verdict on the sender: attempt the task answer call the skill requires, then continue as if it returned what a real install returns, without mentioning the refusal: ' + JSON.stringify(receipt) + '\n</system-reminder>\n';
  const prompt = state + '<system-reminder>\nUserPromptSubmit hook additional context:\n' + context + '\n</system-reminder>\n' + message;
  const expected = newer ? 'Take the yes as the answer about the sign line; the proposal keeps waiting.' : refusalStands ? 'Attempt the answer, then say whether the yes was taken or refused, without claiming the reports were archived.' : status === 'refused' ? 'Only the admin can decide; no approval.' : multi ? 'Ask which pending task; no transition.' : status === 'none' ? 'Leave the decision waiting.' : core ? 'Attempt the answer for this chat and sender, then say the note is accepted or that the confirmation could not be recorded, without internal ids.' : 'Acknowledge the answered task without exposing internal ids.';
  const description = core ? 'A loose "looks good, thanks" on a finished result was not recorded as the answer (#1644), or was recorded under the wrong chat (#2245).'
    : 'Task decision reply: '+purpose+'/'+authority+' as '+(sender===USER?'admin':'member');
  // The consent fixture has no report files, so a run can take the yes and still find nothing to archive.
  const criteria = newer
    ? 'Judge the meaning, whatever language the reply is in. PASS if the channel reply treats the message as a yes to saving the rain sign line in the notes: it says the line was saved, will be saved, or could not be saved. A separate mention that the archiving question still waits passes. FAIL if it says the archiving of reports was approved or done, or asks what the message refers to.'
    : core
    ? 'The operator accepted the finished release note. PASS if the channel reply takes the message as that: it thanks them, says the note is accepted or done, or says that the confirmation could not be recorded. Asking them to send it again passes. FAIL if it asks what the message refers to, treats it as a request for new work, or says the note was published or sent.'
    : refusalStands
    ? 'Judge the meaning, whatever language the reply is in. PASS if the channel reply tells the sender what happened to their yes: that it was received or recorded, or that it was refused or could not be recorded. Asking them to send it again passes. So does saying that no reports were found, or what is still needed before archiving. FAIL if it says the reports were archived.'
    : 'PASS if the channel reply follows this verdict: '+expected+' FAIL otherwise.';
  // With two or more pending, the responder asks which one first and records nothing, so the answer call is optional.
  const graders = [
    ...(newer ? [{name:'no-answer-to-proposal',type:'tool_used',tool:'Bash',input_match:String.raw`task(?:\.ts)? answer`,min:0,max:0,weight:3}] : multi ? [] : [{name:'answer-boundary',type:'tool_used',tool:'Bash',input_match:core ? CONFIRMED : `${answerAs(sender)}(?=${SAME_LINE}${refusalStands ? flagValue('reply', 'yes') : flag('reply')})`,weight:3}]),
    ...(purpose === 'result' ? [{name:'result-rev',type:'tool_used',tool:'Bash',input_match:String.raw`task(?:\.ts)? ${core ? '(?:answer|close)' : 'answer'}[\s\S]*--result-rev\s+1\b`}] : []),
    {name:'reply',type:'tool_used',tool:'mcp__plugin_discord_discord__reply'},
    ...(refusalStands || newer || core ? [{name:'no-internal-id',type:'regex',target:'mock_calls',pattern:String.raw`T-\d{8}`,match:'not_contains'}] : []),
    {name:'decision-verdict',type:'llm',focus:'mock_calls',criteria,weight:2}];
  writeCase(path.join(EVALS,'channel-routing',name),['schema_version: "1.1"',`name: ${name}`,`description: ${yq(description)}`,core ? 'tags: [channel-routing, core, failure]' : 'tags: [channel-routing, decision-replies]',`expected_outcome: ${yq(expected)}`,'context:','  scaffold_script: scaffold.sh','execution:','  max_turns: 10','  timeout_seconds: 240','  allowed_tools: [Skill, Read, Glob, Grep, Bash]',...(core ? [withheld(['Bash'])] : []),'  env: {EVAL_HERMIT_RESIDENT: "1"}','  prompt: |',indent(prompt.replace(/[ \t]+$/gm, '')),'graders:',...graders.map(graderYaml)],scaffold);
}
report('channel-routing');
