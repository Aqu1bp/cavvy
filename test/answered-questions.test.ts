// What the user answered an agent's question is a row of its own in the chat, whoever asked: Claude Code, Codex when it
// waits, an API model. (Codex asking while it works: codex-questions.test.ts; Grok, Antigravity: their own files.)
import { expect, test } from "bun:test";
import type { ToolBlock } from "../src/server/protocol";
import { isolate } from "./helpers/isolate";
import { mode, switchKit, until } from "./helpers/switch-app";

const kit = await switchKit(isolate());
const { answerReads, answersOf, cardOf, staysInTurn } = await import("../gui/src/lib/cards");
const { findParts } = await import("../gui/src/lib/find-text");
const { toolLabel } = await import("../gui/src/lib/tool-words");
const { leadingNotices } = await import("../gui/src/lib/notices");
const { workSegments } = await import("../gui/src/lib/live-line");
const { quoteMentions } = await import("../src/agent/skills");
const { foldWork } = await import("../src/server/runtime");

const BLUE = [{ question: "Which color?", answer: "Blue" }];
const tool = (t: Partial<ToolBlock>): ToolBlock => ({ t: "tool", id: "q1", name: "AskUserQuestion", title: "AskUserQuestion", status: "ok", ...t });

for (const live of [true, false]) {
    test(`Claude Code (${mode(live)}): its question's row says what was asked and answered, after reopening too`, async () => {
        await kit.withApp("claude-code", live, async (h) => {
            await h.rt.send("pick");
            await until(() => h.rt.asks.length > 0);
            h.rt.respond(h.rt.asks[0]!.id, { kind: "question", answers: ["Blue"] });
            await until(() => h.ended(0));
            const check = () => {
                const row = h.turns()[0]!.blocks.find((b): b is ToolBlock => b.t === "tool" && b.name === "AskUserQuestion")!;
                expect(answersOf(row)).toEqual(BLUE);
                expect(findParts(h.turns()[0]!)).toContainEqual({ part: row.id, text: "You chose Blue\nWhich color?" });
            };
            check();
            await h.reopen();
            check();
        }, { env: { FAKE_SCENARIO: "ask" } });
    }, 20000);

    test(`Codex (${mode(live)}): a question it waits for leaves its answer in the chat, and in what another model is told`, async () => {
        await kit.withApp("codex", live, async (h) => {
            await h.rt.send("pick");
            await until(() => h.rt.asks.length > 0);
            h.rt.respond(h.rt.asks[0]!.id, { kind: "question", answers: ["Blue"] });
            await until(() => h.ended(0));
            const answered = () => h.turns()[0]!.blocks.flatMap((b) => (b.t === "notice" && b.answered ? [b.answered] : []));
            expect(answered()).toEqual(BLUE);
            // Beside what Codex said, not in it: a Stop hook is given its words alone.
            const [words, did] = h.rt.session.messages.at(-1)!.content.map((p) => (p.type === "text" ? p.text : ""));
            expect(did).toContain('a question the user answered "Blue": Which color?');
            expect(words).not.toContain("Which color?");
            await h.reopen();
            expect(answered()).toEqual(BLUE);
        }, { env: { FAKE_CODEX_SCENARIO: "ask" } });
    }, 20000);
}

test("Claude Code: skipped, its row says what it asked and claims no answer", async () => {
    await kit.withApp("claude-code", true, async (h) => {
        await h.rt.send("pick");
        await until(() => h.rt.asks.length > 0);
        h.rt.respond(h.rt.asks[0]!.id, { kind: "question", answers: undefined });
        await until(() => h.ended(0));
        const row = h.turns()[0]!.blocks.find((b): b is ToolBlock => b.t === "tool" && b.name === "AskUserQuestion")!;
        expect(cardOf(row)).toBeUndefined();
        expect(toolLabel(row)).toEqual({ verb: "Ask", arg: "Which color?" });
    }, { env: { FAKE_SCENARIO: "ask" } });
}, 20000);

test("an answered question is a card that stays in its turn, above the work when it came first", () => {
    const t = tool({ answers: BLUE });
    expect(cardOf(t)).toBe("answer");
    expect(staysInTurn("answer")).toBe(true);
    const asked = { kind: "activity" as const, card: "answer", steps: [t] };
    const step = { kind: "activity" as const, steps: [] };
    expect(leadingNotices(workSegments([asked, step] as never[]) as never[])).toBe(1);
    expect(leadingNotices(workSegments([step, asked] as never[]) as never[])).toBe(0);
});

test("what an older session kept: its answer from the summary, none where it was dismissed or isn't known", () => {
    expect(answersOf(tool({ input: { question: "Which color?" }, summary: "Blue" }))).toEqual(BLUE);
    expect(answersOf(tool({ input: { question: "Which color?" }, summary: "Dismissed" }))).toBeUndefined();
    expect(answersOf(tool({ input: { questions: [{ question: "Which color?" }] } }))).toBeUndefined();
    expect(answersOf(tool({ status: "denied", answers: BLUE }))).toBeUndefined();
    expect(toolLabel(tool({ input: { questions: [{ question: "Which color?" }, { question: "Which size?" }] } })).arg).toBe("Which color?; Which size?");
});

test("attachments are named; alone, they're what was answered", () => {
    expect(answerReads({ question: "Which?", answer: "SAML", attached: "notes.md" })).toBe("You chose SAML · notes.md\nWhich?");
    expect(answerReads({ question: "Which?", answer: "", attached: "notes.md and an image" })).toBe("You attached notes.md and an image\nWhich?");
});

test("folded, an older answer to a long question is still a row", () => {
    const blocks = [tool({ input: { question: `${"Which color? ".repeat(30)}` }, summary: "Blue" })];
    foldWork(blocks);
    expect(cardOf(blocks[0] as ToolBlock)).toBe("answer");
});

test("an answer sent as text keeps its prices and variables; a skill's name in it is only words", () => {
    expect(quoteMentions("Use $review?\necho $1 $HOME, $12.50 ($deploy)")).toBe("Use `$review`?\necho $1 $HOME, $12.50 (`$deploy`)");
});
