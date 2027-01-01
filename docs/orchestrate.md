# Orchestrate

Give one prompt, small or large ("Implement computer use across all providers"). A lead agent plans it, a team of agents builds it, other agents check what was built, and you come back to an open pull request, or to an honest account of what isn't finished. Nothing stops to ask you on the way.

## Starting

On Home press **Orchestrate** under the message box, or write `/orchestrate <what to build>` in any chat. It needs:

- **Auto or Bypass mode.** The others would stop at every step; you're offered Auto. No agent gets a freer mode than the one you chose.
- **A Git repository with a commit.** The work starts from the last commit (or the branch picked in **Starts from**), in a worktree of its own on a branch `orchestrate/<name>`. Your folder and your branches aren't touched.

It runs in the app and `cavvy gui`, not in the terminal.

## While it works

- The lead's chat is the one row in the sidebar ("3 of 8"). The line over its message box says how far it is, with **Pause**; the **Team** tab in the side panel has every task. Click one to read its agent's chat, or write to it.
- Write to the lead at any time to change the plan or ask how it's going. Nothing stops for it.
- A small job may be done by the lead alone. It's checked the same way.

| What happens | What the team does |
|---|---|
| A check finds something | The task goes back to its agent with the findings. After three failed checks the lead replans it. |
| Two tasks conflict | The later one's agent settles it in its own folder, and it's checked again. |
| An agent stops without handing anything in | It's told to go on; after three times with nothing done, the lead replans. |
| A step hangs | Stopped after 60 minutes without a sign of life. |
| A usage limit | It waits for the reset and goes on. |
| An error that tends to pass | Tried again after 1, 5, 15, then every 30 minutes. After 12 hours it pauses. |
| Signed out, a refused key, a missing model | It pauses, notifies you and says what to fix. **Resume**, or any message to the lead, goes on. |
| Cavvy or the computer restarts | It goes on when Cavvy is open again. Three restarts within an hour are allowed; the next one pauses it. |

### Nothing waits for you

What an agent does is decided by the mode, as in any session: in Auto, by Cavvy's reviewer for models on an API key, and by Claude Code's or Codex's own for a subscription ([permissions](permissions.md)). What would still come to you is answered at once:

- **An approval** is a no, with the reason, and the agent finds another way. It's told not to get around the refusal.
- **A question** is the agent's to decide. It says what it decided.
- **A sign-in or a secret** is put off and listed under **Left for you**. The agent goes on without it.

### Stopping

**Pause**, or Esc in the lead's chat, stops every agent until you resume. Esc in another agent's chat stops that one until you write to it. **Stop** (in the Team tab) ends the work: what was merged stays on the branch, and unfinished worktrees stay where they are. The lead's chat can't be archived or deleted while its team works.

## The end

When the lead hands the work in, a new agent that hasn't seen any of it compares the whole branch with your own words, in a fresh checkout.

- **Done and checked**: it passed. Cavvy pushes the branch and opens the pull request, unless you asked for none. If it can't (no remote, signed out of GitHub), that's under **Left for you**.
- **Finished with problems**: it failed three times, or the lead says it can't be done. The problems are listed, and no pull request is opened.

To go on from there, write to the lead.

## What holds

- "Done" means the exact commit passed its check. A check that says nothing isn't a pass.
- A task is merged only as the commit that was checked. A merge that conflicts is undone.
- A worktree is removed only when it's clean and its commits are in the work's branch.
- At most 100 tasks and 400 agents for one piece of work. At once: as many as the machine's cores and memory allow (one for every 2 cores and 3 GB, less one for you), never more than 12.

A team uses several times what one chat does, since every task is built and then checked by another agent.

## How it's built

Cavvy drives the work, not the model. The lead decides what the tasks are; starting agents, noticing they've stopped, checking, merging, retrying and deciding that it's over are code, with the state saved to `~/.cavvy/orchestrate/<session>.json` before each step.

- `src/agent/orchestrate.ts`: the state and `decide`, which looks at what's saved and what's running and says what to do next. Every way an agent can stop comes down to what it sees, so nothing waits for an event that was missed.
- `src/server/orchestrator.ts`: does it, with sessions, worktrees and Git. Each step can be done again after a crash.
- `src/tools/orchestrate-tools.ts`: how agents report. Only a team's own sessions have these tools.
