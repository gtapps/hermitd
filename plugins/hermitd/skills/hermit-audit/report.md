# Audit report

Write for a maintainer deciding what to approve, in this order.

1. **Header:** `run_id`, the window, where it ran (inside the agent's session when the `hermitd:hermit-auditor` agent runs it, otherwise a separate session), model and effort when known, the count of sources by status, and `APPLIED: none`.
2. **Verdict:** one line.
3. **Check-backs:** the outcome of each earlier check-back in `follow_ups`, by its claim. Leave the block out when there are none.
4. **Decisions:** at most five, ranked by what approving them would change. One decision per problem: other ways to handle the same problem, such as pausing it until the fix lands, go inside that decision's change. Each has:
   - a title that is an action;
   - the owning layer;
   - the evidence, as collector keys with their values;
   - what it costs today;
   - the exact change;
   - for a change the agent can make, an instruction the maintainer can paste to the agent, ending with a request to add a `/hermitd:later` check-back whose claim starts with `audit:<run_id>#<n>`, `<n>` the decision's number;
   - the approval path: who approves and how;
   - how to verify it worked, and when;
   - how to undo it;
   - confidence, and what would change it.
5. **Watching:** single signals, one line each.
6. **Working well:** at most three lines.
7. **Limits:** what this audit could not see or weigh.
8. **Not checked:** each source whose status was not `ok`, with its status.
9. **Questions:** only those whose answer would change a decision, each addressed to the operator or the agent.
10. **Footprint:** what the run wrote. Inside the agent's session, the turn's normal accounting. A chat-log search may leave two SQLite side files next to the chat log.

Quote no chat text anywhere: cite a hit by its title and date and describe it.

With `--json`, return the same content as the object described in [report.schema.json](report.schema.json), and nothing else.
