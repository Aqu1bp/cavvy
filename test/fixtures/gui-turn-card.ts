import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text, type Node } from "../helpers/gui-render";
import { boundary } from "../helpers/render-boundary";
import { basename, plural, tildify } from "../../gui/src/lib/format";
import * as turnPlaces from "../../gui/src/lib/turn-places";
import { agentProvider } from "../../gui/src/lib/agent-marks";
import * as turnCard from "../../gui/src/lib/turn-card";
import { CASES, HOME, type CardCase, type CardSummary } from "./turn-card-cases";

// The real ChangesCard (compiled from TurnView.tsx), drawn for each case; only the server call and leaf widgets are stand-ins.
const source = readFileSync(new URL("../../gui/src/components/TurnView.tsx", import.meta.url), "utf8").replace(/^import [\s\S]*?;\n/gm, "");
let answer: CardCase["view"];
const opened: string[] = [];
const arg = (a: unknown) => (a === undefined ? "-" : String(a));
const said = (what: string) => (...args: unknown[]) => void opened.push(`${what}(${args.map(arg).join(", ").replace(/(, -)+$/, "")})`);
// No answer for the case: the call waits, as one still on its way does.
const fetchGitChanges = (...args: unknown[]) => (answer ? Promise.resolve({ turnId: args[4], ...answer }) : new Promise(() => {}));
const stub = () => node("widget");
const ChangesCard = component(source, "ChangesCard", {
    RenderBoundary: boundary(), fetchGitChanges, plural, basename, tildify,
    openReview: said("review"), openInEditor: (path: unknown, line: unknown, o: { gitToken?: string }) => said("editor")(path, line, o.gitToken), openWorktreeReview: said("worktree"),
    handleFor: () => ({ epoch: "e1", view: { turns: [] } }), lastEnded: () => undefined, changedOutside: () => 0, sessionReadReady: () => true, handleVersion: () => 0, gitRefreshGen: () => 0, prefs: { reviewIgnoreWhitespace: true }, loadTurn() {},
    ...turnPlaces, ...turnCard, agentProvider, app: { hello: { homeDir: HOME }, sessions: [{ id: "s2", title: "Port the home screen" }], archived: [] },
    // The design's "+a −d" (blocks/Activity.tsx Stat): only the sides that changed.
    Stat: (p: { added?: number; removed?: number }) => { const n = node("stat"); solid.createEffect(() => { n.text = [p.added ? `+${p.added}` : "", p.removed ? `−${p.removed}` : ""].filter(Boolean).join(" "); }); return n; },
    ExternalLink: stub, Folder: stub, FolderGit2: stub, AlertTriangle: stub, ProviderIcon: stub,
});
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

const classes = (n: Node) => String(n.props.class ?? "").split(/\s+/).filter(Boolean);
const by = (root: Node, cls: string) => all(root).filter((n) => classes(n).includes(cls));
const one = (root: Node, cls: string) => by(root, cls)[0];
const button = (root: Node, label: string) => all(root).find((n) => n.tag === "button" && text(n).trim() === label);
const stat = (n?: Node) => (n ? text(n) || undefined : undefined);

/** What the drawn card says, in the cases' terms. */
function summary(root: Node): CardSummary {
    const card = one(root, "chg");
    if (!card) return undefined;
    // A card of notes only has no head: its title is "".
    const head = one(card, "chg-head") ?? node("x");
    const s: NonNullable<CardSummary> = { title: text(one(head, "chg-title") ?? node("x")), review: !!button(head, "Review changes"), notes: by(card, "chg-note").map((n) => text(n) + (n.props.title ? ` (${n.props.title})` : "")) };
    const sub = by(head, "chg-sub").map(text);
    if (sub.length) s.sub = sub;
    const headStat = stat(all(head).find((n) => n.tag === "stat"));
    if (headStat) s.stat = headStat;
    const branch = one(head, "chg-branch");
    if (branch) s.branch = text(branch);
    const files = by(card, "chg-file");
    if (files.length)
        s.files = files.map((f) => {
            const tags = by(f, "tag").map((t) => `[${text(t)}${t.props.title ? `: ${t.props.title}` : ""}]`);
            return [text(one(one(f, "chg-file-main")!, "path")!), ...tags, stat(all(f).find((n) => n.tag === "stat")), one(f, "open-editor") ? "editor" : undefined].filter(Boolean).join(" ");
        });
    const rows = by(card, "place-row");
    if (rows.length)
        s.rows = rows.map((r) =>
            [text(one(r, "place-title")!), text(one(r, "place-branch") ?? node("x")), by(r, "place-ag").map(text).join(", "), text(one(r, "place-files")!), stat(all(r).find((n) => n.tag === "stat")) ?? "", button(r, "Review") ? "Review" : ""].join(" | "),
        );
    const more = one(card, "chg-more");
    if (more) s.more = text(more);
    return s;
}

/** Clicks the head's Review, the first file, and its Open in editor, and says what each opened. */
function clicks(root: Node): string[] {
    opened.length = 0;
    button(one(root, "chg-head") ?? node("x"), "Review changes")?.props.onClick();
    const first = one(root, "chg-file");
    one(first ?? node("x"), "chg-file-main")?.props.onClick();
    one(first ?? node("x"), "open-editor")?.props.onClick();
    return [...opened];
}

for (const c of CASES)
    test(c.name, async () => {
        answer = c.view;
        const root = node("root");
        const dispose = renderer.render(
            () => ChangesCard({ turn: { id: `t${c.snapshotId}`, snapshotId: c.snapshotId, blocks: c.blocks ?? [] }, cwd: c.cwd ?? "/p", branch: c.branch, sessionId: "s1", busy: false, agents: c.agents, provider: "anthropic" }),
            root,
        );
        await settle();
        expect(summary(root)).toEqual(c.expect);
        expect(clicks(root)).toEqual(c.clicks ?? []);
        dispose();
    });
