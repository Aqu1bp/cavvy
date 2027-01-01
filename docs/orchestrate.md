# Orchestrate

Give one prompt, small or large ("Implement computer use across all providers"). A lead agent plans it, a team of agents builds it, other agents check what was built, and you come back to an open pull request. Nothing stops to ask you on the way.

## Starting

On Home press **Orchestrate** under the message box, or write `/orchestrate <what to build>` in any chat. It needs:

- **Auto or Bypass mode.** The others would stop at every step; you're offered Auto. No agent gets a freer mode than the one you chose.
- **A Git repository with a commit.** The work starts from the last commit (or the branch picked in **Starts from**), in a worktree of its own on a branch `orchestrate/<name>`. Your folder and your branches aren't touched.

It runs in the app and `cavvy gui`, not in the terminal.

## While it works

- The lead's chat is the one row in the sidebar ("3 of 8"). The line over its message box says how far it is, with **Pause**; the **Team** tab in the side panel has every task. Click one to read its agent's chat, or write to it.
- Write to the lead at any time to change the plan or ask how it's going. Nothing stops for it. What you write counts as much as the first prompt: the last check goes by both, and by the later one where they differ.
- A small job may be done by the lead alone. It's checked the same way.

| What happens | What the team does |
|---|---|
| A check finds something | The task goes back to its agent with the findings. After three failed checks the lead replans it. |
| Two tasks conflict | The later one's agent settles it in its own folder, and it's checked again. |
| An agent stops without handing anything in | It's told to go on; after three times with nothing done, the lead replans. |
| A step hangs | Stopped after 60 minutes without a sign of life. |
| The check of the whole finds something | The team puts it right and it's checked again, however often that takes. After ten in a row it pauses. |
| A usage limit | It waits for the reset and goes on. |
| Nothing more can be done without you (an account, a decision only you can make) | It pauses, and says what it needs in one sentence. |
| An error that tends to pass | Tried again after 1, 5, 15, then every 30 minutes. After 12 hours it pauses. |
| Signed out, a refused key, a missing model | It pauses, notifies you and says what to fix. **Resume**, or any message to the lead, goes on. |
| Cavvy or the computer restarts | It goes on when Cavvy is open again. Three restarts within an hour are allowed; the next one pauses it. |

### On your servers

With [servers](servers.md) connected, agents run on them as well as on your computer. **Agents run on**, under the message box on Home, has every machine; untick those you don't want used.

Cavvy decides where each agent goes, by the room and the load each machine has at that moment: the lead can't see either. Each machine fills in proportion to its size, and a small job stays on your computer. The lead says where only for a task that needs a certain machine, such as a Mac for an iOS build.

- The lead, the merges and the last check are on your computer. A task is built and checked on the same server.
- Only commits are sent, over SSH, to a repository the server keeps for this in `~/.cavvy-teams`. Files you haven't committed (a `.env`) aren't there. Agents' folders there are removed as their tasks are merged.
- A server needs Git, this version of Cavvy and the team's model set up. One that turns out not to have it isn't used for this work, which the Team tab says, and its tasks run elsewhere.
- A repository with submodules or Git LFS runs on your computer only.
- If your computer sleeps or goes offline, agents on servers finish what they're at, and the work goes on once it's back.
- A server that can't be reached for 10 minutes loses its tasks: they start over elsewhere, from what was handed in if there was any.

### Nothing waits for you

What an agent does is decided by the mode, as in any session: in Auto, by Cavvy's reviewer for models on an API key, and by Claude Code's or Codex's own for a subscription ([permissions](permissions.md)). What would still come to you is answered at once:

- **An approval** is a no, with the reason, and the agent finds another way. It's told not to get around the refusal.
- **A question** is the agent's to decide. It says what it decided.
- **A sign-in or a secret** is put off and listed under **Left for you**. The agent goes on without it.

### Stopping

**Pause** stops every agent until you resume. Esc stops the one agent whose chat you're in until you write to it, the lead's too: the rest of the team goes on. **Stop** (in the Team tab) ends the work: what was merged stays on the branch, and unfinished worktrees stay where they are. The lead's chat can't be archived or deleted while its team works.

## The end

When the lead hands the work in, a new agent that hasn't seen any of it compares the whole branch with your own words, in a fresh checkout.

If it finds something, the team goes on until it passes. There's one end, **Done and checked**: Cavvy pushes the branch and opens the pull request, unless you asked for none. If it can't (no remote, signed out of GitHub), that's under **Left for you**. If you wrote to the team while the check ran, it's checked once more with that.

To go on from there, write to the lead.

## What holds

- "Done" means the exact commit passed its check. A check that says nothing isn't a pass.
- A task is merged only as the commit that was checked. A merge that conflicts is undone.
- A worktree is removed once nobody works in it, with what was installed or built there, when it's clean and its commits are in the work's branch. The checkout the last check was made in goes whatever the check left in it. One with work that isn't merged stays until the whole has passed; then every agent's worktree goes, except one whose agent you wrote to. After **Stop**, those stay, on the machine they were made on.
- There's no limit on tasks or agents. At once there are as many as the machines have room for: one for every 2 cores and 3 GB, less one on your own computer. If 30 tasks in a row fail with none done, it pauses.

A team uses several times what one chat does, since every task is built and then checked by another agent.

## How it's built

Cavvy drives the work, not the model. The lead decides what the tasks are; starting agents, noticing they've stopped, checking, merging, retrying and deciding that it's over are code, with the state saved to `~/.cavvy/orchestrate/<session>.json` before each step.

- `src/agent/orchestrate.ts`: the state and `decide`, which looks at what's saved and what's running and says what to do next. Every way an agent can stop comes down to what it sees, so nothing waits for an event that was missed.
- `src/server/orchestrator.ts`: does it, with sessions, worktrees and Git. Each step can be done again after a crash.
- `src/server/outpost.ts`: a server's side: it starts the agents it's asked to and keeps what they hand in until the lead's computer has it. `orchestrate-far.ts` is the other end, `orchestrate-places.ts` chooses the machine, `orchestrate-git.ts` takes commits there and back.
- `src/tools/orchestrate-tools.ts`: how agents report. Only a team's own sessions have these tools.
