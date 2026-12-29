import { expect, test } from "bun:test";
import { backgroundWait, dwellLeft, DWELL_MS, glideFrom, GLIDE_MAX, heldTurns, linePath, lineTone, liveLine, liveThoughtId, specialActivity, stepOf, urgent, workedLabel, workSegments, writingId, type LiveInput } from "../gui/src/lib/live-line";

// The running turn's live line (gui/src/lib/live-line.ts): what it says, which turns a steer keeps open, what a
// folded turn says, and the glide's arithmetic. LiveLine.tsx, TurnView.tsx and Transcript.tsx draw from these.

const tool = (o: Record<string, unknown>) => ({ t: "tool", id: "t1", name: "Read", title: "Read(src/a.ts)", input: { file_path: "src/a.ts" }, status: "running", startedAt: 5, ...o }) as any;
const line = (o: Partial<LiveInput>) => liveLine({ blocks: [], interactions: [], showThinking: true, ...o });

test("the caret stays on the last text through notes, until the next call", () => {
    const a = { label: "Writing", since: 1 };
    const text = { t: "text", id: "first", text: "Checking" } as const;
    const note = { t: "notice", level: "info", id: "n", text: "Note" } as const;
    const call = tool({ status: "ok" });
    expect(writingId([text, note], a)).toBe("first");
    expect(writingId([text, call, note], a)).toBeUndefined();
    expect(writingId([text, call, { ...text, id: "last" }], a)).toBe("last");
    const unread = { get t(): "text" { throw Error("read old text"); }, id: "old", text: "" };
    expect(writingId([unread], { label: "Thinking", since: 2 })).toBeUndefined();
    expect(writingId([unread, call], a)).toBeUndefined();
});

test("a live thought leaves history only while it owns the line", () => {
    const activity = { label: "Thinking", since: 1 };
    const thought = { t: "thinking", id: "one", text: "Checking" } as const;
    const which = (blocks: LiveInput["blocks"]) => liveThoughtId(line({ blocks, activity, showThinking: false }), blocks);
    expect(which([thought])).toBe("one");
    expect(which([{ ...thought, durationMs: 0 }])).toBeUndefined();
    expect(which([thought, { t: "text", id: "a", text: "Answer" }])).toBeUndefined();
    expect(which([tool({}), thought])).toBeUndefined();
    expect(liveThoughtId(undefined, [thought])).toBeUndefined();
});

test("a request waiting on the user comes first, in its own words", () => {
    const blocks = [tool({ status: "running" })];
    expect(line({ blocks, interactions: [{ kind: "question", id: "q", nonblocking: true } as any] })).toEqual(line({ blocks }));
    expect(line({ blocks, interactions: [{ kind: "question", id: "q" } as any] })).toMatchObject({ kind: "wait", label: "Waiting for your answer", key: "wait:q" });
    expect(line({ blocks, interactions: [{ kind: "plan", id: "p" } as any] })).toMatchObject({ label: "Waiting for plan review" });
    expect(line({ interactions: [{ kind: "permission", id: "a", title: "Bash", command: "rm -rf build\necho done" } as any] })).toMatchObject({ label: "Waiting for approval", detail: "rm -rf build", mono: true });
    // Neither a command nor a file: what its card asks, never the call as code.
    expect(line({ interactions: [{ kind: "permission", id: "a", title: "BrowserAct(click e4)", heading: 'Click button "Save"' } as any] })).toMatchObject({ detail: 'Click button "Save"', mono: false });
    expect(line({ interactions: [{ kind: "secret", id: "s", name: "GITHUB_TOKEN" } as any] })).toMatchObject({ label: "Waiting for a secret", detail: "GITHUB_TOKEN" });
    // Timed from when it was asked: a session opened 20 minutes into the wait says so, not "0s".
    expect(line({ interactions: [{ kind: "question", id: "q", since: 1234 } as any] })).toMatchObject({ since: 1234 });
});

test("a run prioritizes the first approval, then the latest running call, then the latest pending call", () => {
    const blocks = ["queued", "running", "awaiting", "running", "awaiting", "streaming"].map((status, i) => tool({ id: String(i), status }));
    for (const i of [2, 4, 3, 1, 5, 0]) {
        expect(line({ blocks })?.toolId).toBe(String(i));
        blocks[i].status = "ok";
    }
    expect(line({ blocks })?.toolId).toBeUndefined();
});

test("a file is named from the session's folder, else from ~/, else whole; the hover keeps all of it", () => {
    const where = { cwd: "/Users/me/repo", home: "/Users/me" };
    const edit = (path: string, title = `Edit(${path})`) => tool({ name: "Edit", title, input: { file_path: path } });
    expect(line({ blocks: [edit("/Users/me/repo/src/math.ts")], ...where })).toMatchObject({ label: "Editing", detail: "src/math.ts", title: "/Users/me/repo/src/math.ts" });
    expect(line({ blocks: [edit("/Users/me/notes/todo.md")], ...where })).toMatchObject({ detail: "~/notes/todo.md" });
    expect(line({ blocks: [edit("/private/tmp/x/math.ts")], ...where })).toMatchObject({ detail: "/private/tmp/x/math.ts" });
    // A folder whose name only starts the same isn't inside it; a trailing slash on the folder doesn't matter.
    expect(line({ blocks: [edit("/Users/me/repo2/a.ts")], ...where })).toMatchObject({ detail: "~/repo2/a.ts" });
    expect(linePath("/Users/me/repo/a.ts", { cwd: "/Users/me/repo/" })).toBe("a.ts");
    // What follows the path in the argument stays (a range), and an argument that isn't the call's path is left alone.
    expect(line({ blocks: [tool({ title: "Read(/Users/me/repo/a.ts:10-20)", input: { file_path: "/Users/me/repo/a.ts" } })], ...where })).toMatchObject({ detail: "a.ts:10-20" });
    expect(line({ blocks: [tool({ name: "Grep", title: "Grep(/Users/me/repo/x)", input: { pattern: "/Users/me/repo/x" } })], ...where })).toMatchObject({ detail: "/Users/me/repo/x" });
    // Waiting for approval to write a file: the same.
    expect(line({ interactions: [{ kind: "permission", id: "a", title: "Write", path: "/Users/me/repo/b.ts" } as any], ...where })).toMatchObject({ label: "Waiting for approval", detail: "b.ts" });
});

test("a call a steer's turn before shows as its row isn't named again: the line says only that it's working", () => {
    const activity = { label: "Running bun run typecheck", since: 77 };
    expect(line({ activity, rowsLive: true })).toMatchObject({ kind: "work", label: "Working", since: 77 });
    expect(line({ activity, rowsLive: true })?.detail).toBeUndefined();
    // Without such a row, the activity says itself.
    expect(line({ activity })).toMatchObject({ label: "Running bun run typecheck" });
    // What this turn does itself still says itself: its own call, a thought, a request for the user.
    expect(line({ blocks: [tool({})], activity, rowsLive: true })).toMatchObject({ kind: "tool", label: "Reading" });
    expect(line({ activity: { label: "Thinking", since: 1 }, rowsLive: true })).toMatchObject({ kind: "think", label: "Thinking" });
    expect(line({ interactions: [{ kind: "question", id: "q" } as any], rowsLive: true })).toMatchObject({ kind: "wait" });
    expect(line({ activity: { label: "Writing", since: 1 }, rowsLive: true })).toBeUndefined();
});

test("special states (a retry, a compaction, a wait on background work) say themselves over the step under way", () => {
    const blocks = [tool({})];
    expect(line({ blocks, activity: { label: "Retrying in 5s · Stop to cancel", since: 9, detail: "529 overloaded (attempt 2)" } })).toMatchObject({ kind: "special", label: "Retrying in 5s", detail: "529 overloaded (attempt 2)", since: 9 });
    // The countdown changes the label, not the state: it updates in place rather than rolling.
    expect(line({ activity: { label: "Retrying in 4s · Stop to cancel", since: 9 } })?.key).toBe(line({ activity: { label: "Retrying in 5s · Stop to cancel", since: 9 } })?.key);
    expect(line({ activity: { label: "Compacting conversation", since: 1 } })).toMatchObject({ kind: "special", label: "Compacting conversation" });
    expect(line({ activity: { label: "Waiting for background monitor: build log · Esc to stop it", since: 1 } })).toMatchObject({ kind: "bg", label: "Waiting for background", detail: "build log" });
    expect(specialActivity("Connecting MCP servers")).toBe(true);
    expect(specialActivity("Thinking")).toBe(false);
    expect(specialActivity(undefined)).toBe(false);
    expect(backgroundWait("Waiting for background command: a; background task: b · Esc to stop them")).toBe("a, b");
    expect(backgroundWait("Waiting for approval")).toBeUndefined();
});

test("the step under way: its verb and target, a command by its description, an approval first", () => {
    expect(line({ blocks: [tool({})] })).toMatchObject({ kind: "tool", label: "Reading", detail: "src/a.ts", mono: true, since: 5, toolId: "t1" });
    const cmd = tool({ id: "c", name: "Bash", title: "Bash", input: { command: "bun test ./test/a.test.ts\necho done", description: "Run the transcript tests" }, progress: "a\nb\n" });
    // Its description alone: the command beside it made a long line of code.
    expect(line({ blocks: [cmd] })).toMatchObject({ label: "Run the transcript tests" });
    expect(line({ blocks: [cmd] })?.detail).toBeUndefined();
    expect(line({ blocks: [{ ...cmd, status: "awaiting" }] })?.detail).toBe("Run the transcript tests");
    // A running command opens (on a click) to the block its row opens to: the line carries its call for that (#388).
    expect(line({ blocks: [cmd] })?.opens).toBe(cmd);
    // No native tooltip dumps the whole command, running or waiting for approval (#389).
    expect(line({ blocks: [cmd] })?.title).toBeUndefined();
    expect(line({ blocks: [{ ...cmd, status: "awaiting" }] })?.title).toBeUndefined();
    // Codex sends no description: "Running" and the command.
    expect(line({ blocks: [{ ...cmd, input: { command: "rg -n x" } }] })).toMatchObject({ label: "Running", detail: "rg -n x" });
    // Its first step only: past its cd, up to a pipe, an && or a `;`.
    const long = { command: `cd /repo && grep -n "a\\|b" src/x.ts | head -40; wc -l src/x.ts` };
    expect(line({ blocks: [{ ...cmd, input: long }] })).toMatchObject({ label: "Running", detail: 'grep -n "a\\|b" src/x.ts' });
    expect(line({ blocks: [{ ...cmd, input: long, status: "awaiting" }] })?.detail).toBe('grep -n "a\\|b" src/x.ts');
    // Only a running command opens; one still arriving says only what it is, and one waiting for approval has its card.
    expect(line({ blocks: [{ ...cmd, status: "streaming", receiving: 1200 }] })).toMatchObject({ label: "Writing command" });
    expect(line({ blocks: [{ ...cmd, status: "streaming", receiving: 1200 }] })?.meta).toBeUndefined();
    expect(line({ blocks: [{ ...cmd, status: "streaming", receiving: 1200 }] })?.opens).toBeUndefined();
    expect(line({ blocks: [{ ...cmd, status: "awaiting" }] })?.opens).toBeUndefined();
    expect(line({ blocks: [{ ...cmd, status: "queued" }] })?.opens).toBeUndefined();
    // Nor does any other call under way.
    expect(line({ blocks: [tool({})] })?.opens).toBeUndefined();
    expect(line({ blocks: [{ ...cmd, input: { command: "sleep 240" } }] })).toMatchObject({ label: "Waiting", meta: "of 4m 0s" });
    // Codex resting between checks (its clock's sleep): how long at most.
    expect(line({ blocks: [tool({ name: "Sleep", title: "Wait(10m 0s)", input: { duration_ms: 600_000 } })] })).toMatchObject({ label: "Waiting", meta: "of 10m 0s" });
    // An approval among several calls under way wins; otherwise the latest running one.
    const a = tool({ id: "a" }), b = tool({ id: "b", name: "Grep", title: "Grep(x)" }), c = tool({ id: "c", status: "queued" });
    expect(line({ blocks: [a, b, c] })).toMatchObject({ toolId: "b", label: "Searching" });
    expect(line({ blocks: [a, { ...b, status: "awaiting" }, c] })).toMatchObject({ kind: "wait", toolId: "b", label: "Waiting for approval" });
    // A new call is a new state (the line rolls); the same call, still running, isn't.
    expect(line({ blocks: [a] })?.key).not.toBe(line({ blocks: [b] })?.key);
    expect(line({ blocks: [a] })?.key).toBe(line({ blocks: [{ ...a, progress: "more" }] })?.key);
    // A background command's check says when that command started.
    expect(line({ blocks: [tool({ name: "BashOutput", title: "BashOutput", job: { label: "npm run dev", startedAt: 3 } })] })).toMatchObject({ label: "Checking output", detail: "npm run dev", jobSince: 3 });
});

test("a long call that says what it's at is that, and nothing beside it: one line, one thing going on", () => {
    const add = (o: Record<string, unknown> = {}) => tool({ name: "mcp__cavvy__server_add", title: "ServerAdd(aws-mumbai)", input: { name: "aws-mumbai", address: "ubuntu@203.0.113.7" }, ...o });
    // What it does, and to what; the call itself is handed over for its steps, which the line's own drawing reads
    // (LiveLine.tsx): read here, each of them would have this redone over the whole turn.
    const before = line({ blocks: [add()] })!;
    expect(before).toMatchObject({ kind: "tool", label: "Adding server", detail: "aws-mumbai", key: "tool:t1:running" });
    expect(stepOf(before.steps)).toBeUndefined();
    // Then each step, in the call's own words: the last line it said, without the dots of something under way.
    const at = (progress: string) => stepOf(line({ blocks: [add({ progress })] })!.steps);
    expect(at("Waiting for aws-mumbai to start\n")).toBe("Waiting for aws-mumbai to start");
    expect(at("Waiting for aws-mumbai to start\nCopying Cavvy to aws-mumbai…\n")).toBe("Copying Cavvy to aws-mumbai");
    expect(at("Copying Cavvy to aws-mumbai… 50%\n")).toBe("Copying Cavvy to aws-mumbai… 50%");
    expect(at("x\nInstalling Codex and Claude Code on aws-mumbai\n")).toBe("Installing Codex and Claude Code on aws-mumbai");
    // The line's own state doesn't change with a step: same key, so it updates in place.
    expect(line({ blocks: [add({ progress: "Waiting for aws-mumbai to start\n" })] })).toMatchObject({ label: "Adding server", key: "tool:t1:running", since: 5 });
    // A command's output isn't its status, nor a sub-agent's: neither is handed over.
    expect(line({ blocks: [tool({ name: "Bash", title: "Bash(bun test)", input: { command: "bun test" }, progress: "12 pass\n" })] })!.steps).toBeUndefined();
    expect(line({ blocks: [tool({ name: "Task", title: "Task(x)", input: { description: "x" }, progress: "reading\n" })] })!.steps).toBeUndefined();
    // Nor a call still arriving, nor once the user is asked something: that comes first.
    expect(line({ blocks: [add({ status: "streaming", progress: "x\n" })] })!.steps).toBeUndefined();
    expect(line({ blocks: [add({ progress: "Checking what's signed in on aws-mumbai\n" })], interactions: [{ kind: "signin", id: "s", name: "GitHub" } as any] })).toMatchObject({ label: "Waiting for you to sign in", detail: "GitHub" });
});

test("thinking shows the thought's latest line unless Show thinking is off; the answer streaming hides the line", () => {
    const thought = { t: "thinking", id: "th", text: "Checking what's merged.\n\n**Main** is at d55ddfac.\n", startedAt: 7 } as any;
    expect(line({ blocks: [thought], activity: { label: "Thinking", since: 1 } })).toMatchObject({ kind: "think", label: "Thinking", detail: "Main is at d55ddfac.", since: 7 });
    expect(line({ blocks: [thought], activity: { label: "Thinking", since: 1 }, showThinking: false })?.detail).toBeUndefined();
    // Updating the thought doesn't roll the line.
    expect(line({ blocks: [{ ...thought, text: "more" }], activity: { label: "Thinking", since: 1 } })?.key).toBe("think");
    // A finished thought, then the model working on: "Thinking" from the activity, no stale thought.
    expect(line({ blocks: [{ ...thought, durationMs: 900 }], activity: { label: "Thinking", since: 1 } })).toMatchObject({ kind: "think", since: 1 });
    expect(line({ blocks: [{ ...thought, durationMs: 900 }], activity: { label: "Thinking", since: 1 } })?.detail).toBeUndefined();
    expect(line({ blocks: [{ t: "text", id: "x", text: "Hello" } as any], activity: { label: "Writing", since: 1 } })).toBeUndefined();
    expect(line({ blocks: [{ t: "shell", id: "s", command: "ls", output: "", running: true } as any] })).toBeUndefined();
    expect(line({})).toMatchObject({ kind: "work", label: "Working" });
    expect(line({ activity: { label: "Getting /review", since: 2 } })).toMatchObject({ kind: "work", label: "Getting /review", since: 2 });
});

test("a steer keeps the turns it ended open until the chain's last turn ends", () => {
    const t = (id: string, status: string, steered = false) => ({ id, status, prompt: { text: id, ...(steered ? { steered: true } : {}) } }) as any;
    // A steer drained: the first turn ended, the steered one runs.
    expect([...heldTurns([t("a", "done"), t("b", "running", true)])]).toEqual(["a"]);
    // Steered twice: both earlier turns wait for the last.
    expect([...heldTurns([t("a", "done"), t("b", "done", true), t("c", "running", true)])].sort()).toEqual(["a", "b"]);
    // The chain over (stopped, or done): nothing held, all of them fold.
    expect([...heldTurns([t("a", "done"), t("b", "done", true), t("c", "aborted", true)])]).toEqual([]);
    // A queued message's turn, or a new prompt, isn't a steer: the turn before folds when it ends.
    expect([...heldTurns([t("a", "done"), t("b", "running")])]).toEqual([]);
    // Only the chain into the running turn is held, not an older one.
    expect([...heldTurns([t("a", "done"), t("b", "done", true), t("c", "done"), t("d", "running", true)])]).toEqual(["c"]);
});

test("a folded turn says how long it worked, never 0s", () => {
    expect(workedLabel(1000, 1341)).toBe("Worked briefly");
    expect(workedLabel(1000, 2000)).toBe("Worked for 1s");
    expect(workedLabel(0, 125_000)).toBe("Worked for 2m 5s");
    expect(workedLabel(undefined, 5)).toBeUndefined();
});

test("a done turn folds its steps and what was said between them; the reply, the last thing said, and notices stay (#347)", () => {
    const steps = { kind: "activity" as const };
    const said = (text: string) => ({ kind: "block" as const, block: { t: "text", text } });
    const block = (t: string) => ({ kind: "block" as const, block: { t, text: t } });
    /** What stays in sight once the turn folds: the reply and notices (work and interim text go into "Worked for"). */
    const shown = (items: any[]) =>
        workSegments(items)
            .filter((s) => s.kind === "item" && !s.interim)
            .map((s) => (s as { item: { block: { text: string } } }).item.block.text);
    // A Claude Code turn: narration between its steps, then the conclusion.
    expect(shown([said("Now the edits."), steps, said("Both pass."), steps, said("Confirmed."), steps, said("All merged.")])).toEqual(["All merged."]);
    // No steps: nothing folds, all of it is the reply.
    expect(shown([said("Hello."), said("More.")])).toEqual(["Hello.", "More."]);
    expect(workSegments([said("Hello.")]).some((s) => s.kind === "work")).toBe(false);
    // Ended on a step (a background wait, a stop): the last thing it said stays, a question too.
    expect(shown([said("Looking."), steps, said("Should I merge it?"), steps])).toEqual(["Should I merge it?"]);
    expect(shown([steps])).toEqual([]);
    // A blank block after the last step (a CLI's stray newlines) isn't the reply: what was said before it is.
    expect(shown([said("Please review these changes."), steps, said("\n\n")])).toEqual(["Please review these changes.", "\n\n"]);
    expect(shown([said("Looking."), steps, said("Done."), steps, said("  ")])).toEqual(["Done.", "  "]);
    // A notice (an error) between steps never folds away.
    expect(shown([steps, block("notice"), steps, said("Done.")])).toEqual(["notice", "Done."]);
    // Thinking is work: what was said before a last thought is on the way.
    expect(shown([steps, said("Checking once more."), block("thinking"), said("Done.")])).toEqual(["Done."]);
    // Consecutive steps are one run of work.
    expect(workSegments([steps, block("thinking"), steps, said("Done.")]).map((s) => s.kind)).toEqual(["work", "item"]);
    // A plan's card isn't work: it stays in its turn, between the work before and after it.
    const plan = { kind: "activity" as const, card: "plan" };
    expect(workSegments([steps, plan, steps, said("Done.")]).map((s) => s.kind)).toEqual(["work", "item", "work", "item"]);
    // Done, the card stays with the reply; what was said before it is on the way, as before a step.
    const kept = (items: any[]) => workSegments(items).filter((s) => s.kind === "item" && !s.interim).map((s) => (s as { item: any }).item);
    expect(kept([said("Looking."), steps, said("Here's the plan."), plan, steps, said("Started.")])).toEqual([plan, said("Started.")]);
    // A compaction during the work (the CLI's, or Cavvy's own) folds with it, in its place, as a wake that joined it
    // does; one after the reply, or with no steps, stays where it happened.
    const cliCompacted = { kind: "block" as const, block: { t: "notice", text: "compacted", compacted: true } };
    const wake = { kind: "block" as const, block: { t: "notice", text: "PR #3: checks failed", wake: true } };
    expect(shown([steps, cliCompacted, steps, said("Done.")])).toEqual(["Done."]);
    expect(shown([cliCompacted, steps, said("Done.")])).toEqual(["Done."]);
    expect(shown([steps, block("compact"), steps, said("Done.")])).toEqual(["Done."]);
    expect(shown([steps, cliCompacted, said("Done.")])).toEqual(["Done."]);
    expect(shown([steps, wake, steps, said("Done.")])).toEqual(["Done."]);
    expect(workSegments([steps, cliCompacted, steps]).map((s) => s.kind)).toEqual(["work", "item", "work"]);
    expect(shown([steps, said("Done."), cliCompacted])).toEqual(["Done.", "compacted"]);
    expect(shown([steps, cliCompacted])).toEqual(["compacted"]);
    expect(shown([cliCompacted, said("Compacted.")])).toEqual(["compacted", "Compacted."]);
});

test("a glide starts where the content was drawn, continues a running one, and never covers more than 240px", () => {
    expect(glideFrom(30)).toBe(30);
    expect(glideFrom(30, 50)).toBe(80);
    expect(glideFrom(-20)).toBe(-20);
    expect(glideFrom(1000)).toBe(GLIDE_MAX);
    expect(glideFrom(-1000)).toBe(-GLIDE_MAX);
    expect(glideFrom(0.4)).toBeUndefined();
    expect(glideFrom(10, -10)).toBeUndefined();
});

test("a command's output lines: failures red, passes green", () => {
    expect(lineTone("error TS2322: Type 'string'")).toBe("er");
    expect(lineTone("✓ user bubble hugs short text [3ms]")).toBe("ok");
    expect(lineTone(" 14 pass   0 fail")).toBe("ok");
    expect(lineTone(" 13 pass   1 fail")).toBe("er");
    expect(lineTone("FAIL test/a.test.ts")).toBe("er");
    expect(lineTone("failover configured")).toBeUndefined();
    expect(lineTone("no errors found")).toBeUndefined();
    expect(lineTone("bun test v1.3.2")).toBeUndefined();
});

test("a live line state dwells long enough to read before the line moves on", () => {
    expect(dwellLeft(undefined, 5000)).toBe(0);
    expect(dwellLeft(1000, 1100)).toBe(DWELL_MS - 100);
    expect(dwellLeft(1000, 1000 + DWELL_MS + 1)).toBe(0);
    expect(DWELL_MS).toBeGreaterThanOrEqual(250);
    expect(DWELL_MS).toBeLessThanOrEqual(400);
    // What needs the user, and a retry or a stop, doesn't wait; progress does.
    expect(urgent(line({ interactions: [{ kind: "permission", id: "a", title: "Bash", command: "rm x" } as any] }))).toBe(true);
    expect(urgent(line({ blocks: [tool({ status: "awaiting" })] }))).toBe(true);
    expect(urgent(line({ activity: { label: "Interrupting", since: 1 } }))).toBe(true);
    expect(urgent(line({ activity: { label: "Retrying in 5s · Stop to cancel", since: 1 } }))).toBe(true);
    expect(urgent(line({ blocks: [tool({})] }))).toBe(false);
    expect(urgent(line({ activity: { label: "Thinking", since: 1 } }))).toBe(false);
    expect(urgent(undefined)).toBe(false);
});

test("a fold's glide may cover more than growth's, up to what it's given", () => {
    expect(glideFrom(-467)).toBe(-GLIDE_MAX);
    expect(glideFrom(-467, 0, 900)).toBe(-467);
    expect(glideFrom(-2000, 0, 900)).toBe(-900);
});
