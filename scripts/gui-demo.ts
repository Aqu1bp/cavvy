// Try the GUI without API keys: a throwaway CAVVY_HOME with the mock model
// (scripts/mock-llm.ts) as its only provider, a small demo project, and the
// GUI server on a fixed port.
//
//   bun run gui:demo                 then open the printed link
//   bun run gui:demo --port 4600 --token <16+ characters>    a link that stays the same: http://127.0.0.1:4600/#token=<token>
//   bun run gui:demo --update        the desktop app's Update button, with main 7 changes ahead (scripts/demo-update.ts)
//   bun run gui:demo --update fail   the same, with a build that fails
//   bun run gui:demo --update release            a downloaded app a release behind, from a stand-in release on 127.0.0.1
//   bun run gui:demo --update release-tampered   the same, with a zip that isn't the one signed
//   bun run gui:demo --fake-claude   Claude Code on, as a stand-in that echoes its environment (FAKE_ECHO_ENV)
//   bun run gui:demo --fake-codex    Codex on, as a stand-in (test/fixtures/fake-codex.ts); both flags together work too
//
// Prompts with "sso" or "demo" walk through reading, editing (with approvals)
// and running tests; "question", "plan" and "todo" show those flows; the
// demo skills show in the / and $ menus.
//
// The GitHub page (pull requests and issues) has sample data of its own, made in the window: add ?github=demo to the
// link (before the #), as the line printed with --token has it. gui/src/lib/github-demo.ts says what's in it, and
// which failures ?github=demo:<what> opens on (signed-out, no-gh, not-github, archived, offline, …).
//
// The Browser pane (side panel, Globe tab) needs a Chrome, Chromium, Edge or Brave on this machine, and shows:
//   empty             open the tab in a session where nothing has opened a page yet
//   agent driving     send "check the app in the browser" (a small site it serves; the click asks for approval)
//   you in control    click, type or scroll in the page; "Hand back to agent" gives it back
//   errors            no browser: CAVVY_BROWSER=/nope bun run gui:demo; a failed page: enter localhost:1 in the address bar;
//                     a crash: kill the "Chrome" process the demo started; a dialog: the page's "Send test" button

//
// The Simulator pane (side panel, phone tab) needs a Mac with Xcode, and shows the session's iOS simulator:
//   off               open the tab with no simulator running: Start boots the one shown
//   agent driving     send "open settings in the simulator" (starting it and tapping ask for approval)
//   you using it      click to tap, drag or scroll to swipe, type; the device menu switches or starts another

import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { startMockLlm } from "./mock-llm";
import { createDemoProject } from "./demo-project";
import { startDemoSite } from "./demo-site";
import { createDemoRelease, createDemoUpdate } from "./demo-update";
import { acmeRecipe, fakeSignInCli } from "./fake-signin-cli";

const args = process.argv.slice(2);
const arg = (n: string) => {
    const i = args.indexOf(n);
    return i >= 0 ? args[i + 1] : undefined;
};
const root = arg("--dir") ?? mkdtempSync(join(tmpdir(), "cavvy-gui-demo-"));
const home = join(root, "home");
const project = join(root, "acme-platform");
mkdirSync(home, { recursive: true });
mkdirSync(project, { recursive: true });
createDemoProject(project);

const site = startDemoSite();
// --dump-requests <file>: each request the mock model gets is added to the file, a line each (what a model is sent).
const mock = startMockLlm({ port: Number(arg("--mock-port") ?? 0), delayMs: Number(arg("--delay") ?? 14), site: site.url, dumpTo: arg("--dump-requests") });
// --fake-claude: Claude Code turned on, as a stand-in (test/fixtures/fake-claude.ts) that never reaches a model or this
// machine's own Claude Code. Its environment variables (Settings → Providers) show in its replies: set FAKE_ECHO_ENV to
// the names to see, as in FAKE_ECHO_ENV=ANTHROPIC_BASE_URL,ANTHROPIC_AUTH_TOKEN.
// The stand-in is also first on PATH: turned off and on again in Settings, Claude Code loses its saved path and is
// looked up there, where this machine's own would otherwise be found and asked who's signed in.
const agents: Record<string, unknown> = {};
// --fake-codex: the same for Codex (test/fixtures/fake-codex.ts), signed in as me@example.com. A one-off (a title, a commit
// message) answers FAKE_ONEOFF_ANSWER, as Claude Code's stand-in does.
const fakes = { "claude-code": args.includes("--fake-claude") && "claude", codex: args.includes("--fake-codex") && "codex" } as const;
const fakeBin = fakes["claude-code"] || fakes.codex ? join(root, "fake-bin") : undefined;
for (const [id, name] of Object.entries(fakes)) {
    if (!fakeBin || !name) continue;
    const bin = join(fakeBin, name);
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${resolve(import.meta.dir, "..", "test", "fixtures", `fake-${name}.ts`)}" "$@"\n`, { mode: 0o755 });
    agents[id] = { path: bin };
}
writeFileSync(join(home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock (demo)", baseUrl: mock.url, requiresKey: false, modelEffortLevels: { "mock-opus": ["low", "medium", "high", "xhigh", "max"] } }], ...(Object.keys(agents).length ? { agents } : {}) }, null, 2));
// Sign-ins to try ("signin gh", "signin aws", "signin gcloud", "signin docker", "signin fly: fly auth login"): a pretend
// CLI stands in for each, so nothing of this machine's own is signed in or out. A waiting one finishes by itself.
const acme = fakeSignInCli(root);
const pretend = (id: string, name: string, flow: Parameters<typeof acmeRecipe>[0], extra: Record<string, unknown> = {}) => ({ ...acmeRecipe(flow, extra), id, name, env: { ACME_SERVICE: id, ACME_AUTO: arg("--sign-in-after") ?? "20" } });
const signIns = [
    pretend("gh", "GitHub", "device", { token: { run: "acme login --token", url: "https://github.com/settings/personal-access-tokens/new" }, warning: "Agents there can push as you" }),
    pretend("aws", "AWS", "browser"),
    pretend("gcloud", "Google Cloud", "paste"),
    pretend("docker", "Docker Hub", "typed"),
];
writeFileSync(join(home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku", signIns }, null, 2));
// A few skills for the / and $ menus ("use the release-notes skill" has the model load one).
const demoSkills: Record<string, string> = {
    "release-notes": "---\ndescription: Write release notes from the commits since the last tag\n---\nRead `git log` since the last tag and group the changes into Added, Changed and Fixed.",
    explain: "---\ndescription: Explain a file or module to a newcomer\nargument-hint: <path>\n---\nExplain $ARGUMENTS: what it's for, how it fits in, and where to start reading.",
    "security-review": "---\ndescription: Check the current changes for security problems\ndisable-model-invocation: true\n---\nReview the diff for injection, auth and secrets issues.",
};
for (const [name, text] of Object.entries(demoSkills)) {
    mkdirSync(join(home, "skills", name), { recursive: true });
    writeFileSync(join(home, "skills", name, "SKILL.md"), text);
}

const repo = resolve(import.meta.dir, "..");
const port = arg("--port") ?? "4600";
const env: Record<string, string> = { ...(process.env as Record<string, string>), CAVVY_HOME: home, CAVVY_NO_KEYCHAIN: "1", ACME_HOME: acme.home, PATH: [fakeBin, acme.bin, process.env.PATH].filter(Boolean).join(":") };
// The stand-in's own folder, not this machine's ~/.codex (its sessions, its sign-in).
if (fakes.codex) mkdirSync((env.CODEX_HOME = join(root, "codex-home")), { recursive: true });
const demoRelease = arg("--update")?.startsWith("release") ? createDemoRelease(root, arg("--update") === "release-tampered") : undefined;
if (demoRelease) Object.assign(env, demoRelease.env);
else if (args.includes("--update")) Object.assign(env, createDemoUpdate(root, home, arg("--update") === "fail"));
if (arg("--token")) env.CAVVY_GUI_TOKEN = arg("--token")!;
const extra = arg("--dev-origin") ? ["--dev-origin", arg("--dev-origin")!] : [];
const proc = Bun.spawn(["bun", "--no-env-file", `--config=${join(repo, "bunfig.toml")}`, join(repo, "src/index.ts"), "serve", "--port", port, ...extra], {
    cwd: project,
    env,
    stdout: "inherit",
    stderr: "inherit",
});
process.stderr.write(`\n  demo project: ${project}\n  demo site:    ${site.url}  (for the Browser pane)\n  CAVVY_HOME: ${home}\n${arg("--token") ? `  fixed link:   http://127.0.0.1:${port}/#token=${arg("--token")}\n  with GitHub:  http://127.0.0.1:${port}/?github=demo#token=${arg("--token")}  (sample pull requests and issues)\n` : "  GitHub page:  add ?github=demo before the # of the link below, for sample pull requests and issues\n"}\n`);
const stop = () => {
    proc.kill();
    demoRelease?.stop();
    mock.stop();
    site.stop();
    process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
await proc.exited;
mock.stop();
site.stop();
