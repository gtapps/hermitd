// The questions waiting on the host, as the lines its own surfaces show (session start, `hermitd status`).
import type { waitingOnHost } from './decisions';
import { LOCKED, type Messages } from './messages';
import { relativeAge } from './relative-age';

const LIMIT = 5;

/** A bounded list, oldest first; empty when nothing waits. `answer` is the command that records an answer. */
export function hostQuestionLines(questions: ReturnType<typeof waitingOnHost>, m: Messages, answer: string): string[] {
  if (!questions.length) return [];
  return [
    m.t('host_questions_header'),
    ...questions.slice(0, LIMIT).map(({ id, question, age_s, choices }) => '- ' + m.t('host_questions_row', {
      id, question, age: age_s === null ? '-' : relativeAge(Date.now() - age_s * 1000, m), choices: choices.join(' / ') || '...' })),
    ...(questions.length > LIMIT ? [m.t('host_questions_more', { n: questions.length - LIMIT, command: LOCKED.host_status })] : []),
    m.t('host_questions_answer', { command: answer }),
  ];
}
