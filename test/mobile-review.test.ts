import { expect, test } from "bun:test";
import { initProject } from "../scripts/native-search/project";
import { reviewReply } from "../scripts/native-search/review";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("the review list and diffs share open thread and draft counts across refresh and dismissal", async () => {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    const handle = m.engine.handle;
    let resolved = false, reads = 0;
    m.engine.handle = async (client, method, params) => {
        const json = reviewReply(JSON.stringify({ method, params, id: 1 }));
        if (!json) return handle.call(m.engine, client, method, params);
        const { result } = JSON.parse(json);
        if (method === "github.files") reads++;
        if (method === "github.pull") result.threads[0].resolved = resolved;
        return result;
    };
    try {
        const id = m.session;
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "session", "session", JSON.stringify({ id }));
        await p.run("activate", { id });
        await until(() => p.views.get("session")?.turns?.length && !p.views.get("session").busy);
        const at = { on: "Mac", cwd: m.cwd, kind: "pr", number: 4 };
        const path = "file-0.ts";
        p.tell("open", "item", "gh-item", JSON.stringify(at));
        await until(() => p.views.get("item")?.title);
        const open = () => p.tell("open", "files", "gh-files", JSON.stringify(at));
        const files = () => p.views.get("files")?.files;
        open();
        await until(() => files()?.length === 100);
        expect(files().every((f: any) => f.comments === 1)).toBe(true);
        p.tell("open", "file", "gh-file", JSON.stringify({ ...at, path }));
        const diff = () => p.views.get("file");
        await until(() => diff()?.on?.length === 2);
        const add = () => p.run(`gh.comment::${path}:Mac\n${m.cwd}\npr\n4`, { from: 0, to: 0, of: diff().of, text: "Check this" });
        await add();
        await until(() => files()[0].comments === 2);
        expect(diff().on).toHaveLength(3);
        expect(files()[1].comments).toBe(1);
        resolved = true;
        await p.run("gh.again", at);
        await until(() => files()[0].comments === 1);
        expect(diff().on).toHaveLength(3);
        p.tell("close", "files");
        await p.run("gh.draft.remove", { ...at, draft: diff().on[2].draft.id });
        await until(() => diff().on.length === 2);
        p.tell("close", "file");
        open();
        await until(() => files()?.length === 100);
        expect(files()[0].comments).toBeUndefined();
        expect(reads).toBe(1);
    } finally { p.end(); await m.stop(); }
}, 30_000);
