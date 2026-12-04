// A finished turn's changes card: what it shows in the cases recent fixes were about (test/fixtures/turn-card-cases.ts),
// drawn by the real ChangesCard, and decided by gui/src/lib/turn-card.ts alone, as a front end without Solid does.
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { Turn } from "../src/server/protocol";
import { basename, plural } from "../gui/src/lib/format";
import { FILES_SHOWN, fileTags, placeReviewable, turnCard, worktreeTitle, type TurnAnswer } from "../gui/src/lib/turn-card";
import { placeName, placesTotal, placeSub, workers } from "../gui/src/lib/turn-places";
import { CASES, HOME, type CardCase, type CardSummary } from "./fixtures/turn-card-cases";

test("the drawn card, case by case", async () => {
    const fixture = fileURLToPath(new URL("./fixtures/gui-turn-card.ts", import.meta.url));
    const child = Bun.spawn([process.execPath, "--no-env-file", "--conditions=browser", "test", fixture], { stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, output: code ? stdout + stderr : "" }).toEqual({ code: 0, output: "" });
});

const stat = (s: { added?: number; removed?: number }) => [s.added ? `+${s.added}` : "", s.removed ? `−${s.removed}` : ""].filter(Boolean).join(" ") || undefined;

/** The card as the fixture reads the drawn one, from turnCard's decisions alone. */
function decided(c: CardCase): CardSummary {
    const turn = { id: `t${c.snapshotId}`, snapshotId: c.snapshotId, blocks: c.blocks ?? [], status: "done" } as Turn;
    const answer = c.view && ({ turnId: c.snapshotId, ...c.view } as TurnAnswer);
    const card = turnCard({ turn, cwd: c.cwd ?? "/p", answer, home: HOME, titleOf: (id) => (id === "s2" ? "Port the home screen" : undefined) });
    if (!card.shown) return undefined;
    const notes = [card.setAside, card.shared, card.incomplete && `${card.incomplete.text} (${card.incomplete.detail})`].filter((n): n is string => !!n);
    const out = (s: NonNullable<CardSummary>): CardSummary => Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)) as CardSummary;
    if (card.part === "files")
        return out({
            title: card.head!.title,
            stat: card.head!.stat && stat(card.head!.stat),
            review: !card.editsOnly,
            files: card.files.length ? card.files.slice(0, FILES_SHOWN).map((f) => [f.path, ...fileTags(f).map((t) => `[${t.text}${t.title ? `: ${t.title}` : ""}]`), stat(f), f.status !== "deleted" ? "editor" : undefined].filter(Boolean).join(" ")) : undefined,
            more: card.files.length > FILES_SHOWN ? plural(card.files.length - FILES_SHOWN, "more file") : undefined,
            notes,
        });
    if (card.part === "none") return { title: card.head!.title, review: false, notes };
    // Notes only: no head.
    if (card.part === undefined) return { title: card.head?.title ?? "", review: false, notes };
    if (card.part === "worktree") {
        const one = card.places[0]!;
        const top = one.top ?? [];
        return out({
            title: card.head!.title,
            sub: one.commits ? [`· ${plural(one.commits, "commit")}`] : undefined,
            stat: card.head!.stat && stat(card.head!.stat),
            branch: one.branch ?? basename(one.path),
            review: placeReviewable(one),
            files: top.length ? top.map((f) => [f.path, f.change === "added" ? "[new]" : undefined, stat(f)].filter(Boolean).join(" ")) : undefined,
            more: top.length && (one.files ?? 0) > top.length ? plural((one.files ?? 0) - top.length, "more file") : undefined,
            notes,
        });
    }
    const who = workers(card.places, { turnId: turn.id, agents: c.agents, blocks: turn.blocks, home: HOME, own: "anthropic" });
    const total = placesTotal(card.rows);
    return out({
        title: card.head!.title,
        sub: [plural(total.files, "file")],
        stat: card.head!.stat && stat(card.head!.stat),
        review: false,
        rows: card.rows.map((r) =>
            r.own
                ? ["This folder", c.branch ?? "", "", plural(r.place.files, "file"), stat(r.place) ?? "", card.editsOnly ? "" : "Review"].join(" | ")
                : [placeName(r.place), placeSub(r.place), (who.get(r.place.path) ?? []).map((w) => w.label).join(", "), r.place.files !== undefined ? plural(r.place.files, "file") : "", stat(r.place) ?? "", placeReviewable(r.place) ? "Review" : ""].join(" | "),
        ),
        notes,
    });
}

for (const c of CASES)
    test(`decided without Solid: ${c.name}`, () => {
        expect(decided(c)).toEqual(c.expect);
    });
