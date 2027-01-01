// The tools of a session that's part of orchestrated work (src/agent/orchestrate.ts):
// the lead plans and hands the whole in, a worker hands its task in, a
// checker says whether what was done is what was asked. Each session gets its
// own role's tools and no other session gets any, so they cost nothing
// elsewhere. Cavvy's own models call them by these names; the agent CLIs get
// the same through Cavvy's MCP server (session-tools.ts serves them).

import { EFFORT_LEVELS } from "../config/settings";
import type { PlannedTask, Role } from "../agent/orchestrate";
import type { Tool, ToolResult } from "./types";

export type Answer = { text: string; error?: boolean };

/** What the tools do, for the session they're called in (src/server/orchestrator.ts). */
export interface OrchestrateHost {
    readonly role: Role;
    plan(tasks: PlannedTask[], cancel: string[]): Promise<Answer>;
    status(task?: string): Promise<Answer>;
    finishWork(o: { summary: string; left: string[]; stuck?: string; pull?: { title: string; body: string }; noPull?: string }): Promise<Answer>;
    finishTask(o: { report: string; blocked?: string }): Promise<Answer>;
    verdict(o: { pass: boolean; findings: string }): Promise<Answer>;
}

const result = (a: Answer): ToolResult => ({ content: a.text, ...(a.error ? { isError: true } : {}) });
const NOT_HERE: ToolResult = { content: "This session isn't part of orchestrated work.", isError: true };
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" || typeof x === "number").map((x) => String(x).trim()).filter(Boolean) : []);

const meta = { category: "meta" as const, readOnly: true };

export const PlanTasksTool: Tool<{ tasks?: PlannedTask[]; cancel?: string[] }> = {
    name: "PlanTasks",
    ...meta,
    description: `Add tasks to the plan, change them, or cancel them. Cavvy starts an agent for each task as soon as the ones it needs are merged, a few at a time, has its work checked by another agent, and merges it into your branch. You hear when one is merged or fails.
- One task is one agent's work, ending in commits that can be checked by themselves. Two tasks at once shouldn't change the same files: make one need the other, or split them along other lines.
- brief is all its agent knows: it hasn't seen this conversation or the other tasks. Say what to build, where (files, functions), the decisions you've made that it has to follow, and what's out of scope.
- done_when is what the checker tests it by: commands that pass, behaviour that can be seen. Only commands you've seen run here: one that isn't installed can't pass.
- With the id of a task that's there, changes it: a working one's agent is told, one that failed starts over with a new agent. Only what you give changes.`,
    parameters: {
        type: "object",
        properties: {
            tasks: {
                type: "array",
                items: {
                    type: "object",
                    properties: {
                        id: { type: "string", description: "A task that's there, to change it. Left out: a new one, numbered on from the last." },
                        title: { type: "string", description: "A few words (at most 80 characters)." },
                        brief: { type: "string", description: "The task, for an agent that knows nothing else." },
                        done_when: { type: "string", description: "What has to hold for it to be done." },
                        needs: { type: "array", items: { type: "string" }, description: "Ids of the tasks that have to be merged before it starts." },
                        model: { type: "string", description: "provider:model for its agent. Default: yours." },
                        effort: { type: "string", enum: EFFORT_LEVELS, description: "Its reasoning effort. Default: yours." },
                        machine: { type: "string", description: "Only when it can't be done on just any of the machines agents run on (a Mac for an iOS build, this one for something only installed here): the server's name, or \"here\". Left out, Cavvy picks the one with the most room. \"any\" takes it back." },
                    },
                },
            },
            cancel: { type: "array", items: { type: "string" }, description: "Ids of tasks to take out. An agent working on one is stopped." },
        },
    },
    title: (i) => {
        const n = Array.isArray(i.tasks) ? i.tasks.length : 0;
        const c = Array.isArray(i.cancel) ? i.cancel.length : 0;
        return `PlanTasks(${[n ? `${n} task${n === 1 ? "" : "s"}` : "", c ? `cancel ${c}` : ""].filter(Boolean).join(", ")})`;
    },
    run: async (i, ctx) => {
        const host = ctx.state.orchestrate;
        if (host?.role !== "lead") return NOT_HERE;
        const tasks = Array.isArray(i.tasks) ? i.tasks.filter((t) => t && typeof t === "object") : [];
        const cancel = list(i.cancel);
        if (!tasks.length && !cancel.length) return { content: "Give tasks, cancel, or both.", isError: true };
        return result(await host.plan(tasks, cancel));
    },
};

export const WorkStatusTool: Tool<{ task?: string }> = {
    name: "WorkStatus",
    ...meta,
    description: "How the plan stands: each task's state, and what each running agent is doing. With a task's id: all of that task, its agent's report and the last check's findings. You hear of news by yourself, so don't call this to wait.",
    parameters: { type: "object", properties: { task: { type: "string", description: "A task's id." } } },
    title: (i) => `WorkStatus(${text(i.task)})`,
    run: async (i, ctx) => {
        const host = ctx.state.orchestrate;
        return host?.role === "lead" ? result(await host.status(text(i.task) || undefined)) : NOT_HERE;
    },
};

export const FinishWorkTool: Tool<{ summary: string; left_for_user?: string[]; needs_user?: string; pull_request?: { title?: unknown; body?: unknown }; no_pull_request?: string }> = {
    name: "FinishWork",
    ...meta,
    description: `Hand the whole work in, once every task is merged or cancelled and you've seen the result work yourself. A checker who hasn't seen any of this compares the branch with the user's own words; you hear what it finds, and put it right until it passes: nothing is finished before. Once it passes, Cavvy pushes the branch and opens the pull request.`,
    parameters: {
        type: "object",
        properties: {
            summary: { type: "string", description: "What was built and how you know it works: the commands you ran and what they said. The checker reads it." },
            left_for_user: { type: "array", items: { type: "string" }, description: "What only the user can do or decide, and decisions you made for them that they may want otherwise. One thing each." },
            pull_request: {
                type: "object",
                properties: { title: { type: "string", description: "At most 250 characters." }, body: { type: "string", description: "In Markdown, at most 16,000 characters." } },
                required: ["title", "body"],
                description: "Its title and description, as the repository's instructions and template want them: what changed for its users, why, and how it was tested.",
            },
            no_pull_request: { type: "string", description: "Instead, only when the user's own words say not to push or open one: those words." },
            needs_user: { type: "string", description: "Instead, only when nothing more can be done without the user and you've tried the other ways: what they have to do or decide, in one sentence of at most 200 characters. Never for a choice between ways to go on, or a tool that's missing where another does the same: choose, go on, and say so in the summary. The work pauses until they write." },
        },
        required: ["summary"],
    },
    title: () => "FinishWork()",
    run: async (i, ctx) => {
        const host = ctx.state.orchestrate;
        if (host?.role !== "lead") return NOT_HERE;
        if (!text(i.summary)) return { content: "summary is empty: say what was built and how you know it works.", isError: true };
        const pull = { title: text(i.pull_request?.title), body: text(i.pull_request?.body) };
        return result(
            await host.finishWork({
                summary: text(i.summary),
                left: list(i.left_for_user),
                ...(text(i.needs_user) ? { stuck: text(i.needs_user) } : {}),
                ...(pull.title ? { pull } : {}),
                ...(text(i.no_pull_request) ? { noPull: text(i.no_pull_request) } : {}),
            }),
        );
    },
};

export const FinishTaskTool: Tool<{ report: string; blocked?: string }> = {
    name: "FinishTask",
    ...meta,
    description: "Hand your task in, with everything committed. Another agent checks your last commit against the task; you hear what it finds. This is the only way the task ends: a reply alone hands nothing in.",
    parameters: {
        type: "object",
        properties: {
            report: { type: "string", description: "What you changed and why, the checks you ran and what they said, anything you decided, and anything that isn't done. The lead and the checker read it; they haven't seen your conversation." },
            blocked: { type: "string", description: "Only when you can't do the task: what stands in the way, and what you tried. It goes back to the lead then." },
        },
        required: ["report"],
    },
    title: () => "FinishTask()",
    run: async (i, ctx) => {
        const host = ctx.state.orchestrate;
        if (host?.role !== "worker") return NOT_HERE;
        if (!text(i.report)) return { content: "report is empty: say what you changed and which checks passed.", isError: true };
        return result(await host.finishTask({ report: text(i.report), ...(text(i.blocked) ? { blocked: text(i.blocked) } : {}) }));
    },
};

export const GiveVerdictTool: Tool<{ pass: boolean; findings: string }> = {
    name: "GiveVerdict",
    ...meta,
    description: "Your verdict, once. pass only if you saw everything asked for hold.",
    parameters: {
        type: "object",
        properties: {
            pass: { type: "boolean", description: "true: everything asked for is there and works. false: something isn't, or you couldn't establish that it is." },
            findings: { type: "string", description: "What you ran and saw. For false: each problem, with the file and line or the command and its output, and what was asked for. Only what has to change; leave matters of taste out." },
        },
        required: ["pass", "findings"],
    },
    title: (i) => `GiveVerdict(${i.pass === true ? "pass" : "problems"})`,
    run: async (i, ctx) => {
        const host = ctx.state.orchestrate;
        if (host?.role !== "checker") return NOT_HERE;
        if (typeof i.pass !== "boolean" || !text(i.findings)) return { content: "Give pass (true or false) and findings: what you ran and what you saw.", isError: true };
        return result(await host.verdict({ pass: i.pass, findings: text(i.findings) }));
    },
};

const BY_ROLE: Record<Role, Tool<any>[]> = { lead: [PlanTasksTool, WorkStatusTool, FinishWorkTool], worker: [FinishTaskTool], checker: [GiveVerdictTool] };
export const orchestrateTools = (role: Role | undefined): Tool<any>[] => (role ? BY_ROLE[role] : []);
export const ORCHESTRATE_TOOLS: Tool<any>[] = Object.values(BY_ROLE).flat();

/** As the agent CLIs know them. */
export const ORCHESTRATE_SERVED: Record<string, Tool<any>> = { plan_tasks: PlanTasksTool, work_status: WorkStatusTool, finish_work: FinishWorkTool, finish_task: FinishTaskTool, give_verdict: GiveVerdictTool };

/** Cavvy's names for these tools in `text`, as the served ones. */
export function servedOrchestrate(s: string): string {
    return Object.entries(ORCHESTRATE_SERVED).reduce((out, [name, tool]) => out.replaceAll(tool.name, name), s);
}

// ---------------------------------------------------------------------------
// What each role is told for as long as its session lasts

const ALONE = `Nobody is watching this session, and the user doesn't expect to be asked anything: what you'd ask, decide yourself and say so in what you hand in. An action that needs their yes is refused at once. Then find a safer way to what you need, or do without it and say what's missing; don't get the same result by going around the refusal.

A tool that isn't on this machine is no reason to stop, or to hand the work back: use what's there that does the same (another runtime, another test runner), and say what you used instead.

Don't push, open pull requests, publish, deploy, or write anywhere outside this repository, unless the user's own words ask for it. Otherwise follow the repository's instructions for agents (AGENTS.md, CLAUDE.md), commit messages included.`;

const LEAD = `# Leading this work

The user gave you one piece of work and has gone. You lead it: you plan, agents do the tasks, other agents check them, and Cavvy runs all of that. Your session is in a worktree of the work's own, on its branch; finished tasks are merged there.

1. Find out what you need to plan well: read the repository and its instructions, and see how it's built and tested. For anything large, write down first what the user will see in each case, failures included, and what must never happen, in a file you commit, so every agent works to the same thing.
2. Plan with PlanTasks. Start with what settles the most (the risky part, the shared interfaces), and plan the later parts once you know more. Small work is one or two tasks.
3. End your turn. You're told when a task is merged or fails, and go on from there. Don't wait, poll, or start agents or sessions of your own for the work.
4. When a task is merged, look at the result with the others in mind, and change the plan where it was wrong. When one fails, find out why before you plan it again.
5. When every task is in, run the whole thing yourself as the user would. Plan tasks for what's wrong. Then FinishWork, with the pull request's title and description: Cavvy pushes the branch and opens it once the last check passes, so you don't.

Each agent works in a folder of its own, on no branch: that's meant to be so. Cavvy merges the commit that passed its check, so never ask an agent to put anything on your branch, and don't bring its commits over yourself. In done_when, say what has to hold and leave out what doesn't matter: a check fails on what isn't met.

Leave the building to tasks: merges go into your folder, and your own uncommitted changes would stop them. Commit what you write there at once.

Do all of what was asked. If part of it turns out to be much bigger than it sounded, plan it all the same; leaving something out is the user's decision, not yours. Say plainly what isn't done.

The user may write to you meanwhile. Answer, and change the plan if they ask for something else, while the whole is being checked too: every check goes by what they wrote last.

${ALONE}`;

const WORKER = `# Your task in a larger work

You're one of several agents on one piece of work. Your task is in your first message, from the agent that leads it. You work in a worktree of your own, which starts on no branch (a detached HEAD): commit there. Cavvy merges your commit from there, so leave every branch alone, the work's own too, whatever your task says of it. The others can't see your work until it's merged, nor you theirs.

- Do the task, all of it and nothing beside it. What you find wrong elsewhere goes in your report.
- Run the checks that show it works, and look at the result as its user would where there's something to look at.
- Commit everything, then hand it in with FinishTask. Another agent checks it and you hear of any problems: fix them, commit, and hand it in again.
- Don't start sessions or message other ones.

${ALONE}`;

const CHECKER = `# Checking someone else's work

You check whether what was done is what was asked. You haven't seen how it was made, and its author's report is a claim, not evidence.

- Compare the change with each thing that was asked for. Run it: the tests, the build, the program itself, the cases that were asked for and the ones likely to break.
- Look for what's missing as much as for what's wrong: stubs, TODOs, tests that test nothing or were changed to pass, failures swallowed, a part quietly left out.
- Fail it for what makes it wrong for the user, or leaves out something that was asked for. What's a matter of taste, or an edge nobody asked about and that does no harm, goes in your findings with a pass.
- A task's work is a commit on no branch (a detached HEAD): that's how it's meant to be.
- Change nothing that's tracked by Git, and commit nothing. You say what's wrong; its author fixes it.
- Something you couldn't run isn't a pass. If this machine doesn't have what it's run with, use what does the same and judge by that: the missing tool isn't the work's fault, so don't fail it for that, and say in your findings what you used.
- End with GiveVerdict. A reply alone isn't a verdict.

${ALONE}`;

/** `served`: for an agent CLI, which knows the tools by their served names. */
export function roleInstructions(role: Role, served: boolean): string {
    const s = role === "lead" ? LEAD : role === "worker" ? WORKER : CHECKER;
    return served ? servedOrchestrate(s) : s;
}
