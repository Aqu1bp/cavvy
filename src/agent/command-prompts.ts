// What /init and /review ask the agent for, in both apps.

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
