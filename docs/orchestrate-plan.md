# Orchestrate: what it does, before the code

You give one prompt ("Implement computer use across all providers", "Port Cavvy to Rust"). A lead agent plans it, a team of agents builds it, other agents check the work, and you come back to a finished branch or to an honest account of what isn't finished. Nobody has to look in on the chat.

**The one design decision the rest follows from:** Cavvy drives the work, not the model. The lead decides *what* the tasks are. Starting agents, noticing they've stopped, checking, merging, retrying and deciding that it's over are code, with the state on disk. A model that forgets, stops early or says "done" too soon can't end or stall the work.

## Words

- **Lead**: the session you start. It plans, answers you, and re-plans. It works in a worktree on the work's own branch, `orchestrate/<name>`.
- **Worker**: a session for one task, in a worktree of its own, started from that branch.
- **Checker**: a fresh session that hasn't seen the worker's reasoning. It compares the change with the task and runs the checks.

## What you see

### Starting

| Case | What you see |
|---|---|
| New chat, `/orchestrate <task>` (the `/` menu lists it) | The chat becomes the lead's: your prompt, then it plans. A strip over the message box says **Planning**. |
| The same in a chat with messages | A new chat opens with the lead. It can read the one you came from. |
| `/orchestrate` with nothing after it | The command stays in the box and a toast says "Add what to build after /orchestrate". Nothing starts. |
| The chat is in Manual, Accept edits or Plan mode | A question first, since those modes would stop at every step: **Let agents work without asking you?** with **Use Auto**, and **Cancel**. Cancel leaves your text in the box. |
| Auto or Bypass | No question. Every agent runs in the mode you had. |
| Not a Git repository, or one without a commit | "Orchestrate needs a Git repository with a commit." Nothing starts and the text stays. |
| Uncommitted changes in your folder | It starts from the last commit, and the lead's chat says "Your 3 uncommitted files aren't included." |
| The folder isn't trusted, there's no model, the worktree can't be made | The same message as for any new chat in a worktree. Nothing is left behind and the text stays. |
| Typed in the terminal | "Orchestrate runs in the Cavvy app." |

### While it works

| Case | What you see |
|---|---|
| Normal | The strip: **3 of 8 done · 2 working**. Open it for the tasks, each with its state (waiting, working, being checked, done, failed, cancelled) and a click to its agent's chat. |
| The sidebar | One row, the lead's. Workers and checkers aren't listed. |
| A worker's chat | An ordinary chat you can read and write in, with a line that leads back to the lead. |
| You send the lead a message | It joins the running turn or starts one, as anywhere. The lead changes the plan if you asked for that. Nothing stops meanwhile. |
| A check finds problems | The task goes back to **working** with the findings. After three rounds the lead decides: reword it, split it or drop it. |
| Two tasks changed the same lines | The worker is told to bring its branch up to date and settle the conflict. The work's branch is never left half-merged. |
| An agent ends its turn without finishing | It's told to go on. After three times without progress the task fails and the lead decides. |
| An agent hangs | After 30 minutes with no sign of life its step is stopped and it's told so. |
| A usage limit | "Waiting for the usage limit, resets 15:00." It goes on by itself. Agents on other models keep working. |
| Network or provider errors | Retries after 1, 5, 15, then every 30 minutes, for 12 hours. Then it pauses and notifies you. |
| Signed out, key refused, model gone | It pauses at once, notifies you, and says what to fix. **Resume** goes on. |
| Cavvy quits, crashes or updates; the computer restarts | It goes on from where it was when Cavvy is open again. |
| An agent needs approval or has a question | You're notified and can answer for 10 minutes. Unanswered, an approval counts as **no** and the agent does what it can without it. A question is answered "decide yourself". Both are listed under **Left for you**. Other agents don't wait. |

### Stopping

| Case | What you see |
|---|---|
| **Pause**, or Esc in the lead's chat | Every agent stops. The strip says **Paused**, with **Resume**. |
| Esc in a worker's chat | That task alone stops, "Stopped by you", until you write to it or press Resume. |
| **Stop** | Every agent stops for good. The branch keeps what was merged, and the other worktrees stay for you to look at. |
| You archive or delete the lead's chat | The same as Stop. The workers' chats then show in the sidebar, so nothing is hidden. |

### The end

| Case | What you see |
|---|---|
| The lead says it's finished | That isn't the end. A checker compares the whole branch with **your** words and runs the checks. Problems go back to the lead. |
| The check passes | **Done**, a notification, and the lead's last message: what was built, what was checked, decisions made for you, and what's left for you. The branch is in the lead's worktree, where Changes, Commit and Create pull request already work. |
| It still fails after three rounds | **Finished with problems**, listed. Never "Done". |
| The lead says it can't be done | The same: **Finished with problems**, and why. |
| No progress (the lead is told three times and nothing changes) | **Paused**: "The lead has stopped making progress." |

## What must never happen

1. **"Done" that isn't.** Only a checker's pass on the exact commit ends as Done.
2. **Silent standstill.** If nothing runs, the strip says why, and you've been notified unless it goes on by itself.
3. **Lost work.** A worktree is removed only when it's clean and its commits are in the work's branch. Your own folder and branches are never written to.
4. **More freedom than you gave.** No agent runs in a freer mode than you chose. An unanswered approval is a no, and the agent is told not to get around it.
5. **Something outward you didn't ask for.** Agents are told not to push, open pull requests, publish or deploy unless your prompt or the repository's own rules ask for it. Auto mode's reviewer still asks about those.
6. **Work that multiplies.** Workers and checkers can't start sessions or plan tasks. At most 3 tasks at once, 100 in all, 3 rounds each.
7. **Work that outlives Stop.** After Pause or Stop no agent starts, also after a restart.
8. **Two agents doing one task**, after a restart, a double click or a second window.
9. **Unchecked work merged.** What's merged is the commit that was checked, not whatever the worktree holds by then.
10. **A cost for everyone else.** A chat that doesn't orchestrate gets no new tools, prompt text or timers.

## The riskiest parts

| Risk | Why | What's done about it |
|---|---|---|
| Standing still unnoticed | Turns end in many ways: done, error, limit, refusal, Esc, crash. One unhandled way stops the work overnight. | One function looks at the saved state and what's running and decides the next step. It runs after every turn and on a timer, so a missed event costs seconds, not the night. A test for each way. |
| Saying "done" too early | The likeliest failure of a model on a big task. | Separate checkers, twice: per task, and for the whole against the prompt as you wrote it. |
| Merging | Parallel work conflicts, and a wrong merge loses work. | One merge at a time, by Git, in the lead's worktree only. On conflict it's undone and the worker settles it in its own worktree. |
| Restart in the middle of a step | A crash between "merged" and "saved as merged". | State is saved before each step, and each step first looks whether it was done already (Git is asked whether the commit is in the branch). |
| Permissions with nobody there | Waiting for ever, or saying yes. | The 10 minutes, then no. |
| CLIs differ | Claude Code, Codex and API models call tools, stop and report errors differently. | Agents report through tools, never through text Cavvy has to interpret. An agent that doesn't call one is asked to. |
| Cost | A team plus checkers uses several times what one chat does. | The bounds above, and Pause. Not measured yet. |

## How the work is split

1. **Core** (`src/agent/orchestrate.ts`): the state, its file, and the function that decides the next step. No sessions or Git in it, so each case above is a fast test.
2. **Tools** (`src/tools/orchestrate-tools.ts`): plan, status and finish for the lead; finish for a worker; verdict for a checker. Cavvy's own models and the CLIs get the same ones.
3. **Engine** (`src/server/orchestrator.ts`): sessions, worktrees, merges, unanswered requests, restart.
4. **App**: `/orchestrate`, the mode question, the strip, the sidebar, the line back to the lead.
5. **Tested in the app**: a scripted model for the failures, and a real model for a real small task.

One pull request, as none of these is of use alone.
