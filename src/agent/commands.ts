// Commands the server itself understands and the terminal also offers (except /btw).
// The same descriptions and attachment rules drive discovery and dispatch.
export interface SessionCommand {
    name: string;
    description: string;
    args?: string;
    noAttachments?: boolean;
}

export const sessionCommands = {
    compact: { name: "compact", description: "Summarize the conversation to free up context", args: "[instructions]", noAttachments: true },
    init: { name: "init", description: "Create a CAVVY.md with notes about this codebase" },
    review: { name: "review", description: "Review the current changes (or a PR number) for bugs", args: "[pr|focus]" },
    goal: { name: "goal", description: "Keep working until a condition holds (/goal clear stops)", args: "[condition]" },
    orchestrate: { name: "orchestrate", description: "Give this to a team of agents that builds, checks and opens the pull request by itself", args: "<what to build>" },
    trust: { name: "trust", description: "Trust this folder yourself (MCP approvals, diagnostics after edits)", noAttachments: true },
    btw: { name: "btw", description: "Ask about this session in a side chat, without adding to it", args: "<question>", noAttachments: true },
    loop: { name: "loop", description: "Run a prompt now and then every interval (default 10m); /loop stop stops it", args: "[interval] <prompt>", noAttachments: true },
    schedules: { name: "schedules", description: "This session's schedules (pause, run or delete them above the message box)", args: "[pause|resume|delete|run <id>]", noAttachments: true },
} as const satisfies Record<string, SessionCommand>;

export function sessionCommand(name: string): SessionCommand | undefined {
    return Object.hasOwn(sessionCommands, name) ? sessionCommands[name as keyof typeof sessionCommands] : undefined;
}

export const INIT_PROMPT = `Please analyze this codebase and create a CAVVY.md file at the repository root. It will be loaded into your context in future sessions in this repository.

What to include:
1. Commands that are commonly used: how to build, lint, run the tests, and run a single test.
2. High-level architecture and code structure: the "big picture" that takes reading several files to understand.

Guidelines:
- If a CAVVY.md, CLAUDE.md or AGENTS.md already exists, suggest improvements to it instead of starting over.
- Don't repeat yourself, and don't include obvious instructions ("write clean code", "handle errors") or generic advice.
- Don't list every file or component; those are easy to discover.
- Include important parts of the README, and of any Cursor rules (.cursor/rules/, .cursorrules) or Copilot rules (.github/copilot-instructions.md).
- Don't make up information that isn't backed by the files you read.
- Start the file with a one-line title and a short note that this file guides coding agents working in this repository.`;

export function reviewPrompt(args: string): string {
    if (/^#?\d+$/.test(args.trim())) {
        const n = args.trim().replace("#", "");
        return `Review pull request #${n}. Use \`gh pr view ${n}\` and \`gh pr diff ${n}\` to read it. Look for bugs, security problems, missing error handling, behavior changes the description doesn't mention, and missing tests. For each finding give the file and line, why it's a problem, and a concrete fix. Verify each finding against the code before reporting it; leave out style nits. Do not modify any files.`;
    }
    return `Review the changes in this repository${args ? ` (focus: ${args})` : ""}. Start with \`git status\`, \`git diff\` and \`git diff --staged\`; if the working tree is clean, review the current branch against its base (\`git log --oneline main..HEAD\`, \`git diff main...HEAD\`, adapting the base branch name). Look for bugs, regressions, security problems, missing error handling, and missing tests. For each finding give the file and line, why it's a problem, and a concrete fix. Verify each finding against the code before reporting it; leave out style nits. Do not modify any files.`;
}
