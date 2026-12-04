// A fake OpenAI-compatible model server for developing and testing the GUI
// without API keys. It streams Chat Completions SSE like a real provider,
// and picks a script from keywords in the prompt:
//
//   "sso" / "demo"   explore, read, edit (asks permission), run tests, summarize
//   "diagnostics"    an edit with a type error, then its fix (shows the language server's report)
//   "question"       asks a multiple-choice question
//   "mcpform" / "mcpsample" / "mcpresources"   an MCP server named "docs" asks for a form, for sampling; its resources
//   "plan"           presents a plan for approval
//   "suggestdemo"    suggests an unrelated task to the user (SuggestTask), then carries on; "suggestdemo twice", two of them
//   "todo"           keeps a todo list while working
//   "slow"           streams a long answer slowly
//   "streamdemo"     a long markdown reply (headings, lists, code, a table) at a model's pace: uneven chunks, uneven gaps
//   "perfbig K"      a command printing K KB, then a line (desktop-electron/bench-heavy.ts)
//   "perfreply B D M" a long reply of every kind of block, B bytes, D bytes every M ms (desktop-electron/bench-reply.ts);
//                    "perfreply B D M code", one long code block; "... list", one long list; "... table", one long table
//   "fastdemo N"     a turn of quick steps and a long markdown reply at N tokens a second ("fastdemo burst": a paragraph at a
//                    time; "fastdemo N short": a two-line reply)
//   "agents"         hands two reviews to sub-agents on other models (Task), then sums up
//   "note"           a sub-agent that writes a file (asks permission in Manual mode)
//   "writenote"      writes SIDE-NOTE.md itself (asks permission in Manual mode)
//   "background"     a sub-agent in the background (Task run_in_background), and a turn that goes on meanwhile
//   "first message"  says what the user's first message was, and how many they've sent
//   "pause"          a short answer after a moment's wait (time to queue a message meanwhile)
//   "finishat T"     a short answer when the clock reaches T (ms since the epoch): sessions finishing at once
//   "reject400"      the request is refused (HTTP 400, as for a bad request)
//   "hangforever"    nothing is ever sent back (until the request is cancelled)
//   "emptyreply"     a response with no text and no tool calls
//   "untitled"       the request for the session's title is refused (HTTP 400); so is Regenerate title's, once it's in the conversation
//   "stubborn"       runs a command that ignores being told to stop (SIGTERM)
//   "tooldemo"       a turn whose calls arrive slowly (a 4k-character Write, an Edit), between thoughts and a command:
//                    the states a call goes through, and the moves between them
//   "livecmd"        runs a command that prints a line every half second for 6s (the live line opens to it)
//   "readimage P"    reads the image at path P (its row shows what the model looked at), then describes it; "... with ls"
//                    lists the folder in the same step
//   "cmdrows"        commands as rows: a passing test run, one without a description, a heredoc, a failure, one in the background
//   "waitcheck"      starts a background command, then waits and checks it in one response
//   "use the x skill" loads skill x (Skill tool), then quotes the start of its instructions
//   "schedule"       schedules the test suite for weekday mornings (CronCreate)
//   "goaldemo"       runs the tests (for /goal); the goal check answers "not met" on its first check and
//                    "met" after, or "impossible" when the goal says so
//   "ship"           commits, opens a pull request and watches it (GitCommit, CreatePullRequest)
//   (a wake)         answers a watched pull request's news: failed checks, comments, passing checks
//   "handoff"        finds another session of this project (ListSessions) and asks it to run the tests (SendToSession);
//                    "handoff long" sends a 24-line message
//   "spinoff"        starts a new session to write a README section (StartSession)
//   "suggestbug"     comes across an unrelated bug while it works and suggests it as a task (SuggestTask), then carries on
//   (a message)      answers a message from another session's agent
//   "monitor"        watches a build log with Monitor; its lines wake the agent later
//   "jsonfail"       a command that works, and one that fails after printing JSON (its last line is "}")
//   "repeats"        reads the same file three times in a row (one row, counted), then lists files
//   "browser"        opens the demo site (or the address in the prompt) in the browser, clicks its first button, takes a
//                    screenshot, and shows it in its reply
//   "macapps"        asks for TextEdit, opens it, types into a new document and takes a screenshot ("macapps terminal": asks
//                    for Terminal, which is refused; "macapps long": types for several seconds)
//   "simulator"      starts an iOS simulator, opens Settings by its ref, scrolls, takes a screenshot and shows it in
//                    its reply (needs a Mac with Xcode)
//   anything else    a short markdown answer
//
//   bun scripts/mock-llm.ts [--port 4010] [--delay 12]
//
// Register it as a provider (no key needed) in ~/.cavvy/providers.json:
//   { "custom": [{ "id": "mock", "name": "Mock", "baseUrl": "http://127.0.0.1:4010/v1", "requiresKey": false }] }

import { appendFileSync } from "fs";

type Json = Record<string, any>;

interface Step {
    reasoning?: string;
    text?: string;
    /** Stream the text the way a model does: a few characters to a few words at a time, at uneven gaps (same every run). */
    paced?: boolean;
    /** Stream reasoning and text at this many tokens a second (about 4 characters each), or "burst": a paragraph at a time. */
    rate?: number | "burst" | { bytes: number; ms: number };
    calls?: { name: string; args: Json }[];
    /** Stream each call's arguments at this many ms per 40 characters, as a model writing a big file does. */
    argsMs?: number;
}

export interface MockOptions {
    port?: number;
    /** The address the "browser" script opens when the prompt names none (scripts/demo-site.ts). */
    site?: string;
    /** Milliseconds between streamed chunks. */
    delayMs?: number;
    /** A file each request's body is added to, a line each: what the model was sent, to read while trying the GUI. */
    dumpTo?: string;
}

const MODELS = [
    { id: "mock-opus", name: "Mock Opus", context_length: 200_000 },
    { id: "mock-sonnet", name: "Mock Sonnet", context_length: 200_000 },
    { id: "mock-haiku", name: "Mock Haiku", context_length: 128_000 },
];

const SUMMARY = `Enterprise admins can now configure **SAML single sign-on** from organization settings, and members can sign in through their identity provider.

### What changed
- \`src/auth/sso.ts\` — new \`SamlProvider\` that validates assertions and maps attributes to users
- \`src/auth/index.ts\` — registers the SSO strategy next to email login
- \`src/settings/org.ts\` — \`requireSso\` flag, only enforceable once the connection is verified

| Check | Result |
| --- | --- |
| Unit tests | passing |
| Email login | unchanged |

\`\`\`ts
export function requireSso(org: Org): boolean {
    return org.sso?.verified === true && org.sso.enforced;
}
\`\`\`

Existing email login keeps working for everyone, and admins keep a recovery path even when SSO is enforced.`;

const AUTH_REPORT = `Sign-in strategies are registered in one list:

- \`src/auth/index.ts\` exports \`strategies\`, currently \`[emailStrategy]\`
- \`src/auth/email.ts\` implements \`Strategy\` from \`src/auth/types.ts\`
- \`loadSamlConfig()\` already reads \`SAML_ENTRY\`, so an SSO strategy can be appended to \`strategies\` without other changes.`;

const TESTS_REPORT = `Only email sign-in is tested (\`test/auth.test.ts\`, one case). Missing:

1. A rejected password (\`authenticate\` returning \`null\`)
2. The order of \`strategies\`
3. Anything for SSO: assertion checks and the \`requireSso\` gate`;

/** Where the "browser" script goes when the prompt doesn't say. */
let demoSite: string | undefined;

function scenario(prompt: string, toolRounds: number, lastResult: string): Step | undefined {
    const p = prompt.toLowerCase();
    // A turn of a long, realistic session (scripts/perf-seed.ts): looks around, writes a file, then a long answer.
    if (/\bperfturn\b/.test(p)) {
        const n = Number(/perfturn (\d+)/.exec(p)?.[1] ?? 0);
        const body = Array.from({ length: 40 }, (_, i) => `export function step${n}_${i}(x: number): number {\n    return x * ${i + 1} + ${n};\n}\n`).join("\n");
        const steps: Step[] = [
            {
                reasoning: `Turn ${n}: find where this lives before changing it. `.repeat(8),
                text: `I'll look around first (turn ${n}).`,
                calls: [
                    { name: "Glob", args: { pattern: "src/**/*.ts" } },
                    { name: "Read", args: { file_path: "src/auth/index.ts" } },
                    { name: "Grep", args: { pattern: "strategy", path: "src" } },
                ],
            },
            {
                text: "Now the change, and a quick check.",
                calls: [
                    { name: "Write", args: { file_path: `src/perf/module${n % 12}.ts`, content: `// turn ${n}\n${body}` } },
                    { name: "Bash", args: { command: `ls src && echo turn ${n}`, description: "List the sources" } },
                ],
            },
            { text: `${STREAM_DEMO}\n\n${SUMMARY}\n\nTurn ${n} is done.` },
        ];
        return steps[toolRounds];
    }
    // A turn that changes hundreds of files at once (scripts/perf-seed.ts): the "322 changed files" card.
    if (/\bbulkchange\b/.test(p)) {
        const steps: Step[] = [
            {
                text: "Generating the client for every endpoint.",
                calls: [{ name: "Bash", args: { command: `mkdir -p gen && for i in $(seq 1 322); do seq 1 168 | sed "s/.*/export const x$i""n& = 1;/" > gen/endpoint$i.ts; done && echo done`, description: "Generate the endpoint clients" } }],
            },
            { text: "Generated **322** endpoint clients under `gen/`." },
        ];
        return steps[toolRounds];
    }
    // A command that works, then one that fails after printing a file ending in "}": no line under its row says why.
    if (/\bjsonfail\b/.test(p)) {
        if (toolRounds === 0)
            return {
                text: "I'll explore the repo with a batch of read-only calls.",
                calls: [
                    { name: "Bash", args: { command: "git log --oneline -n 5; echo; git branch -a", description: "Show recent commits and branches" } },
                    { name: "Bash", args: { command: `printf '{\\n  "name": "acme-platform"\\n}\\n'; false`, description: "Show top-level directory and package manifest" } },
                ],
            };
        return { text: "That's the layout." };
    }
    // The same call three times in a row, then a different one: one row, counted ×3.
    if (/\brepeats\b/.test(p)) {
        const read = { name: "Read", args: { file_path: "README.md" } };
        if (toolRounds === 0) return { text: "Reading the README.", calls: [read, read, read, { name: "Glob", args: { pattern: "src/**/*.ts" } }] };
        return { text: "The README covers setup; nothing's missing." };
    }
    if (/\bbrowser\b/.test(p)) {
        const url = /https?:\/\/\S+/.exec(prompt)?.[0] ?? demoSite ?? "http://localhost:3000/";
        if (toolRounds === 0) return { text: "I'll open the app in the browser and look at it.", calls: [{ name: "BrowserNavigate", args: { url } }] };
        if (toolRounds === 1) {
            const button = /button "([^"]+)" \[(e\d+)\]/.exec(lastResult);
            if (!button) return { text: `I couldn't open the page: ${lastResult.split("\n")[0]}` };
            return { text: `The page is up. I'll try its "${button[1]}" button.`, calls: [{ name: "BrowserAct", args: { action: "click", ref: button[2] } }] };
        }
        if (toolRounds === 2) return { text: "It works. A screenshot, to show you how it looks now.", calls: [{ name: "BrowserScreenshot", args: {} }] };
        // Shown in the reply as the screenshot's result says to, with its path as written there (in angle brackets when it
        // has spaces); where it couldn't be saved, said without it.
        const saved = /put !\[[^\]]*\]\((<(?:\\.|[^\\<>\n])*>|[^\s()<>]+)\) in your last message/.exec(lastResult)?.[1];
        return { text: `The page loads and the button works.${saved ? `\n\n![The page after the click](${saved})` : ""}` };
    }
    if (/\bsimulator\b/.test(p)) {
        if (toolRounds === 0) return { text: "I'll start a simulator and look at it.", calls: [{ name: "SimulatorControl", args: { action: "boot" } }] };
        if (toolRounds === 1) {
            const settings = /button "Settings" \[(e\d+)\]/.exec(lastResult);
            if (!settings) return { text: `I couldn't find Settings on the screen: ${lastResult.split("\n")[0]}` };
            return { text: "It's on the home screen. I'll open Settings.", calls: [{ name: "SimulatorAct", args: { action: "tap", ref: settings[1] } }] };
        }
        if (toolRounds === 2) return { text: "Settings is open. I'll scroll down its list.", calls: [{ name: "SimulatorAct", args: { action: "swipe", direction: "up" } }] };
        if (toolRounds === 3) return { text: "A screenshot, to show you.", calls: [{ name: "SimulatorScreenshot", args: {} }] };
        const saved = /put !\[[^\]]*\]\((<(?:\\.|[^\\<>\n])*>|[^\s()<>]+)\) in your last message/.exec(lastResult)?.[1];
        return { text: `Settings opens and scrolls.${saved ? `\n\n![Settings in the simulator](${saved})` : ""}` };
    }
    // The Mac's apps (needs desktop.enabled in the user's settings): TextEdit asked for, opened, read, typed into and
    // pictured; "macapps terminal" asks for Terminal, which is never offered; "macapps long" types for several seconds
    // (time to take over with the mouse).
    if (/\bmacapps\b/.test(p)) {
        const app = /\bterminal\b/.test(p) ? "Terminal" : "TextEdit";
        if (toolRounds === 0) return { text: `I'll ask you for ${app}.`, calls: [{ name: "DesktopControl", args: { action: "request_access", app } }] };
        if (app === "Terminal" || /declined|can't be used|no app/i.test(lastResult)) return { text: lastResult.split("\n")[0]! };
        if (toolRounds === 1) return { text: "I'll bring it to the front.", calls: [{ name: "DesktopControl", args: { action: "open", app } }] };
        if (toolRounds === 2) return { text: "Reading it.", calls: [{ name: "DesktopSnapshot", args: {} }] };
        if (/^Screenshot of/.test(lastResult)) {
            const saved = /put !\[[^\]]*\]\((<(?:\\.|[^\\<>\n])*>|[^\s()<>]+)\) in your last message/.exec(lastResult)?.[1];
            return { text: `Done.${saved ? `\n\n![TextEdit](${saved})` : ""}` };
        }
        if (/^Typed /.test(lastResult)) return { text: `${lastResult.split("\n")[0]} A screenshot, to show you.`, calls: [{ name: "DesktopScreenshot", args: {} }] };
        const area = /- textarea[^\n]*\[(e\d+)\]/.exec(lastResult)?.[1];
        const fresh = /button "New Document" \[(e\d+)\]/.exec(lastResult)?.[1];
        if (area && toolRounds < 6) {
            const text = /\blong\b/.test(p) ? Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a long note typed by the agent, slowly enough to take over.`).join("\n") : "Hello from Cavvy.";
            return { text: "Typing into the document.", calls: [{ name: "DesktopAct", args: { action: "type", ref: area, text } }] };
        }
        if (fresh && toolRounds < 6) return { text: "It's showing its open panel: a new document.", calls: [{ name: "DesktopAct", args: { action: "click", ref: fresh } }] };
        return { text: lastResult.split("\n")[0]! };
    }
    // A monitor's lines woke the agent: say what they were.
    if (/<event source="monitor"/.test(prompt)) {
        const lines = [...prompt.matchAll(/<monitor-output[^>]*>\n([\s\S]*?)<\/monitor-output>/g)].flatMap((m) => m[1]!.trim().split("\n"));
        const ended = /ended: its command exited with code (\d+)/.exec(prompt);
        if (ended) return { text: `The build watch ended (exit code ${ended[1]}).` };
        const failed = lines.find((l) => /error|fail/i.test(l));
        return { text: failed ? `The build reported a failure: \`${failed}\`. I'll look into \`test/auth.test.ts\` next.` : `Progress: ${lines.join("; ")}.` };
    }
    // A message from the agent in another session: say what it asked.
    // (Or what it started this session with: the same answer.)
    if (/messages? from (the agent|agents) in (another of )?the user's|in another of the user's sessions started this session/.test(p)) {
        const said = /(?:From session \S+ \(“[^”]*”\)|Session \S+ \(“[^”]*”\) started this session to do this):\n\n([^\n]*)/.exec(prompt)?.[1] ?? "";
        return { text: `Another session asked: “${said}” I'll take it from here.` };
    }
    // Hands work to another session of this project (ListSessions, SendToSession), or starts one (StartSession).
    if (/\bhandoff\b/.test(p)) {
        if (toolRounds === 0) return { text: "I'll find the other session.", calls: [{ name: "ListSessions", args: {} }] };
        const id = /^(\d{8}-\d{6}-[0-9a-f]+)\s/m.exec(lastResult)?.[1];
        const message = /\blong\b/.test(p) ? Array.from({ length: 24 }, (_, i) => `${i + 1}. Run the auth tests in test/auth.test.ts and report each failure with its stack trace.`).join("\n") : "Please run the auth tests and tell me if any fail.";
        if (toolRounds === 1 && id) return { text: "Handing it over.", calls: [{ name: "SendToSession", args: { id, message } }] };
        return { text: toolRounds === 1 ? "There's no other session here to hand it to." : lastResult.split("\n")[0]! };
    }
    if (/\bsuggestbug\b/.test(p)) {
        if (toolRounds === 0)
            return {
                text: "While reading the auth module I noticed the session timeout ignores its setting. That's unrelated, so I'll suggest it as a task.",
                calls: [{ name: "SuggestTask", args: { title: "Session timeout ignores its setting", why: "src/auth/session.ts hard-codes 30 minutes; settings.sessionTimeout is never read.", prompt: "In src/auth/session.ts the session timeout is hard-coded to 30 minutes, so settings.sessionTimeout has no effect. Read the setting there (keeping 30 minutes as its default), and add a test in test/auth.test.ts that a 5-minute setting expires a session after 5 minutes. Done when the test passes." } }],
            };
        return { text: `${lastResult.split("\n")[0]!} Back to the task: the auth module's entry point is src/auth/index.ts.` };
    }
    if (/\bspinoff\b/.test(p)) {
        if (toolRounds === 0) return { text: "I'll start a session for that.", calls: [{ name: "StartSession", args: { prompt: "Write a README section about SSO sign-in.", title: "SSO README" } }] };
        return { text: lastResult.split("\n")[0]! };
    }
    // News from a watched pull request (Cavvy woke the agent).
    if (/events? you asked to be told about arrived/.test(p)) {
        if (/checks failed/.test(p)) return { text: "CI's **test** job failed on the latest commit. The log shows the SAML assertion test expects an issuer check; I'll fix it and push again." };
        if (/new comments?:/.test(p)) return { text: "A reviewer asked for a test of the rejected-assertion path. I'll add it and reply once it's pushed." };
        if (/passed/.test(p)) return { text: "All checks passed. The pull request is ready for your review." };
        return { text: "Noted." };
    }
    if (/\bship\b/.test(p) && !/\bgoaldemo\b/.test(p)) {
        const steps: Step[] = [
            { text: "I'll commit the SSO work first.", calls: [{ name: "GitCommit", args: { message: "Add SAML SSO sign-in\n\nRegisters a SamlProvider strategy next to email sign-in." } }] },
            {
                text: "Now the pull request, and I'll watch it.",
                calls: [{ name: "CreatePullRequest", args: { title: "Add SAML SSO sign-in", body: "Adds a SAML strategy next to email sign-in.\n\nTested with `bun test`.", watch: true } }],
            },
            { text: "The pull request is open and I'm watching it: I'll be back when CI finishes or someone comments." },
        ];
        return steps[toolRounds];
    }
    // A sub-agent's task (from "agents"): look around, then report.
    if (/^subtask:/.test(p)) {
        // One that changes something (asks permission in Manual mode).
        if (/\bnote\b/.test(p)) return [{ text: "Writing the note.", calls: [{ name: "Write", args: { file_path: "NOTES.md", content: "# Notes\n" } }] }, { text: "Wrote NOTES.md." }][toolRounds];
        const tests = /\btests?\b/.test(p);
        const steps: Step[] = [
            {
                reasoning: tests ? "I need the test files first, then what each one covers. ".repeat(4) : "Start from the auth module's entry point and follow the imports. ".repeat(4),
                text: tests ? "I'll find the tests first." : "I'll start with the auth module.",
                calls: tests ? [{ name: "Glob", args: { pattern: "test/**/*.ts" } }] : [{ name: "Glob", args: { pattern: "src/auth/*.ts" } }, { name: "Read", args: { file_path: "src/auth/index.ts" } }],
            },
            {
                reasoning: "Now the details. ".repeat(6),
                calls: tests ? [{ name: "Read", args: { file_path: "test/auth.test.ts" } }, { name: "Grep", args: { pattern: "authenticate", path: "src" } }] : [{ name: "Read", args: { file_path: "src/auth/email.ts" } }, { name: "Grep", args: { pattern: "strategies", path: "src" } }],
            },
            { text: tests ? TESTS_REPORT : AUTH_REPORT },
        ];
        return steps[toolRounds];
    }
    if (/\bbackground\b/.test(p)) {
        if (toolRounds === 0)
            return {
                text: "I'll have a reviewer look at the tests in the background while I check the auth module.",
                calls: [{ name: "Task", args: { description: "Find gaps in sign-in tests", prompt: "Subtask: check which tests cover sign-in and list what's missing.", subagent_type: "general-purpose", model: "mock:mock-haiku", run_in_background: true } }],
            };
        if (toolRounds === 1) return { text: "While it works, the auth module:", calls: [{ name: "Read", args: { file_path: "src/auth/index.ts" } }] };
        return { text: "Strategies are registered in `src/auth/index.ts`. The test review is still running in the background; its findings come with your next message." };
    }
    if (/\bwritenote\b/.test(p)) {
        if (toolRounds === 0) return { text: "Writing it.", calls: [{ name: "Write", args: { file_path: "SIDE-NOTE.md", content: "# Side note\n" } }] };
        return { text: /^(File created|The file)/.test(lastResult) ? "Wrote `SIDE-NOTE.md`." : "I didn't write it." };
    }
    if (/\bnote\b/.test(p)) {
        if (toolRounds === 0)
            return {
                text: "I'll have a sub-agent write it.",
                calls: [{ name: "Task", args: { description: "Write the release note", prompt: "Subtask: write a note in NOTES.md.", subagent_type: "general-purpose", model: "mock:mock-haiku" } }],
            };
        return { text: "The note is in `NOTES.md`." };
    }
    if (/\bagents?\b/.test(p)) {
        if (toolRounds === 0)
            return {
                text: "I'll split this into two reviews and run them in parallel.",
                calls: [
                    { name: "Task", args: { description: "Map the auth module", prompt: "Subtask: read src/auth and report how sign-in strategies are registered, with file paths.", subagent_type: "explore", model: "mock:mock-haiku" } },
                    { name: "Task", args: { description: "Find gaps in sign-in tests", prompt: "Subtask: check which tests cover sign-in and list what's missing.", subagent_type: "explore", model: "mock:mock-sonnet" } },
                ],
            };
        return { text: "Both reviews are back.\n\n- **Auth:** strategies live in one list in `src/auth/index.ts`, so SSO can be appended there.\n- **Tests:** only the happy path of email sign-in is covered; SSO and failures need tests." };
    }
    // An edit with a type error the language server catches, then the fix (needs typescript-language-server installed).
    if (/\bdiagnostics\b/.test(p)) {
        const line = "        return email ? { id: email, email } : null;";
        const typo = "        return email ? { id: email, mail: email } : null;";
        const steps: Step[] = [
            { text: "I'll rename the field in the email strategy.", calls: [{ name: "Read", args: { file_path: "src/auth/email.ts" } }] },
            { calls: [{ name: "Edit", args: { file_path: "src/auth/email.ts", old_string: line, new_string: typo } }] },
            {
                text: lastResult.includes("<new-diagnostics>") ? "The language server caught it: `User` has no `mail` field. Putting it back." : "Checking it again.",
                calls: [{ name: "Edit", args: { file_path: "src/auth/email.ts", old_string: typo, new_string: line } }],
            },
            { text: "Done. `src/auth/email.ts` type-checks again." },
        ];
        return steps[toolRounds];
    }
    if (/\b(sso|demo)\b/.test(p)) {
        const steps: Step[] = [
            {
                reasoning: "The user wants SAML SSO. I should find the existing auth patterns first: where strategies are registered and how org settings are stored.",
                text: "I'll start by looking at how authentication is wired up today.",
                calls: [
                    { name: "Glob", args: { pattern: "src/**/*.ts" } },
                    { name: "Read", args: { file_path: "src/auth/index.ts" } },
                    { name: "Grep", args: { pattern: "strategy", path: "src" } },
                ],
            },
            {
                text: "Email login is registered as a strategy in `src/auth/index.ts`. I'll add an SSO strategy next to it.",
                calls: [
                    {
                        name: "Write",
                        args: {
                            file_path: "src/auth/sso.ts",
                            content: `import type { Strategy, User } from "./types";\n\nexport interface SamlConfig {\n    entryPoint: string;\n    issuer: string;\n    cert: string;\n}\n\nexport class SamlProvider implements Strategy {\n    readonly name = "saml";\n\n    constructor(private config: SamlConfig) {}\n\n    async authenticate(assertion: string): Promise<User | null> {\n        if (!assertion.includes(this.config.issuer)) return null;\n        return { id: "sso-user", email: "user@example.com" };\n    }\n}\n`,
                        },
                    },
                ],
            },
            {
                calls: [
                    {
                        name: "Edit",
                        args: {
                            file_path: "src/auth/index.ts",
                            old_string: `export const strategies = [emailStrategy];`,
                            new_string: `import { SamlProvider } from "./sso";\n\nexport const strategies = [emailStrategy, new SamlProvider(loadSamlConfig())];`,
                        },
                    },
                ],
            },
            {
                text: "Now let me run the test suite.",
                calls: [{ name: "Bash", args: { command: "bun test 2>&1", description: "Run the test suite" } }],
            },
            { text: SUMMARY },
        ];
        return steps[toolRounds];
    }
    // Sets a server up for the user ("newserver aws-mumbai ubuntu@203.0.113.7"), adds one they have ("addserver box dev@box.example", with its own key file: "… key=~/keys/box"), or deletes one ("deleteserver aws-mumbai").
    const newServer = /\bnewserver ([\w-]+) (\S+)/.exec(p);
    if (newServer) {
        const [, name, address] = newServer;
        if (toolRounds === 0) return { text: "A small one in Mumbai fits.", calls: [{ name: "ServerKey", args: { name, provider: "AWS Lightsail", where: "Mumbai", size: "2 CPUs · 2 GB · 60 GB", system: "Ubuntu 24.04", price: "$12/month" } }] };
        if (toolRounds === 1) {
            if (!lastResult.startsWith("The user approved")) return { text: lastResult.startsWith("The user wants") ? "What would you like instead?" : "Nothing was created." };
            return { text: "Creating it.", calls: [{ name: "ServerAdd", args: { name, address, provider: "AWS Lightsail", where: "Mumbai", cost: "$12/month", teardown: [`aws lightsail delete-instance --instance-name ${name}`] } }] };
        }
        return { text: lastResult };
    }
    // From the prompt as written: a key file's path keeps its case.
    const addServer = /\baddserver ([\w-]+) (\S+)(?: key=(\S+))?/i.exec(prompt);
    if (addServer) return toolRounds === 0 ? { text: "Adding it.", calls: [{ name: "ServerAdd", args: { name: addServer[1]!.toLowerCase(), address: addServer[2], ...(addServer[3] ? { identity_file: addServer[3] } : {}) } }] } : { text: lastResult };
    const deleteServer = /\bdeleteserver ([\w-]+)/.exec(p);
    if (deleteServer) return toolRounds === 0 ? { text: "Deleting it.", calls: [{ name: "ServerRemove", args: { name: deleteServer[1] } }] } : { text: lastResult };
    // Comes across something unrelated and suggests it as a task of its own, then carries on with its own.
    if (/\bsuggestdemo\b/.test(p)) {
        const flaky = { title: "Fix the flaky login test", why: "test/login.test.ts failed once and passed on the rerun, with no change between.", prompt: "test/login.test.ts is flaky: it failed once and passed on the rerun with nothing changed.\n\nSteps:\n1. Run `bun test ./test/login.test.ts` ten times in a row.\n2. Find the wait that races (it looks like the session cookie is read before it's set).\n\nDone when it passes 50 runs in a row under load." };
        const typo = { title: "Fix the settings page typo", why: "The Settings page says “Recieve” in the notifications section.", prompt: "src/settings.ts spells “Receive” as “Recieve” in the notifications section. Fix it and check the other strings there." };
        if (toolRounds === 0) return { text: "That test failure isn't part of this; I'll suggest it as its own task.", calls: [{ name: "SuggestTask", args: flaky }, ...(/\btwice\b/.test(p) ? [{ name: "SuggestTask", args: typo }] : [])] };
        return { text: "Carrying on with what you asked." };
    }
    // Asks the user to sign in to something ("signin gh", "signin fly on box"; "signin fly: fly auth login" offers a command Cavvy doesn't know), then carries on.
    const signIn = /\bsignin ([\w.-]+)(?: on ([\w.-]+))?(?:: ([\w .-]+))?/.exec(p);
    if (signIn) {
        if (toolRounds === 0) return { text: "That needs a sign-in first.", calls: [{ name: "RequestSignIn", args: { target: signIn[1], ...(signIn[2] ? { machine: signIn[2] } : {}), ...(signIn[3] ? { command: signIn[3].trim() } : {}) } }] };
        return { text: lastResult.startsWith("Signed in") ? `Carrying on. ${lastResult}` : `I'll leave that for now. ${lastResult}` };
    }
    // Runs one command and reports, asking the user nothing: an agent that meets a signed-out CLI and doesn't ask ("justrun: gh pr list").
    const justRun = /\bjustrun: (.+)$/m.exec(p);
    if (justRun) return toolRounds === 0 ? { text: "Running it.", calls: [{ name: "Bash", args: { command: justRun[1]!.trim(), description: "Run it" } }] } : { text: "That didn't work. You'll have to sign in yourself." };
    // Asks for a secret, then uses it without ever seeing it. "checksum N M" (from `printf %s VALUE | cksum`) checks the value it got.
    if (/\bsecret\b/.test(p)) {
        if (toolRounds === 0) return { text: "I need a token for this.", calls: [{ name: "RequestSecret", args: { name: "DEMO_TOKEN", purpose: "To call the demo API with curl." } }] };
        if (toolRounds === 1) {
            if (!lastResult.startsWith("The user provided")) return { text: "Understood, I'll carry on without it." };
            const sum = /checksum (\d+ \d+)/.exec(p)?.[1];
            const check = sum ? `; [ "$(printf %s "$DEMO_TOKEN" | cksum | awk '{print $1, $2}')" = "${sum}" ] && echo MATCH || echo NO-MATCH` : "";
            return { text: "Using it now.", calls: [{ name: "Bash", args: { command: `echo "echo: $DEMO_TOKEN"; printenv | grep '^DEMO_TOKEN='; [ -n "$DEMO_TOKEN" ] && echo SET || echo UNSET${check}`, description: "Use the demo token" } }] };
        }
        return { text: `Done. The command printed:\n${lastResult}` };
    }
    // MCP, with a server named "docs" (test/fixtures/mcp-stdio-server.ts): a form it asks for, sampling, and its resources.
    if (/\bmcpform\b/.test(p)) {
        if (toolRounds === 0) return { text: "I'll ask the docs server, which needs your name first.", calls: [{ name: "mcp__docs__ask_name", args: {} }] };
        return { text: `The server got: \`${lastResult}\`` };
    }
    if (/\bmcpsample\b/.test(p)) {
        if (toolRounds === 0) return { text: "The docs server wants to ask a model something.", calls: [{ name: "mcp__docs__sample", args: { q: "In one word: what colour is the sky?" } }] };
        return { text: `The server got back: \`${lastResult.slice(0, 300)}\`` };
    }
    if (/\bmcpresources\b/.test(p)) {
        if (toolRounds === 0) return { text: "Let me see what the MCP servers offer.", calls: [{ name: "ListMcpResources", args: {} }] };
        if (toolRounds === 1) return { calls: [{ name: "ReadMcpResource", args: { server: "docs", uri: "fixture://readme" } }] };
        return { text: `The readme says:\n\n${lastResult}` };
    }
    if (/\bquestion\b/.test(p)) {
        if (toolRounds === 0) return { text: "Before I start, one decision:", calls: [{ name: "AskUserQuestion", args: { question: "Which identity protocol should we support first?", options: [{ label: "SAML 2.0", description: "Most enterprise IdPs (Okta, Azure AD)" }, { label: "OpenID Connect", description: "Simpler, modern, JSON-based" }, { label: "Both", description: "More work up front" }] } }] };
        // What came attached to the answer: framed files, saved ones, images.
        const got = [...lastResult.matchAll(/<attached-file name="([^"]+)"|The user attached "([^"]+)"/g)].map((m) => m[1] ?? m[2]);
        const images = /^(An image|\d+ images) the user attached/m.exec(lastResult)?.[1]?.toLowerCase();
        const also = [...got, ...(images ? [images] : [])];
        return { text: `Great, going with that. (${lastResult.split("\n")[0]!.replace(/^The user answered: /, "")})${also.length ? ` I have ${also.join(", ")}.` : ""}` };
    }
    if (/\bplan\b/.test(p)) {
        if (toolRounds === 0) return { reasoning: "I'll research first, then propose.", calls: [{ name: "Glob", args: { pattern: "**/*.ts" } }] };
        if (toolRounds === 1) return { calls: [{ name: "ExitPlanMode", args: { plan: "## Plan: add SSO\n\n1. Add `SamlProvider` in `src/auth/sso.ts`\n2. Register it in `src/auth/index.ts`\n3. Add `requireSso` to org settings\n4. Tests for enforcement and recovery access\n\n**Risk:** lockout if SSO is enforced before verification — gate on `verified`." } }] };
        return { text: lastResult.startsWith("The user approved") ? "Plan approved — starting on step 1." : "Understood, I'll revise the plan." };
    }
    if (/\btodo\b/.test(p)) {
        const todos = (done: number) => ["Read the auth module", "Add the SSO strategy", "Run the tests"].map((content, i) => ({ content, status: i < done ? "completed" : i === done ? "in_progress" : "pending", activeForm: content.replace(/^(\w+)/, (w) => ({ Run: "Running" } as Record<string, string>)[w] ?? `${w}ing`.replace("eing", "ing")) }));
        if (toolRounds < 3) return { text: toolRounds === 0 ? "I'll track this as a short list." : undefined, calls: [{ name: "TodoWrite", args: { todos: todos(toolRounds) } }] };
        return { text: "All three steps are done." };
    }
    if (/\bschedule\b/.test(p)) {
        if (toolRounds === 0) return { text: "I'll set that up.", calls: [{ name: "CronCreate", args: { cron: "57 8 * * 1-5", prompt: "Run the test suite and summarize any failures", durable: true } }] };
        return { text: `Done: the test suite runs on weekday mornings at 8:57. ${lastResult.match(/Next run: [^.]*/)?.[0] ?? ""}. It's saved with this session, and recurring schedules stop after 7 days.` };
    }
    if (/\bmonitor\b/.test(p)) {
        if (toolRounds === 0)
            return {
                text: "I'll watch the build and react when it reports something.",
                calls: [{ name: "Monitor", args: { command: 'for i in 1 2 3; do sleep 2; echo "build step $i/3 ok"; done; sleep 1; echo "ERROR test/auth.test.ts: 1 failed"; sleep 2', description: "build progress and errors", timeout_ms: 120000 } }],
            };
        return { text: "Watching the build. Each step it reports will come back to me, so you don't need to check on it." };
    }
    // Starts a background command, then waits a moment and checks it in one response (the check queues behind the wait).
    if (/\bwaitcheck\b/.test(p)) {
        if (toolRounds === 0) return { text: "Starting it.", calls: [{ name: "Bash", args: { command: "sleep 2", description: "Run the slow suite", run_in_background: true } }] };
        const shell = /bash_\d+/.exec(lastResult)?.[0];
        if (toolRounds === 1 && shell) return { calls: [{ name: "Bash", args: { command: "sleep 1; echo done", description: "Wait for it" } }, { name: "BashOutput", args: { bash_id: shell } }] };
        return { text: "Done." };
    }
    // "use the <name> skill": loads it (Skill), then says what its instructions begin with.
    const skill = p.match(/\buse the ([a-z0-9][a-z0-9:_-]*) skill\b/);
    if (skill) {
        if (toolRounds === 0) return { text: `Loading the ${skill[1]} skill.`, calls: [{ name: "Skill", args: { skill: skill[1] } }] };
        if (toolRounds === 1) return { text: `Following the skill. It starts: ${lastResult.split("\n").find((l) => l.trim() && !l.startsWith("<") && !l.startsWith("Base directory")) ?? lastResult.slice(0, 80)}` };
    }
    if (/\bgoaldemo\b/.test(p)) {
        if (toolRounds === 0) return { text: "Running the auth tests.", calls: [{ name: "Bash", args: { command: "echo 'test/auth: 12 pass, 0 fail'", description: "Run the auth tests" } }] };
        return { text: `The auth tests pass: ${lastResult.trim() || "12 pass, 0 fail"}.` };
    }
    // Command rows: a test run that passes, one without a description (as Codex's are), a heredoc, a failure, then one left in the background.
    if (/\bcmdrows\b/.test(p)) {
        const steps: Step[] = [
            {
                text: "Checking the auth module.",
                calls: [
                    { name: "Bash", args: { command: "printf '✓ signs in with email\\n✓ rejects a bad password\\n✓ locks after 5 tries\\n\\n 14 pass\\n 0 fail\\nRan 14 tests across 3 files.\\n'", description: "Run the auth tests" } },
                    { name: "Bash", args: { command: "ls src/auth" } },
                ],
            },
            {
                calls: [
                    { name: "Bash", args: { command: "cat <<'EOF' > notes.txt\nSSO: SAML first, then OIDC\nGate enforcement on verified domains\nEOF\nwc -l notes.txt", description: "Write the rollout notes" } },
                    { name: "Bash", args: { command: "printf 'Checking 12 files\\nsrc/auth/sso.ts(14,3): error TS2304: Cannot find name loadSamlConfig.\\n' && exit 2", description: "Typecheck the auth module" } },
                ],
            },
            { text: "Starting the dev server to try it.", calls: [{ name: "Bash", args: { command: "for i in $(seq 1 600); do echo \"tick $i\"; sleep 1; done", description: "Start the dev server", run_in_background: true } }] },
            { text: "The tests pass, the typecheck has one error to fix in `src/auth/sso.ts`, and the dev server is running in the background." },
        ];
        return steps[toolRounds];
    }
    const big = /\bperfbig (\d+)\b/.exec(p);
    if (big) return toolRounds === 0 ? { text: "Running it.", calls: [{ name: "Bash", args: { command: `seq -f "✓ case %g of the suite ran and printed this line" 1 ${Math.round((Number(big[1]) * 1024) / 50)}`, description: "Print a long log" } }] } : { text: "It printed what it was asked to." };
    const reply = /\bperfreply (\d+) (\d+) (\d+)(?: (code|list|table))?\b/.exec(p);
    if (reply) return toolRounds === 0 ? { text: reply[4] ? longBlock(reply[4], Number(reply[1])) : longMarkdown(Number(reply[1])), rate: { bytes: Number(reply[2]), ms: Number(reply[3]) } } : undefined;
    // Long streams for CPU measurements (desktop-electron/bench-stream.ts): "perfstream text R N", R copies of the long
    // reply at N tokens a second; "perfstream cmd L", a command printing L lines, 50 a second; "perfstream bg S", a
    // command left running in the background, a line a second for S seconds.
    const perf = /\bperfstream (text|cmd|bg) (\d+)(?: (\d+))?/.exec(p);
    if (perf) {
        if (perf[1] === "bg") return toolRounds === 0 ? { text: "Starting it.", calls: [{ name: "Bash", args: { command: `for i in $(seq 1 ${Number(perf[2])}); do echo "tick $i"; sleep 1; done`, description: "Start the dev server", run_in_background: true } }] } : { text: "It's running." };
        if (perf[1] === "text") return toolRounds === 0 ? { text: Array.from({ length: Number(perf[2]) }, () => STREAM_DEMO).join("\n\n"), rate: Number(perf[3] ?? 80) } : undefined;
        return toolRounds === 0 ? { text: "Running it.", calls: [{ name: "Bash", args: { command: `for i in $(seq 1 ${Number(perf[2])}); do echo "✓ case $i of the suite passes: signs in, refreshes the token and signs out again"; sleep 0.02; done`, description: "Run the suite" } }] } : { text: "Done." };
    }
    if (/\btooldemo\b/.test(p)) {
        const body = Array.from({ length: 60 }, (_, i) => `    mesh_${i}.material = palette.get(${i % 8})\n`).join("");
        const steps: Step[] = [
            {
                reasoning: "A low-poly look needs flat-shaded materials and simple meshes. I should see how the scene is set up before adding helpers.",
                text: "I'll look at how the scene is set up first.",
                calls: [
                    { name: "Read", args: { file_path: "src/auth/index.ts" } },
                    { name: "Grep", args: { pattern: "strategy", path: "src" } },
                    { name: "Read", args: { file_path: "src/auth/types.ts" } },
                ],
            },
            {
                reasoning: "The scene code is small. A helper for materials and the character models keeps the main script readable.",
                text: "Next, a small helper for materials and the low-poly character models:",
                calls: [{ name: "Write", args: { file_path: `src/game/characters-${Date.now().toString(36).slice(-4)}.gd`, content: `extends Node3D\n\nfunc _ready():\n${body}` } }],
                argsMs: 80,
            },
            {
                calls: [{ name: "Edit", args: { file_path: "src/auth/index.ts", old_string: "export const strategies = [emailStrategy];", new_string: "export const strategies = [emailStrategy, samlStrategy];" } }],
                argsMs: 80,
            },
            {
                reasoning: "Now check it all still passes.",
                calls: [{ name: "Bash", args: { command: "for i in 1 2 3 4; do echo \"✓ scene test $i\"; sleep 0.6; done", description: "Run the scene tests" } }],
            },
            { text: "The helper is in `src/game/characters.gd`, the strategy list includes SAML, and the 4 scene tests pass." },
        ];
        return steps[toolRounds];
    }
    const image = /\breadimage\s+(\S+)/.exec(p);
    if (image) {
        const calls = [{ name: "Read", args: { file_path: image[1] } }, ...(/\bwith ls\b/.test(p) ? [{ name: "Bash", args: { command: "ls", description: "List the folder" } }] : [])];
        return toolRounds === 0 ? { text: "Looking at it.", calls } : { text: "It's a gradient from blue to purple." };
    }
    if (/\blivecmd\b/.test(p)) return toolRounds === 0 ? { text: "Running it.", calls: [{ name: "Bash", args: { command: 'for i in $(seq 1 12); do echo "✓ check $i of 12"; sleep 0.5; done', description: "Run the checks" } }] } : { text: "All 12 checks pass." };
    if (/\bstubborn\b/.test(p)) return toolRounds === 0 ? { text: "Running it.", calls: [{ name: "Bash", args: { command: "trap '' TERM; sleep 3", description: "Wait, ignoring SIGTERM" } }] } : { text: "Done." };
    // A fast model's turn: quick steps in three rounds, then a long reply, all at one rate.
    const fast = /\bfastdemo (\d+|burst)\b/.exec(p);
    if (fast) {
        const rate = fast[1] === "burst" ? "burst" : Number(fast[1]);
        const steps: Step[] = [
            {
                reasoning: "They want to know how a session is stored and streamed. I'll find the auth module and the session code first, then check the tests.",
                text: "I'll look at how sign-in is wired first.",
                calls: [
                    { name: "Glob", args: { pattern: "src/**/*.ts" } },
                    { name: "Read", args: { file_path: "src/auth/index.ts" } },
                    { name: "Read", args: { file_path: "src/auth/email.ts" } },
                    { name: "Grep", args: { pattern: "strategy", path: "src" } },
                    { name: "Read", args: { file_path: "src/auth/types.ts" } },
                ],
            },
            {
                reasoning: "The strategies are a plain list. Now the settings and the tests.",
                text: "Strategies are one list in `src/auth/index.ts`. Checking the settings and the tests.",
                calls: [
                    { name: "Read", args: { file_path: "src/settings/org.ts" } },
                    { name: "Bash", args: { command: "ls src test", description: "List the sources" } },
                    { name: "Grep", args: { pattern: "sso", path: "src" } },
                ],
            },
            {
                calls: [
                    { name: "Bash", args: { command: "printf '✓ email sign-in\\n\\n 1 pass\\n 0 fail\\n'", description: "Run the auth tests" } },
                    { name: "Read", args: { file_path: "test/auth.test.ts" } },
                ],
            },
            { reasoning: "Enough to explain it.", text: /\bshort\b/.test(p) ? "Sign-in strategies are one list in `src/auth/index.ts`; SSO can be appended to it.\n\nThe one auth test passes." : `${STREAM_DEMO}\n\n${SUMMARY}` },
        ];
        const step = steps[toolRounds];
        return step && { ...step, rate };
    }
    if (/\bstreamdemo\b/.test(p)) return { reasoning: "They want the session flow explained with an example.", text: STREAM_DEMO, paced: true };
    if (/\bslow\b/.test(p)) return { reasoning: "Let me think about this carefully. ".repeat(6), text: Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1}: streaming text arrives a few words at a time so the interface can be checked for smooth rendering and stable scrolling.`).join("\n\n") };
    // "imagedemo shot.png icon.png": a reply that shows those files of the project as images (the image viewer).
    if (/\bimagedemo\b/.test(p)) {
        const files = prompt.match(/[\w./-]+\.(?:png|jpe?g|gif|webp)\b/gi) ?? [];
        return { text: files.length ? `Here they are.\n\n${files.map((f) => `![${f}](${f})`).join("\n\n")}` : "Name some image files to show." };
    }
    if (toolRounds > 0) return { text: "Done." };
    return {
        reasoning: "A short, direct answer will do.",
        text: `Here's a quick overview.\n\n1. **Server** — \`src/server/\` runs sessions\n2. **GUI** — talks to it over a WebSocket\n\n\`\`\`ts\nconst x: number = 42;\n\`\`\``,
    };
}

/** The /goal check (src/agent/goal.ts): not met on the first check, met after; impossible when the goal asks for it. */
function goalVerdict(prompt: string): string {
    const goal = /<goal>\n([\s\S]*?)\n<\/goal>/.exec(prompt)?.[1] ?? "";
    const check = Number(/Check (\d+) of this goal/.exec(prompt)?.[1] ?? 1);
    if (/\bimpossible\b/i.test(goal)) return JSON.stringify({ verdict: "impossible", reason: "The goal asks for something that contradicts itself, so it can never hold." });
    if (check < 2) return JSON.stringify({ verdict: "not_met", reason: "The conversation shows no linter run yet; run it and show that it's clean." });
    return JSON.stringify({ verdict: "met", reason: "The output shows 12 auth tests passing with 0 failures, and the linter is clean." });
}

/** A pull request's title and description, as a small model would draft it from what it's shown. */
function prText(prompt: string): string {
    const subject = /^- (.+)$/m.exec(prompt)?.[1]?.trim() ?? "Update the project";
    const templated = /pull request template:\n/.test(prompt);
    const files = [...prompt.matchAll(/^ (\S+) +\| /gm)].map((m) => m[1]).slice(0, 4);
    const summary = `${subject}.${files.length ? ` Touches ${files.map((f) => `\`${f}\``).join(", ")}.` : ""}`;
    return templated ? `${subject}\n\n## Summary\n\n${summary}\n\n## Testing\n\nNot stated in the commits.` : `${subject}\n\n${summary}`;
}

/** A branch name from the first words of the work described. */
function branchFor(prompt: string): string {
    const words = prompt.replace(/^The work:\n/, "").toLowerCase().match(/[a-z0-9]+/g) ?? ["update"];
    return words.filter((w) => !["the", "a", "an", "to", "and", "of", "for", "in", "please"].includes(w)).slice(0, 4).join("-") || "update";
}

/** A title asked again from the conversation so far (Regenerate title): named after the user's latest request in it. */
function latestAsk(prompt: string): string {
    if (!prompt.startsWith("First request:")) return prompt;
    return prompt.split("\n").filter((l) => l.startsWith("User: ")).at(-1)?.slice(6) ?? prompt;
}

function titleFor(prompt: string): string {
    const p = prompt.toLowerCase();
    if (/\bperfturn 9\d\d\b/.test(p)) return "Short session";
    if (/\bperfturn 7\d\d\b/.test(p)) return `Older session ${/perfturn (\d+)/.exec(p)![1]}`;
    if (/\bperfturn\b/.test(p)) return "Long session";
    if (/\bsso\b|\bdemo\b/.test(p)) return "Add enterprise SSO";
    if (/\bdiagnostics\b/.test(p)) return "Rename the email field";
    if (/\bplan\b/.test(p)) return "Plan the SSO rollout";
    if (/\bquestion\b/.test(p)) return "Choose an identity protocol";
    if (/\bsecret\b/.test(p)) return "Use a demo token";
    if (/\btodo\b/.test(p)) return "Track SSO tasks";
    if (/\bagents?\b/.test(p)) return "Review auth with agents";
    if (/\bnote\b/.test(p)) return "Write a release note";
    if (/\bbackground\b/.test(p)) return "Review tests in the background";
    if (/\bmonitor\b/.test(p)) return "Watch the build";
    if (/\bbrowser\b/.test(p)) return "Check the app in the browser";
    if (/\bsimulator\b/.test(p)) return "Check the app in the simulator";
    return prompt.split(/\s+/).slice(0, 4).join(" ").replace(/^\w/, (c) => c.toUpperCase());
}

/** What a model would answer from the conversation it was sent: the user's first message, and every one of theirs. */
function recall(messages: Json[]): string {
    const said = messages
        .filter((m) => m.role === "user")
        .map((m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c: Json) => c.text ?? "").join("\n")).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim())
        .filter(Boolean);
    return `Your first message was "${said[0] ?? ""}". You've said: ${said.map((s) => `"${s}"`).join(", ")}.`;
}

export const STREAM_DEMO = `Sessions keep running when the window closes: the server owns them, and the GUI is only a view onto its state. Here's how a turn moves through it.

## How a turn runs

The engine takes the prompt, calls the model, and streams **every event** back over the socket as it happens. Each session has its own queue, so a slow tool in one never holds up another.

1. **Prompt** — \`Composer\` sends it with \`sendPrompt()\`
2. **Model call** — the engine opens a stream to the provider
   - text deltas append to the last text block
   - tool calls become cards, each with its own status
3. **Tools** — run in the session's folder, asking first when the mode says so

### The append path

Text deltas are merged into the turn in place, so the transcript only re-renders what changed:

\`\`\`ts
function onDelta(turn: Turn, delta: string) {
    const last = turn.blocks.at(-1);
    if (last?.t === "text") last.text += delta;
    else turn.blocks.push({ t: "text", id: nextId(), text: delta });
}
\`\`\`

## What each side owns

| Part | Owns | Survives a restart |
| --- | --- | --- |
| Server | sessions, turns, tool runs | yes |
| GUI | scroll position, open panels | no |
| Provider | the model's context | per request |

The short version: the GUI can come and go, and nothing in \`~/.cavvy/sessions\` is lost when it does. If a reply is cut off, *resume* picks it up from the last saved turn.`;

/** A reply of `size` bytes with every kind of block a model writes, ending in REPLY_END. The same each time. */
export const REPLY_END = "That is the end of this reply.";
export function longMarkdown(size: number): string {
    let seed = 2024;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const WORDS = "a session keeps running while the window is closed because the server owns it and every turn is saved as it happens so nothing here is lost when the view comes and goes again later".split(" ");
    const words = (n: number) => Array.from({ length: n }, () => WORDS[Math.floor(rand() * WORDS.length)]!).join(" ");
    const sentence = () => {
        const [a, b, ...rest] = words(8 + Math.floor(rand() * 12)).split(" ");
        const kind = rand();
        const start = kind < 0.25 ? `**${a}** ${b}` : kind < 0.5 ? `${a} \`${b}\`` : kind < 0.65 ? `${a} [${b}](https://example.com/${b})` : `${a} ${b}`;
        return `${start[0]!.toUpperCase()}${start.slice(1)} ${rest.join(" ")}.`;
    };
    const paragraph = () => Array.from({ length: 2 + Math.floor(rand() * 3) }, sentence).join(" ");
    const code = (i: number) => "```ts\n" + Array.from({ length: 4 + Math.floor(rand() * 6) }, (_, k) => `export function part${i}_${k}(n: number): number {\n    return n * ${k + 2}; // ${words(4)}\n}\n`).join("") + "```\n\n";
    const table = () => "| File | What changed | Lines |\n| --- | --- | ---: |\n" + Array.from({ length: 4 }, () => `| src/${WORDS[Math.floor(rand() * WORDS.length)]}.ts | ${words(4)} | ${Math.floor(rand() * 400)} |\n`).join("") + "\n";
    const kinds = [
        (i: number) => `## Part ${i}: ${words(3)}\n\n${paragraph()}\n\n`,
        () => `${Array.from({ length: 3 + Math.floor(rand() * 3) }, () => `- ${sentence()}\n`).join("")}\n`,
        () => `${Array.from({ length: 3 }, (_, k) => `${k + 1}. ${sentence()}\n`).join("")}\n`,
        code,
        table,
        () => `> ${sentence()}\n\n`,
    ];
    let out = "";
    for (let i = 0; out.length < size - REPLY_END.length; i++) out += kinds[i % kinds.length]!(i);
    return out.slice(0, size - REPLY_END.length - 2) + "\n\n" + REPLY_END;
}

/** A reply of `size` bytes that's one long block of one kind, ending in REPLY_END. The same each time. */
export function longBlock(kind: string, size: number): string {
    const line = kind === "code"
        ? (i: number) => i % 7 === 0
            ? `\n/** Step ${i}: the part of the work it does, and what it needs. */\nexport function step${i}(input: string, count = ${i}): string[] {\n`
            : i % 7 === 6 ? `    return result.filter((line) => line.length > ${i});\n}\n` : `    const part${i} = input.slice(${i}, count + ${i}).trim(); // ${i} of them\n`
        : kind === "list"
            ? (i: number) => `- **Item ${i}**: what it changes and why, in \`src/part${i}.ts\`, with a few words more to run to a line.\n`
            : (i: number) => `| \`src/part${i}.ts\` | what it changes and why | ${i} |\n`;
    let out = `Here it is.\n\n${kind === "code" ? "```ts\n" : kind === "table" ? "| File | What changed | Lines |\n| --- | --- | ---: |\n" : ""}`;
    for (let i = 0; out.length < size - REPLY_END.length - 8; i++) out += line(i);
    return `${out}${kind === "code" ? "```\n" : ""}\n${REPLY_END}`;
}

/** A model's pace: 1 to 5 tokens a chunk (about 4 characters each), 15 to 90ms apart. Seeded, so every run is the same. */
function pacedChunks(text: string): [string, number][] {
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const out: [string, number][] = [];
    for (let i = 0; i < text.length; ) {
        const n = Math.max(1, Math.round((1 + rand() * 4) * 4 * (0.6 + rand() * 0.8)));
        out.push([text.slice(i, i + n), Math.round(15 + rand() * rand() * 75)]);
        i += n;
    }
    return out;
}

/**
 * A fast model's stream: `rate` tokens a second (about 4 characters each), sent every 20ms as a provider batches
 * them; or "burst", a paragraph at a time, 250 to 700ms apart (seeded).
 */
function ratedChunks(text: string, rate: number | "burst" | { bytes: number; ms: number }): [string, number][] {
    const out: [string, number][] = [];
    if (typeof rate === "object") {
        for (let i = 0; i < text.length; i += rate.bytes) out.push([text.slice(i, i + rate.bytes), rate.ms]);
        return out;
    }
    if (rate === "burst") {
        let seed = 11;
        const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
        for (const part of text.split(/(?<=\n\n)/)) out.push([part, Math.round(250 + rand() * 450)]);
        return out;
    }
    const n = Math.max(1, Math.round((rate * 4 * 20) / 1000));
    for (let i = 0; i < text.length; i += n) out.push([text.slice(i, i + n), 20]);
    return out;
}

/** Split text into small chunks the way a model streams it. */
function chunks(text: string): string[] {
    return text.match(/\S+\s*|\s+/g) ?? [];
}

export function startMockLlm(o: MockOptions = {}) {
    const delay = o.delayMs ?? 12;
    if (o.site) demoSite = o.site;
    let calls = 0;
    /** Each completion asked for, including the prompt/attachments and raw body sent. */
    const requests: { model: string; kind: "title" | "summary" | "turn"; body: string; prompt: string; images: number }[] = [];
    if (o.dumpTo) {
        const file = o.dumpTo;
        const push = requests.push.bind(requests);
        requests.push = (...rs) => {
            for (const r of rs) appendFileSync(file, `${r.body}\n`);
            return push(...rs);
        };
    }
    /** The latest requests' bodies as they arrived, for tests that check what the model was sent. */
    const bodies: Json[] = [];
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: o.port ?? 0,
        idleTimeout: 120,
        async fetch(req) {
            const url = new URL(req.url);
            if (url.pathname.endsWith("/models")) return Response.json({ data: MODELS });
            if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
            const raw = await req.text();
            const body = JSON.parse(raw) as Json;
            bodies.push(body);
            if (bodies.length > 50) bodies.shift();
            const messages: Json[] = body.messages ?? [];
            const system = String(messages.find((m) => m.role === "system")?.content ?? "");
            // The prompt that started this turn and how many tool rounds have happened since. A tool's images start the
            // user message after its result, under a line of their own (Chat Completions can't carry them in it): they're
            // not a prompt, though what follows them in that message (the user steering the turn) can be.
            const own = (m: Json): Json[] => {
                if (typeof m.content === "string") return [{ type: "text", text: m.content }];
                const parts: Json[] = m.content ?? [];
                if (parts[0]?.text !== "Images returned by the tool calls above:") return parts;
                let i = 1;
                while (parts[i]?.type === "image_url") i++;
                return parts.slice(i);
            };
            let promptIdx = -1;
            for (let i = messages.length - 1; i >= 0; i--) {
                const m = messages[i]!;
                if (m.role === "user") {
                    const parts = own(m);
                    const text = parts.map((c: Json) => c.text ?? "").join("");
                    if ((parts.length && !text.startsWith("<system-reminder>")) || i === 0) {
                        promptIdx = i;
                        break;
                    }
                }
            }
            const promptParts = promptIdx >= 0 ? own(messages[promptIdx]!) : [];
            // Cavvy's own notes ride along with prompts; only the user's words pick the script.
            // A prompt after an interrupt arrives joined to the interrupted one (one user message): only what follows counts.
            const prompt = promptParts.map((c: Json) => c.text ?? "").join("\n").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").split("[Request interrupted by user]").pop()!.trim();
            const images = promptParts.filter((c: Json) => c.type === "image_url").length;
            const after = messages.slice(promptIdx + 1);
            const toolRounds = after.filter((m) => m.role === "assistant").length;
            const lastResult = String([...after].reverse().find((m) => m.role === "tool")?.content ?? "");
            calls++;

            const isTitle = /name coding-assistant sessions/.test(system);
            if (isTitle && /\buntitled\b/i.test(prompt)) {
                requests.push({ model: body.model ?? "mock-haiku", kind: "title", body: raw, prompt, images });
                return Response.json({ error: { message: "No title for this one", code: 400 } }, { status: 400 });
            }
            if (!isTitle && /\breject400\b/i.test(prompt)) {
                requests.push({ model: body.model ?? "mock-opus", kind: body.tools?.length ? "turn" : "summary", body: raw, prompt, images });
                return Response.json({ error: { message: "Invalid request: the mock refuses this one", code: 400 } }, { status: 400 });
            }
            if (!isTitle && /\bhangforever\b/i.test(prompt)) {
                requests.push({ model: body.model ?? "mock-opus", kind: "turn", body: raw, prompt, images });
                // Headers and all held back, until the client gives up.
                await new Promise<void>((r) => req.signal.addEventListener("abort", () => r(), { once: true }));
                return new Response(null, { status: 499 });
            }

            let step: Step;
            if (/name coding-assistant sessions/.test(system)) step = { text: titleFor(latestAsk(prompt)) };
            else if (/check whether a coding agent has reached a goal/.test(system)) {
                // A real check takes a moment: long enough to see it (not in tests, which run with no delay).
                if (delay) await Bun.sleep(delay * 100);
                step = { text: goalVerdict(prompt) };
            }
            // A permission popup's one-line summary: none from the mock (its canned line said nothing about the action).
            else if (/for a permission popup/.test(system)) step = { text: "" };
            // Drafted git text (src/server/git-generate.ts): a pull request, from its first commit's subject; a branch name.
            else if (/Write a GitHub pull request title/.test(system)) step = { text: prText(prompt) };
            else if (/Suggest a Git branch name/.test(system)) step = { text: branchFor(prompt) };
            else if (!body.tools?.length) step = { text: "Summary: the user asked for help; the work is in progress." };
            else if (/what was my first message/i.test(prompt)) step = { text: recall(messages) };
            else if (/\bfinishat (\d+)\b/.test(prompt)) {
                // Finishes when the clock reaches that time (ms since the epoch): many sessions finishing at once.
                await Bun.sleep(Math.max(0, Number(/\bfinishat (\d+)\b/.exec(prompt)![1]) - Date.now()));
                // In one piece: the turn ends then, not as the text trickles in.
                step = { text: "Done at the time asked.", rate: { bytes: 1000, ms: 0 } };
            } else if (/\bpause\b/i.test(prompt)) {
                await Bun.sleep(400);
                step = { text: "Done waiting." };
            } else if (/\bemptyreply\b/i.test(prompt)) step = {};
            else step = scenario(prompt, toolRounds, lastResult) ?? { text: "Done." };

            const enc = new TextEncoder();
            const id = `chatcmpl-${calls}`;
            const model = body.model ?? "mock-opus";
            requests.push({ model, kind: /name coding-assistant sessions/.test(system) ? "title" : body.tools?.length ? "turn" : "summary", body: raw, prompt, images });
            const stream = new ReadableStream({
                async start(ctrl) {
                    const send = (obj: Json) => ctrl.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
                    const delta = (d: Json, finish: string | null = null) => send({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: d, finish_reason: finish }] });
                    const wait = () => (delay ? Bun.sleep(delay) : Promise.resolve());
                    try {
                        // At a set rate: reasoning, then text.
                        if (step.rate !== undefined) for (const [d, ms] of [...ratedChunks(step.reasoning ?? "", step.rate).map(([c, ms]) => [{ reasoning_content: c }, ms] as const), ...ratedChunks(step.text ?? "", step.rate).map(([c, ms]) => [{ content: c }, ms] as const)]) {
                            delta(d);
                            await Bun.sleep(delay ? ms : 0);
                        }
                        else {
                            if (step.reasoning) for (const c of chunks(step.reasoning)) {
                                delta({ reasoning_content: c });
                                await wait();
                            }
                            if (step.text && step.paced) for (const [c, ms] of pacedChunks(step.text)) {
                                delta({ content: c });
                                await Bun.sleep(delay ? ms : 0);
                            }
                            else if (step.text) for (const c of chunks(step.text)) {
                                delta({ content: c });
                                await wait();
                            }
                        }
                        for (const [i, c] of (step.calls ?? []).entries()) {
                            const args = JSON.stringify(c.args);
                            delta({ tool_calls: [{ index: i, id: `call_${calls}_${i}`, type: "function", function: { name: c.name, arguments: "" } }] });
                            for (let k = 0; k < args.length; k += 40) {
                                delta({ tool_calls: [{ index: i, function: { arguments: args.slice(k, k + 40) } }] });
                                if (step.argsMs && delay) await Bun.sleep(step.argsMs);
                            }
                        }
                        delta({}, step.calls?.length ? "tool_calls" : "stop");
                        const out = Math.ceil(((step.reasoning ?? "") + (step.text ?? "") + JSON.stringify(step.calls ?? [])).length / 4);
                        send({ id, object: "chat.completion.chunk", model, choices: [], usage: { prompt_tokens: 1200 + messages.length * 350, completion_tokens: out } });
                        ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
                    } catch {
                        // client went away
                    }
                    ctrl.close();
                },
            });
            return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
        },
    });
    return { url: `http://127.0.0.1:${server.port}/v1`, port: server.port, requests, bodies, stop: () => server.stop(true) };
}

if (import.meta.main) {
    const args = process.argv.slice(2);
    const arg = (n: string) => {
        const i = args.indexOf(n);
        return i >= 0 ? args[i + 1] : undefined;
    };
    const m = startMockLlm({ port: Number(arg("--port") ?? 4010), delayMs: Number(arg("--delay") ?? 12) });
    process.stderr.write(`mock LLM at ${m.url}\n`);
}
