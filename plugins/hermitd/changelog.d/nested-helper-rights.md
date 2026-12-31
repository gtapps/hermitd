### Fixed

- Background work a person started could be checked against the rights of someone else whose request was running at the same moment. This affected agents started by other agents, workflow agents and skills that run in the background, in agents that more than one person can write to. Each now keeps the rights of the person who started it. Where that cannot be shown, as for a workflow's agents, the change is refused.
- Background work can answer a waiting question only in the name of the person it works for, not of whoever writes while it runs.
