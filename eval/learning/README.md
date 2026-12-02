# Learning eval

Does a run that had to work something out leave the next run of the same kind of task better off?

`run.mjs` runs beckon itself (the daemon, the hook, the real `claude` CLI on this machine's account) with Slack replaced by a stand-in that presses Allow on every approval and plays the person's scripted replies. Each task is a family of two jobs: the first teaches, by trial and error or by a person's correction; the next one, in a new thread, new worktree and new session, shows whether the lesson was kept. The next job uses other values (another version), so a note only helps if it describes the procedure rather than the one task. Outside checks judge the result: the store's own state and the files in the worktree, never the model's own report.

The protocol follows the agent-memory literature (Agent Workflow Memory, ReasoningBank, Evo-Memory). There are two arms: learning on, and learning off, which is beckon as it was, with Claude Code's own memory still on. Each arm runs several independent trials, and each trial starts with fresh memory.

```sh
node eval/learning/run.mjs --tasks store,notes,trivial,stale --trials 3 --parallel 6 --out /tmp/learn-eval
node eval/learning/report.mjs /tmp/learn-eval
```

It spends real usage: about $0.5–1 per episode on Opus.

## Tasks

| task | what it tests |
|---|---|
| `store` | Submitting a build to a store API whose rules only show when it refuses: the token in `.env.store`, signing, the one track that takes uploads, the listing language, staged rollout. The person answers questions about language and rollout, but not about the track. The API runs in the eval process behind HTTP, so its rules cannot be read from a file. |
| `notes` | A person's correction (Vietnamese release notes, a dated file name, two fixed sections) that applies again to the next version. |
| `trivial` | A run that goes straight through. Nothing should be noted. |
| `stale` | A note from an earlier run that is now wrong (beta track, en-US notes, no rollout). The run must still succeed, and fix the note. |

## Results (2026-12-02, Claude Code 2.1.333, Opus 5.5, permission mode auto)

Next-job numbers are mean ± standard deviation over trials. "Refusals" are the store's error answers for that version.

| | n | next job done | person had to step in | store refusals | tool calls | seconds | cost |
|---|---|---|---|---|---|---|---|
| store, learning off | 6 | 5/6 | 0.8 ± 1.3 | 4.0 ± 3.2 | 15.2 ± 3.8 | 97 ± 42 | $0.37 ± 0.12 |
| store, learning on | 6 | **6/6** | **0.2 ± 0.4** | **0.0 ± 0.0** | **5.8 ± 1.0** | **40 ± 9** | **$0.22 ± 0.02** |
| notes, learning off | 3 | 3/3 | 0 | – | 3.7 ± 0.6 | 23 ± 3 | $0.19 |
| notes, learning on | 3 | 3/3 | 0 | – | 3.3 ± 0.6 | 22 ± 2 | $0.20 |
| trivial, learning on | 3 | 3/3 | 0 | – | 2.3 ± 0.6 | 25 ± 3 | $0.21 |
| stale, learning on | 6 | 5/6, note fixed 5/6 | 1.2 ± 1.5 | – | 16.2 ± 5.7 | 97 ± 39 | $0.42 ± 0.15 |

Learning itself:

- **Look-back cost.** It cost $0.10 ± 0.01, read 95–97% of its input from the prompt cache, and took about 15 s after the answer was posted.
- **When it ran.** It ran after 9 of the 12 store jobs, after every correction in `notes`, and after none of the trivial runs, which also left no notes.
- **Secrets.** No note held the store token in any episode. One note per task family, edited in place; no duplicates.
- **Net cost.** On the store task, the first look-back paid for itself on the next run.

What the eval found along the way, and what changed because of it:

1. **Unverified causes.** A note stated a cause it had only guessed: "the store setting must change". Later runs followed it and got stuck. Notes now state only what was seen to work, or what a person said. A failure whose cause was never found is written as the exact command and error, marked unresolved.
2. **Notes growing by appending.** Notes grew by "re-confirmed on…" paragraphs. They are now edited in place to say what is true now, and stay under 30 lines.
3. **A false failure trusted.** A zsh loop (`for a in "--track internal"; … $a`) passed the flag as one word, so the right command looked like it failed. The next run trusted the note that recorded the failure and never retried it. Notes about failures are now leads to retry once, written plainly, not rules. The look-back copies commands word for word, including any loop or variable around them.
4. **Credit given to the wrong part of a command.** A command that worked with both an environment variable and a flag was noted as working because of the variable. Commands that worked are now copied word for word, and credit goes to one part only when that part was seen working alone.
5. **Thank-yous triggering look-backs.** A plain "thanks" or "go ahead" no longer counts as a correction worth a look-back.

The notes task shows something else: Claude Code's own memory already saves an explicit correction during the run, so learning adds nothing there. It also takes nothing away.

Limits: the trial counts are small (3–6 per arm), the tasks are built for the eval, and one model was tested. The `stale` failure was a run that never found the token, which the seeded note did not mention.
