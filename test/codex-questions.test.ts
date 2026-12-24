import { expect, test } from "bun:test";
import { join } from "node:path";
import { fakeLog } from "./helpers/fake-env";
import { isolate } from "./helpers/isolate";
import { mode, switchKit, until } from "./helpers/switch-app";

const kit = await switchKit(isolate());

for (const live of [true, false]) {
    test(`Codex (${mode(live)}): an async answer joins the work once, without another chat turn, even after reload`, async () => {
        await kit.withApp("codex", live, async (h) => {
            const rt = h.rt;
            await rt.send("Choose a color");
            await until(() => rt.asks.length > 0);
            const q = rt.asks[0]!;
            expect(q).toMatchObject({ kind: "question", nonblocking: true, question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] });
            expect(rt.status).toBe("running");
            await until(() => rt.snapshot().state.activity?.label === "Working");
            rt.respond(q.id, { kind: "question", answers: ["Blue"] });
            await until(() => h.ended(0));
            const steers = h.received().filter((m) => m.method === "turn/steer");
            expect(steers).toHaveLength(1);
            const { pid, home } = h.lastProc();
            const file = join(home, "sessions", `${steers[0].params.threadId}.jsonl`);
            expect(fakeLog(file).filter((m) => m.type === "fake-sent" && m.pid === pid && m.text === "Blue")).toHaveLength(1);
            const check = () => {
                expect(h.turns()).toHaveLength(1);
                const blocks = h.turns()[0]!.blocks;
                expect(blocks.filter((b) => b.t === "notice" && b.answeredQuestion)).toMatchObject([{ text: "Blue", answeredQuestion: "Which color?" }]);
                expect(blocks.filter((b) => b.t === "text").map((b) => b.text).join(" ")).not.toContain("Which color?");
            };
            check();
            // Another model picking the session up knows what was asked, and the answer.
            expect(h.lastAnswer()).toContain("Which color?");
            expect(h.lastAnswer()).toContain("Blue");
            await h.reopen();
            check();
        }, { env: { FAKE_PHASES: "1", FAKE_CODEX_SCENARIO: "async-question", FAKE_STEER_WAKES: "1" } });
    }, 20000);
}

for (const skip of [true, false]) {
    test(`the work ends before the question is ${skip ? "skipped" : "answered"}`, async () => {
        await kit.withApp("codex", true, async (h) => {
            await h.rt.send("Pick a color");
            await until(() => h.rt.waitingKind === "question");
            h.rt.respond(h.rt.asks[0]!.id, { kind: "question", answers: skip ? undefined : ["Green"] });
            await until(() => h.ended(0));
            expect(h.prompts().slice(1)).toEqual(skip ? [] : ["Green"]);
            expect(h.notices().includes("Green")).toBe(!skip);
        }, { env: { FAKE_PHASES: "1", FAKE_CODEX_SCENARIOS: "async-finished,cmd" } });
    }, 20000);
}

test("stopping withdraws an outstanding async question without answering", async () => {
    await kit.withApp("codex", true, async (h) => {
        await h.rt.send("Pick a color");
        await until(() => h.rt.asks.length > 0);
        h.rt.interrupt();
        await until(() => h.ended(0));
        expect(h.rt.asks).toHaveLength(0);
        expect(h.turns()[0]!.status).toBe("aborted");
        expect(h.received().some((m) => m.method === "turn/steer")).toBe(false);
        expect(h.turns()[0]!.blocks.some((b) => b.t === "notice" && b.answeredQuestion)).toBe(false);
    }, { env: { FAKE_CODEX_SCENARIO: "async-question" } });
}, 20000);
