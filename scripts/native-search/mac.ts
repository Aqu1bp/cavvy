// Launch a packaged Cavvy directly, in a private home with synthetic sessions.
// The test drives the same palette as scripts/search-bench.ts and checks the
// selected message actually opens. Only counts and durations go to the log.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { archiveReply, checkArchive, checkFolderChanges, checkWorktree } from "./worktree";
import { checkPlugins, pluginsReply } from "./plugins";
import { checkProviders, providerReply } from "./providers";
import { checkUsage, usageReply } from "./usage";
import { checkReview, reviewReply, savedReview } from "./review";
import { checkMcp, mcpReply } from "./mcp";
import { checkProjectSearch } from "./project-search";
import { branchReply, checkBranches } from "./branches";
import { checkPublish, publishReply } from "./publish";
import { checkRewind } from "./rewind";
import { checkScripts, checkTerminal, terminalProbe } from "./terminal";
import { checkCommit } from "./commit";
import { checkMachines } from "./machines";
import { inSidebar, medianUpdate } from "./rows";
import { checkSideChat } from "./side-chat";
import { planInWindow } from "./plan";
import { approvalInWindow } from "./approval";
import { inWindow, thoughtMs } from "./steering";
import { CdpClient, CdpError } from "../../src/browser/cdp";
import { isolate } from "../../test/helpers/isolate";
import { initProject } from "./project";
import { compareModels, desktop, history, median } from "./fixture";

// Electron can advertise the target before it has replaced the startup document.
// Keep the wait outside the page. Once search begins, a lost context fails the run.
async function waitForHistory(client: CdpClient) {
    const expression = `document.readyState === "complete" && !!document.querySelector('.nav-row[title^="Search"]') && document.body.innerText.includes("Audit the homepage")`;
    for (let i = 0; i < 300; i++) {
        try {
            const response = await client.send("Runtime.evaluate", { expression, returnByValue: true });
            if (response.exceptionDetails) throw new Error("Could not inspect the Mac window");
            if (response.result.value) return;
        } catch (error) {
            if (!(error instanceof CdpError) || error.code !== -32000 || client.closed) throw error;
            if (!/Execution context was destroyed|Inspected target navigated or closed/.test(error.message)) throw error;
        }
        await Bun.sleep(100);
    }
    throw new Error("Search and the sample sessions did not appear in the Mac window");
}

const exe = resolve(process.argv[2]!);
const { home, cleanup } = isolate();
const { Session } = await import("../../src/agent/session");
const { APP_VERSION } = await import("../../src/config/paths");
const { startMockLlm } = await import("../mock-llm");
const mock = startMockLlm({ delayMs: 0 });
const cwd = join(home, "project");
mkdirSync(cwd);
initProject(cwd);
writeFileSync(join(home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
writeFileSync(join(home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku" }));
const archived = [];
for (const [i, title] of history.titles.entries()) {
    const id = `history-${i}-${crypto.randomUUID().slice(0, 6)}`;
    const s = new Session({ id, cwd, createdAt: Date.now(), version: APP_VERSION });
    s.setTitle(title);
    s.push({ role: "user", content: [{ type: "text", text: "Explain section 0" }] });
    for (const text of history.conversations[i] ?? []) s.push({ role: "assistant", content: [{ type: "text", text }], provider: "mock", model: "mock-opus", stopReason: "end_turn" });
    if (i >= history.older) archived.push(id);
    s.release();
}
writeFileSync(join(home, "gui.json"), JSON.stringify({ archived }));
const app = Bun.spawn([exe, "--disable-backgrounding-occluded-windows"], {
    env: { ...process.env, CAVVY_ELECTRON_TEST_PORT: "9344", CAVVY_ELECTRON_USER_DATA: join(home, "electron"), CAVVY_ELECTRON_CWD: cwd },
    stdout: "ignore", stderr: "ignore",
});
let client: CdpClient | undefined;
try {
    for (let i = 0; i < 600 && !client; i++) {
        if (app.exitCode !== null) throw new Error("Cavvy stopped before opening its window");
        const targets = await fetch("http://127.0.0.1:9344/json/list").then((r) => r.json(), () => []) as { url: string; webSocketDebuggerUrl: string }[];
        const page = targets.find((p) => p.url.startsWith("cavvy://app"));
        if (page) client = await CdpClient.connect(page.webSocketDebuggerUrl);
        else await Bun.sleep(100);
    }
    if (!client) throw new Error("No packaged Mac window");
    await waitForHistory(client);
    console.log("Sample sessions visible, starting Mac search");
    const response = await client.send("Runtime.evaluate", {
        expression: `(${desktop})(25, ${inWindow}, ${inSidebar}, ${checkMachines}, ${approvalInWindow}, ${planInWindow}).then(() => { const r = document.getElementById("result"); return { status: r.dataset.status, message: r.textContent }; })`,
        awaitPromise: true, returnByValue: true,
    }, undefined, 60000);
    const result = response.result?.value;
    if (result?.status !== "ok") throw new Error(result?.message ?? "The Mac palette check did not complete");
    const { rows, firstBurstMs, openShown, distinct, calls, conversationMs, times, updates, approvalMs } = JSON.parse(result.message);
    if (!Number.isFinite(approvalMs)) throw new Error("Missing permission check");
    console.log("Mac", { approvalMs, ...median(rows), firstBurstMs, openShown, distinct, calls, conversationMs, rowMs: medianUpdate(updates), thoughtMs: thoughtMs(times) });
    if (rows.length !== 25 || rows.some((r: any) => r.exactFirst !== 1 || r.hits !== 40)) throw new Error("Unexpected Mac search results");
    const scripts = await client.send("Runtime.evaluate", { expression: `(${checkScripts})(${process.argv[3] === "proposed"})`, awaitPromise: true, returnByValue: true });
    if (scripts.exceptionDetails || scripts.result?.value !== true) throw new Error(scripts.exceptionDetails?.exception?.description ?? "Script editor stayed open");
    const git = await client.send("Runtime.evaluate", { expression: `(${checkCommit})()`, awaitPromise: true, returnByValue: true });
    if (git.exceptionDetails || !Number.isFinite(git.result?.value?.commitOpenMs)) throw new Error(git.exceptionDetails?.exception?.description ?? "No Commit measurement");
    console.log("Mac", git.result.value);
    const rewind = await client.send("Runtime.evaluate", { expression: `(${checkRewind})()`, awaitPromise: true, returnByValue: true });
    if (rewind.exceptionDetails || !Number.isFinite(rewind.result?.value)) throw new Error(rewind.exceptionDetails?.exception?.description ?? "No rewind preview");
    console.log("Mac rewind preview", rewind.result.value);
    const publish = await client.send("Runtime.evaluate", { expression: `(${checkPublish})(${publishReply})`, awaitPromise: true, returnByValue: true });
    if (publish.exceptionDetails || !Number.isFinite(publish.result?.value?.[0])) throw new Error(publish.exceptionDetails?.exception?.description ?? "No Push preview");
    console.log("Mac", { publishOpenMs: publish.result.value[0] });
    const branches = await client.send("Runtime.evaluate", { expression: `(${checkBranches})(${branchReply}, ${process.argv[3] === "proposed"})`, awaitPromise: true, returnByValue: true });
    if (branches.exceptionDetails || !Number.isFinite(branches.result?.value?.branchKeyMs)) throw new Error(branches.exceptionDetails?.exception?.description ?? "No branch measurements");
    console.log("Mac branches", branches.result.value);
    const project = await client.send("Runtime.evaluate", { expression: `(${checkProjectSearch})()`, awaitPromise: true, returnByValue: true });
    if (project.exceptionDetails || !Number.isFinite(project.result?.value?.projectSearchMs)) throw new Error(project.exceptionDetails?.exception?.description ?? "No project search");
    console.log("Mac project search", project.result.value);
    const mcp = await client.send("Runtime.evaluate", { expression: `(${checkMcp})(${mcpReply})`, awaitPromise: true, returnByValue: true });
    if (mcp.exceptionDetails || mcp.result?.value?.join(",") !== "list,books") throw new Error(mcp.exceptionDetails?.exception?.description ?? "Incomplete MCP check");
    const review = await client.send("Runtime.evaluate", { expression: `(${checkReview})(${reviewReply}, ${JSON.stringify(savedReview("", cwd))}, ${process.argv[3] === "proposed"})`, awaitPromise: true, returnByValue: true });
    if (review.exceptionDetails || !Number.isFinite(review.result?.value)) throw new Error(review.exceptionDetails?.exception?.description ?? "No review files");
    console.log("Mac review files", review.result.value);
    const usage = await client.send("Runtime.evaluate", { expression: `(${checkUsage})(${usageReply})`, awaitPromise: true, returnByValue: true });
    if (usage.exceptionDetails || !Number.isFinite(usage.result?.value)) throw new Error(usage.exceptionDetails?.exception?.description ?? "No usage breakdown");
    console.log("Mac usage switch", usage.result.value);
    const providers = await client.send("Runtime.evaluate", { expression: `(${checkProviders})(${providerReply}, ${process.argv[3] === "proposed"})`, awaitPromise: true, returnByValue: true });
    if (providers.exceptionDetails || !Number.isFinite(providers.result?.value)) throw new Error(providers.exceptionDetails?.exception?.description ?? "No environment editor");
    console.log("Mac variable edit", providers.result.value);
    const plugins = await client.send("Runtime.evaluate", { expression: `(${checkPlugins})(${pluginsReply}, ${process.argv[3] === "proposed"})`, awaitPromise: true, returnByValue: true });
    if (plugins.exceptionDetails || !Number.isFinite(plugins.result?.value)) throw new Error(plugins.exceptionDetails?.exception?.description ?? "No plugin result");
    console.log("Mac plugin search", plugins.result.value);
    const picks = await client.send("Runtime.evaluate", { expression: `(${compareModels})(25, ${process.argv[3] === "proposed"}, ${checkWorktree})`, awaitPromise: true, returnByValue: true });
    if (picks.exceptionDetails || picks.result?.value?.length !== 25) throw new Error(picks.exceptionDetails?.exception?.description ?? "No model comparison measurements");
    console.log("Mac model selection", median(picks.result.value));
    const archive = await client.send("Runtime.evaluate", { expression: `(${checkArchive})(${archiveReply})`, awaitPromise: true, returnByValue: true });
    if (archive.exceptionDetails || archive.result?.value !== "offer,preview,keep") throw new Error(archive.exceptionDetails?.exception?.description ?? "Archive choices changed");
    const folder = await client.send("Runtime.evaluate", { expression: `(${checkFolderChanges})()`, awaitPromise: true, returnByValue: true });
    if (folder.exceptionDetails || folder.result?.value !== true) throw new Error(folder.exceptionDetails?.exception?.description ?? "Folder change stayed open");
    const shell = await client.send("Runtime.evaluate", { expression: `(${checkTerminal})(${terminalProbe})`, awaitPromise: true, returnByValue: true });
    if (shell.exceptionDetails || shell.result?.value !== true) throw new Error(shell.exceptionDetails?.exception?.description ?? "Terminal didn't close");
    console.log("Mac terminal drew both shells");
    const side = await client.send("Runtime.evaluate", { expression: `(${checkSideChat})(${process.argv[3] === "proposed"})`, awaitPromise: true, returnByValue: true });
    if (side.exceptionDetails || side.result?.value !== true) throw new Error(side.exceptionDetails?.exception?.description ?? "Side chat didn't come back");
    console.log("Mac side chat attached and restored");
} finally {
    client?.close();
    app.kill();
    await app.exited;
    mock.stop();
    cleanup();
}
