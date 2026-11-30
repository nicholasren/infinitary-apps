# A crewmate's own check-back wakes a timed wait

INF-7775's approved plan, part B; the captain chose "Build B after A: timed waits let their client go too", which reverses INF-2133's choice to keep background sleeps.
A crewmate that waited for time alone was told to start a background sleep, so its Claude client stayed running for the whole wait; with part A a waiting client exits, and the sleep was the last thing keeping it.

What a crewmate is now told, one rule for Pi and Claude crewmates:

- The report tool's `check_back` description: minutes until it looks again and what it waits for, whether a job of its own still runs or only time must pass; the app wakes it then, and it never starts a background sleep to wait.
- The report's reply to a check-back with nothing running: the app wakes it at that time unless a turn starts first, and nothing needs to run meanwhile.
- The report's refusals of a malformed `check_back` speak of its next look rather than a running job.

What the first mate is now told:

- A new first mate wake, `check-back-bound`, under the existing `rule:job-bound`: a check-back with nothing running counts as the task moving for two hours from when it was set, as a sleep counts as a job, and past that one wake names it, once, with what it waits for and when it is due.
- A report naming a check-back with nothing running no longer carries a `wait-without-owner` stall, since the check-back owns the wait until its time or its bound.

Homes: the crewmate rule is the `check_back` parameter's description and the report's reply; the first mate's fact is the new wake. Neither is said twice.
The `check_back` description is the same length as the one it replaces, so the fixed context does not grow.

The marked list from `node scripts/served-sentences.ts`:

1. Crewmate, tool report · `check_back`: "Your job still runs as your turn ends: minutes until you look again, and what it does." Kept: "Minutes until you look again, and what you wait for: a job of yours still running, or time alone."
2. Crewmate, tool report · `check_back`: "The app wakes you then; to wait for time alone, start a background sleep." Dropped on purpose by the approved plan: "to wait for time alone, start a background sleep", now "never start a background sleep to wait".
