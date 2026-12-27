// The text Find counts (src/transcript/find-text.ts) is the text the page shows: what the transcript renders, its tags
// taken out and its characters decoded, here and on the server, must be what a browser makes of the same HTML
// (textContent). Checked in a real browser, over every kind of block a reply has and the characters HTML escapes.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderMarkdown } from "../gui/src/lib/markdown";
import type { ToolBlock, Turn } from "../src/server/protocol";
import { createFindText } from "../src/transcript/find-text";
import { readReferences } from "../src/transcript/characters";

// As the server reads them (src/server/find.ts): the window reads them with its own parser, the page itself.
const { htmlText } = createFindText(readReferences);
import { STREAM_DEMO, longMarkdown } from "../scripts/mock-llm";

const chrome = [process.env.CAVVY_TEST_CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome", "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome"].find((p) => p && existsSync(p));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function corpus(): string[] {
    const pieces = [
        "Plain words.", "**bold** and *em* and `code` and ~~gone~~", "# Heading", "Setext\n===", "---",
        "- a\n- b\n  - nested", "1. one\n2. two", "- [ ] todo\n- [x] done", "> quoted\n> more", "| a | b |\n| --- | ---: |\n| 1 | 2.5 |",
        "    indented code", "```ts\nconst x = a < b && c > d;\n```", "~~~\nraw <div> & \"quotes\" 'single'\n~~~",
        "<div>html shown as text</div>", "<!-- a comment -->", "a <b>tag</b> inline", "&copy; &amp; &lt; &gt; &quot; &#39; &#x27; &#169; &nbsp;x",
        "&copy without semicolon &notanentity; &amp", "5 < 6 > 4 & so on", "line one  \nline two", "a\\*b\\_c", "[a link](https://example.com \"t > i\")",
        "<https://example.com/a?b=1&c=2>", "![an image](https://example.com/x.png)", "![a file](./shot.png)", "see `src/server/find.ts:12`",
        "Ünïcödé — “quotes” ‘and’ … 𝄞 emoji 🎉", "tab\there", "trailing spaces   ", "[ref][r]\n\n[r]: https://example.com", "a\n\n\n\nb",
    ];
    let seed = 11;
    const rand = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
    const out = [STREAM_DEMO, longMarkdown(6000), ...pieces];
    for (let n = 0; n < 300; n++) {
        const parts = Array.from({ length: 2 + Math.floor(rand() * 6) }, () => pieces[Math.floor(rand() * pieces.length)]!);
        out.push(parts.join(["\n\n", "\n", " "][Math.floor(rand() * 3)]!));
    }
    return out;
}

test.skipIf(!chrome)("the text Find counts is the text a browser shows for the same reply", async () => {
    const profile = mkdtempSync(join(tmpdir(), "cavvy-find-text-"));
    const log = join(tmpdir(), `${profile.split("/").pop()}.log`);
    const browser = Bun.spawn([chrome!, "--headless", "--no-first-run", ...(process.getuid?.() === 0 || process.env.CI ? ["--no-sandbox"] : []), `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--enable-logging=stderr"], { stdout: "ignore", stderr: Bun.file(log) });
    try {
        let port: string | undefined;
        for (let i = 0; i < 300 && !port && browser.exitCode === null; i++) { port = /^(\d+)\n/.exec(await Bun.file(join(profile, "DevToolsActivePort")).text().catch(() => ""))?.[1]; await sleep(100); }
        // Not up (runs 434, 435): what Chrome said, rather than a fetch of no address.
        if (!port) throw new Error(`Chrome didn't open DevTools (exited: ${browser.exitCode ?? browser.signalCode ?? "no"}). It said:\n${(await Bun.file(log).text().catch(() => "")).trim().split("\n").filter((l) => /:(ERROR|FATAL):/.test(l) && !/dbus|crashpad/.test(l)).slice(-15).join("\n")}`);
        const version = (await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json())) as { webSocketDebuggerUrl: string };
        const ws = new WebSocket(version.webSocketDebuggerUrl);
        await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
        let seq = 0;
        const pending = new Map<number, (m: any) => void>();
        ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.id) { pending.get(m.id)?.(m); pending.delete(m.id); } };
        const call = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => { const id = ++seq; pending.set(id, (m) => r(m.result)); ws.send(JSON.stringify({ id, method, params, sessionId })); });
        const { targetId } = await call("Target.createTarget", { url: "about:blank" });
        const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
        const html = corpus().map(renderMarkdown);
        const shown = (await call("Runtime.evaluate", { expression: `${JSON.stringify(html)}.map((h) => new DOMParser().parseFromString(h, "text/html").body.textContent)`, returnByValue: true }, sessionId)).result.value as string[];
        expect(shown).toHaveLength(html.length);
        const differ = html.map((h, i) => ({ html: h, ours: htmlText(h), browser: shown[i] })).filter((x) => x.ours !== x.browser);
        expect(differ.slice(0, 3)).toEqual([]);
        // In a window, read by its own parser instead (find-text.ts decodeEntities): tags out as htmlText takes them, then a textarea's.
        const windowed = (await call("Runtime.evaluate", { expression: `${JSON.stringify(html)}.map((h) => { const a = document.createElement("textarea"); a.innerHTML = h.replace(/<[^>]*>/g, ""); return a.value; })`, returnByValue: true }, sessionId)).result.value as string[];
        expect(html.map((h, i) => ({ html: h, window: windowed[i], browser: shown[i] })).filter((x) => x.window !== x.browser).slice(0, 3)).toEqual([]);
        ws.close();
    } finally {
        browser.kill();
        await browser.exited;
        rmSync(profile, { recursive: true, force: true });
        rmSync(log, { force: true });
    }
}, 60_000);

test("two readers can search the same Markdown with independent decoders and caches", () => {
    let calls = 0;
    const a = createFindText((s) => {
        calls++;
        return readReferences(s);
    });
    const b = createFindText((s) => s);
    expect(a.plain("Both &amp;")).toBe("Both &\n");
    expect(b.plain("Both &amp;")).toBe("Both &amp;\n");
    expect(a.plain("Both &amp;")).toBe("Both &\n");
    expect(calls).toBe(1);
    expect(a.plain("Plain")).toBe("Plain\n");
    expect(calls).toBe(1);
});

test("Find counts the result as displayed, without repeated verbs, commit subjects or hidden browser output", () => {
    const { findParts, findMatches } = createFindText(readReferences);
    const call = (id: string, name: string, rest: Partial<ToolBlock>): ToolBlock => ({ t: "tool", id, name, title: name, status: "ok", input: {}, ...rest });
    const turn = { id: "t", status: "done", blocks: [
        call("r", "Read", { title: "Read(log)", summary: "Read 7 lines" }),
        call("c", "GitCommit", { input: { message: "Keep this\n\nBody" }, summary: "abc123 Keep this" }),
        call("b", "mcp__cavvy__browser_act", { input: { action: "click" }, summary: "Clicked hidden copy" }),
        call("f", "Read", { title: "Read(missing)", status: "error" }),
        call("d", "Read", { title: "Read(private)", status: "denied", summary: "unseen" }),
    ] } as Turn;
    expect(findParts(turn).map((p) => p.text)).toEqual(["Read log 7 lines", "Commit Keep this abc123", "Click", "Read missing Failed", "Read private Declined"]);
    expect(findMatches([turn], "Keep this")).toHaveLength(1);
    expect(findMatches([turn], "read")).toHaveLength(3);
    expect(findMatches([turn], "hidden")).toEqual([]);
    expect(findMatches([turn], "failed").map((m) => m.part)).toEqual(["f"]);
});
