// What goes into the prompt besides typing: pasted and attached files and images, and the completion menu.
import { searchResources } from "../mcp/mentions";
import { theme } from "./ansi";
import { getProvider } from "../providers/registry";
import { baseCli } from "../backends/defs";
import type { Command } from "../commands/index";
import { resolveModelInfo } from "../providers/models";
import { withoutImage, type Draft, type Editor } from "./editor";
import { planPaste, loadImageFile, readClipboardImage, prepareImage, type Prepared, type NamedImage, type PrepareOptions } from "../input/images";
import type { PromptLine } from "./prompt-line";
import type { PermissionChecker } from "../permissions/checker";
import type { FileIndex } from "../input/mentions";
import type { McpManager } from "../mcp/manager";
import type { ModelInfo } from "../providers/types";
import type { Requests } from "./requests";
import type { Session } from "../agent/session";
import type { Skill } from "../agent/skills";

/** What the menu under the prompt offers. */
export interface Completions {
    items: { label: string; description?: string; insert: string; start: number; end: number; run?: boolean }[];
}

/** What it needs of the app. */
interface ComposerHost {
    readonly busy: boolean;
    readonly checker: Pick<PermissionChecker, "userReadRefusal">;
    readonly cliCommands?: { provider: string; names: ReadonlySet<string> };
    commands(): Command[];
    readonly cwd: string;
    readonly editor: Editor;
    readonly files: Pick<FileIndex, "search">;
    readonly line: Pick<PromptLine, "mode" | "say" | "unsay">;
    readonly mcp: Pick<McpManager, "resourceList">;
    readonly model?: Pick<ModelInfo, "provider">;
    notice(msg: string, level?: "info" | "warn" | "error"): void;
    renderLive(): void;
    readonly requests: Pick<Requests, "dialogs">;
    readonly session: Pick<Session, "model">;
    readonly skills: Skill[];
    submit(opposite?: boolean): Promise<void>;
}

export class Composer {
    constructor(private readonly host: ComposerHost) {}

    /** Images being read or shrunk, by attachment id. */
    preparing = new Map<number, Promise<void>>();

    /** How long sending waits for images still being prepared before going without them. */
    attachWaitMs = 3000;

    /** How images are shrunk (tests replace it). */
    imagePrep: PrepareOptions = {};

    /** A prompt sent while its images were still being prepared: out of the editor, waiting for them. */
    pendingSubmit?: { draft: Draft; cancel: () => void };

    /** The menu's picked row. */
    private menuIndex = 0;
    /** Closed with Esc, until the text changes. */
    private menuHiddenFor?: string;

    get picked(): number {
        return this.menuIndex;
    }

    /** The row `by` further, around the ends. */
    pickNext(menu: Completions, by: number) {
        this.menuIndex = (this.menuIndex + by + menu.items.length) % menu.items.length;
    }

    hideMenu() {
        this.menuHiddenFor = this.host.editor.text;
    }

    allowMenu() {
        this.menuHiddenFor = undefined;
    }

    /**
     * A paste of image paths becomes placeholders right away, in paste order,
     * and the files are read now: a dragged screenshot thumbnail is gone by
     * the time the prompt is sent. Anything else is pasted exactly as it came.
     */
    pasteInto(text: string) {
        const e = this.host.editor;
        const guard = (p: string) => this.host.checker.userReadRefusal(p, { sensitive: true });
        const plan = e.secret || this.host.line.mode !== "prompt" ? undefined : planPaste(text, this.host.cwd, guard);
        for (const n of plan?.notices ?? []) this.host.notice(n, "warn");
        if (!plan?.files.length) return e.paste(text);
        plan.files.forEach((f, i) => {
            if (i > 0) e.insert(" ");
            this.attach(loadImageFile(f.path, guard, this.imagePrep), f.raw);
        });
        e.insert(" ");
    }

    /**
     * Reserve a placeholder where the cursor is and fill it when the image is
     * ready. It's tied to that placeholder: if the prompt went without it, the
     * image goes nowhere. On failure the placeholder becomes `fallback`.
     */
    private attach(work: Promise<Prepared | undefined>, fallback = "", onMissing?: () => void) {
        const uid = this.host.editor.reserveImage();
        const done = work
            .catch((err): Prepared => ({ error: `Couldn't attach the image: ${(err as Error).message}` }))
            .then((r) => {
                // A prompt waiting for this image holds its own copy of the placeholder.
                const d = this.pendingSubmit?.draft.attachments.has(uid) ? this.pendingSubmit.draft : undefined;
                if (!r) {
                    this.host.editor.dropImage(uid);
                    if (d) withoutImage(d, uid);
                    onMissing?.();
                } else if ("error" in r) {
                    this.host.editor.dropImage(uid, fallback);
                    if (d) withoutImage(d, uid, fallback);
                    this.host.notice(r.error, "warn");
                } else {
                    const waiting = d?.attachments.get(uid);
                    if (waiting) waiting.image = r.image;
                    if (this.host.editor.resolveImage(uid, r.image) || waiting) this.warnImageInput(r.image);
                }
                this.host.renderLive();
            })
            .finally(() => this.preparing.delete(uid));
        this.preparing.set(uid, done);
        this.host.renderLive();
    }

    private warnImageInput(img: NamedImage) {
        const info = this.host.session.model ? resolveModelInfo(this.host.session.model) : undefined;
        if (info?.supportsImages === false) this.host.notice(`${info.id} can't read images, so ${img.name} won't be seen. Pick a model with image input via /model.`, "warn");
    }

    /** Ctrl+V: attach the clipboard's image, if there is one (text pastes arrive as terminal paste events). */
    pasteClipboardImage() {
        if (this.host.editor.secret || this.host.line.mode !== "prompt") return;
        const prep = this.imagePrep;
        const work = readClipboardImage(prep.run, prep.platform).then((png) => (png ? prepareImage("clipboard.png", png, prep) : undefined));
        this.attach(work, "", () => {
            this.host.line.say("No image on the clipboard", 1500);
        });
    }

    /**
     * Wait (briefly) for a sent draft's images still being prepared; ones that
     * don't make it are dropped with a notice. False when Ctrl+C or Esc
     * cancelled the send meanwhile. Images pasted into the editor meanwhile
     * belong to the next prompt and aren't touched.
     */
    async settleImages(draft: Draft, pending: { uid: number; n: number }[]): Promise<boolean> {
        const waits = pending.map((p) => this.preparing.get(p.uid)).filter((w): w is Promise<void> => w !== undefined);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cancel!: () => void;
        const cancelled = new Promise<"cancelled">((r) => (cancel = () => r("cancelled")));
        this.pendingSubmit = { draft, cancel };
        // A running turn says what it does itself, and its own Esc.
        const own = !this.host.busy;
        const waiting = "Preparing images (esc to cancel)";
        if (own) this.host.line.say(waiting);
        this.host.renderLive();
        const how = await Promise.race([Promise.all(waits), new Promise((r) => (timer = setTimeout(r, this.attachWaitMs))), cancelled]);
        clearTimeout(timer);
        this.pendingSubmit = undefined;
        if (own) {
            this.host.line.unsay(waiting);
            this.host.renderLive();
        }
        if (how === "cancelled") {
            this.cancelSubmit(draft);
            return false;
        }
        for (const p of pending) {
            const a = draft.attachments.get(p.uid);
            if (!a || a.image) continue;
            withoutImage(draft, p.uid);
            this.host.editor.dropImage(p.uid);
            this.host.notice(`Image #${p.n} wasn't ready in time, so it was left out.`, "warn");
        }
        return true;
    }

    /** Nothing goes out. The draft comes back unless something new has been typed, which is never replaced. */
    private cancelSubmit(draft: Draft) {
        if (this.host.editor.isEmpty && this.host.line.mode === "prompt") {
            this.host.editor.restore([draft]);
            this.host.line.say("Not sent; your prompt is back", 2000);
        } else this.host.notice("Not sent. What you've typed since stays; the cancelled prompt is in history (↑).", "warn");
        this.host.renderLive();
    }

    completions(): Completions | undefined {
        if (this.host.requests.dialogs.length || this.host.line.mode !== "prompt") return undefined;
        const e = this.host.editor;
        if (this.menuHiddenFor === e.text) return undefined;
        const tok = e.tokenAtCursor();
        if (e.text.startsWith("/") && tok.start === 0 && !e.text.includes(" ")) {
            const q = e.text.slice(1).toLowerCase();
            // The CLI's own commands too, once it has listed them, as the desktop app's menu has (Codex's are skills: in $).
            const listed = this.host.commands();
            const taken = new Set(listed.flatMap((c) => [c.name, ...(c.aliases ?? [])]));
            const provider = this.host.model?.provider;
            const own: Pick<Command, "name" | "description" | "args" | "aliases">[] =
                provider && baseCli(provider) !== "codex" && this.host.cliCommands?.provider === provider
                    ? [...this.host.cliCommands.names].filter((n) => !taken.has(n)).map((n) => ({ name: n, description: `${getProvider(provider)?.name ?? provider}'s own command` }))
                    : [];
            const items = [...listed, ...own]
                .filter((c) => c.name.startsWith(q) || (q.length > 1 && c.name.includes(q)) || c.aliases?.some((a) => a.startsWith(q)))
                .sort((a, b) => Number(!a.name.startsWith(q)) - Number(!b.name.startsWith(q)) || a.name.localeCompare(b.name))
                .slice(0, 8)
                .map((c) => ({ label: "/" + c.name + (c.args ? " " + theme.subtle(c.args) : ""), description: c.description, insert: "/" + c.name + (c.args ? " " : ""), start: 0, end: e.text.length, run: !c.args }));
            if (items.length === 1 && items[0]!.insert.trim() === e.text.trim()) return { items: [] };
            if (this.menuIndex >= items.length) this.menuIndex = 0;
            return { items };
        }
        if (/^\$[a-zA-Z0-9:_-]*$/.test(tok.text) && !/[A-Z]/.test(tok.text)) {
            const q = tok.text.slice(1);
            // Codex's own skills too, once it has listed them.
            const cli = this.host.cliCommands && baseCli(this.host.cliCommands.provider) === "codex" && baseCli(this.host.model?.provider) === "codex" ? [...this.host.cliCommands.names].filter((n) => !this.host.skills.some((s) => s.name === n)).map((n) => ({ name: n, description: "Codex's own skill", userInvocable: true })) : [];
            const found = [...this.host.skills, ...cli]
                .filter((s) => s.userInvocable && (s.name.startsWith(q) || (q.length > 1 && s.name.includes(q))))
                .sort((a, b) => Number(!a.name.startsWith(q)) - Number(!b.name.startsWith(q)) || a.name.localeCompare(b.name))
                .slice(0, 8);
            if (found.length === 1 && found[0]!.name === q) return { items: [] };
            if (this.menuIndex >= found.length) this.menuIndex = 0;
            return { items: found.map((s) => ({ label: "$" + s.name, description: s.description, insert: `$${s.name} `, start: tok.start, end: e.cursor })) };
        }
        if (tok.text.startsWith("@") && tok.text.length >= 1) {
            const q = tok.text.slice(1).replace(/^"/, "");
            // MCP resources first when the query names a server ("github:"), else after a few files.
            const resources = searchResources(this.host.mcp.resourceList(), q, 8).map((r) => ({ label: `@${r.server}:${r.uri}`, description: r.title ?? (r.name !== r.uri ? r.name : r.description), insert: `@${r.mention} `, start: tok.start, end: e.cursor }));
            const files = this.host.files.search(q, 8).map((p) => ({ label: "@" + p, insert: "@" + (p.includes(" ") ? `"${p}"` : p) + (p.endsWith("/") ? "" : " "), start: tok.start, end: e.cursor }));
            const items = (q.includes(":") ? [...resources, ...files] : [...files.slice(0, Math.max(4, 8 - resources.length)), ...resources]).slice(0, 8);
            if (this.menuIndex >= items.length) this.menuIndex = 0;
            return { items };
        }
        return undefined;
    }

    applyCompletion(menu: Completions, enter: boolean) {
        const item = menu.items[this.menuIndex] ?? menu.items[0];
        if (!item) return;
        this.host.editor.replaceRange(item.start, item.end, item.insert);
        this.menuIndex = 0;
        if (enter && item.run) void this.host.submit();
    }
}
