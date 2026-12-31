# Settled preferences

An operator said how the output of one kind of work should be from now on, or accepted a standing change you proposed. Give it one home:

- **A skill you can edit does that work:** write the preference into that skill and keep only a pointer to it in memory. After the write succeeds, record it: `.hermit/bin/hermitd-run observations observe .hermit skill-preference-applied` with `skill-preference:<skill>` on stdin.
- **That skill is a job (`kind: job`):** change it through `/hermitd:job`, which finds every approved answer the preference touches.
- **No such skill, or the edit failed:** keep it in memory. Make the same call with source `skill-preference` instead, and `skill-preference:<output-slug>` on stdin when no skill name exists yet. Say that you will remember it but it has no fixed home yet.
- **Facts about the subject itself** go to a page in `.hermit/compiled/`, and other places point to it.

A preference for one time or one session stays in memory. A rule for one chat goes to that chat's instructions ([reference.md](reference.md) § This chat's instructions).
