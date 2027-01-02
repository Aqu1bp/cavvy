import { RenderBoundary } from "../ui/ErrorBoundary";
import { createEffect, createMemo, createRenderEffect, createSignal, For, Index, Match, onCleanup, Switch, untrack, useContext, type Accessor } from "solid-js";
import { MarkdownRenderer, type Segment } from "../../lib/markdown";
import { BuiltFromEnd, createReveal, DrawnAgain } from "../../lib/reveal";
import { paint } from "../../lib/stream-dom";
import { openExternal } from "../../lib/platform";
import { openInEditor } from "../../state/actions";
import { linksVersion, paths } from "../../state/filelinks";
import { imagesReady, replyImages, transient } from "../../state/images";
import { setViewedImage } from "../../state/ui";
import { pathScale } from "../../../../src/util/image-scale";
import { CodeBlock } from "./CodeBlock";

function openFile(a: HTMLElement) {
    const n = (v?: string) => (v ? Number(v) : undefined);
    void openInEditor(a.dataset.file ?? "", n(a.dataset.line), { col: n(a.dataset.col) });
}

/** An image in a reply, full size, with the reply's others to step to. Each is shown as it is: already decoded, and an object URL (state/images.ts). */
function viewImage(img: HTMLImageElement) {
    const all = [...(img.closest(".md") ?? img).querySelectorAll<HTMLImageElement>("img.md-img[src]")];
    const images = all.map((i) => ({
        name: i.alt || i.dataset.imageFile?.split("/").pop() || "Image",
        full: i.src,
        preview: i.src,
        size: i.naturalWidth ? { width: i.naturalWidth, height: i.naturalHeight } : undefined,
    }));
    setViewedImage({ images, index: Math.max(0, all.indexOf(img)), from: img });
}

/** Links in rendered markdown open outside the app, never in its window; file links open in the editor; images open full size. */
export function onLinkClick(e: MouseEvent) {
    const img = (e.target as HTMLElement).closest<HTMLImageElement>("img.md-img");
    if (img?.getAttribute("src")) return viewImage(img);
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    if (a.dataset.external) void openExternal(a.getAttribute("href") ?? "");
    else if (a.dataset.file) openFile(a);
}

/**
 * Fills in the images src/transcript/markdown.ts left without a src: local files, read
 * and checked by the server. One the server refused becomes its
 * label; one cut off by a disconnect is asked again once it's back.
 */
function loadImages(root: HTMLElement, load: (path: string) => Promise<string>) {
    for (const img of root.querySelectorAll<HTMLImageElement>("img.md-img[data-image-file]:not([src]):not([data-loading])")) {
        const path = img.dataset.imageFile!;
        img.dataset.loading = "1";
        // A 2× screenshot, drawn as wide as the page it shows rather than at twice that, and so stretched.
        const scale = pathScale(path);
        if (scale > 1) img.addEventListener("load", () => { img.style.maxWidth = `min(100%, ${img.naturalWidth / scale}px)`; }, { once: true });
        load(path).then(
            (src) => {
                img.src = src;
                img.tabIndex = 0;
            },
            (e) => {
                if (transient(e)) return void delete img.dataset.loading;
                const label = document.createElement("span");
                label.className = "md-image";
                label.textContent = img.alt || "image";
                label.title = `${path} couldn't be shown`;
                img.replaceWith(label);
            },
        );
    }
}

function onLinkKey(e: KeyboardEvent) {
    const img = (e.target as HTMLElement).closest<HTMLImageElement>("img.md-img");
    if (img?.getAttribute("src") && e.key === "Enter") {
        e.preventDefault();
        viewImage(img);
        return;
    }
    const a = (e.target as HTMLElement).closest("a");
    if (e.key !== "Enter" || !a?.dataset.file) return;
    e.preventDefault();
    openFile(a);
}

/** With `sessionId`, paths to files in that session's folders become links (see src/transcript/markdown.ts). */
export function Markdown(p: { text: string; streaming?: boolean; class?: string; sessionId?: string; find?: string; /** TextBlock.images. */ images?: Record<string, string> }) {
    return <RenderBoundary raw={() => p.text}><MarkdownContent {...p} /></RenderBoundary>;
}

/** One rendered block. While the reply streams it's updated in place (see lib/stream-dom.ts). */
function HtmlBlock(p: { html: string; live: boolean }) {
    return <div class="md-block" ref={(el) => createRenderEffect(() => paint(el, p.html, p.live))} />;
}

function MarkdownContent(p: { text: string; streaming?: boolean; class?: string; sessionId?: string; find?: string; /** TextBlock.images. */ images?: Record<string, string> }) {
    const r = new MarkdownRenderer();
    // While it streams, the text comes out at an even pace (see lib/reveal.ts),
    // and it reads as streaming until the last of it has.
    const [text, behind] = createReveal(() => p.text, () => Boolean(p.streaming), useContext(DrawnAgain)());
    const live = () => Boolean(p.streaming) || behind();
    let root: HTMLDivElement | undefined;
    const images = createMemo(() => {
        if (!p.sessionId) return undefined;
        const r = replyImages(p.sessionId, p.find);
        onCleanup(r.dispose);
        // (Asked as each is loaded: a copy kept since doesn't draw the reply again.)
        return (path: string) => r.load(path, untrack(() => p.images?.[path]));
    });
    // Unchanged blocks keep their objects; positional owners also keep a growing
    // code block mounted when its source changes. Only a reply
    // with paths in it looks again when what's known changes.
    const segments = createMemo(() => {
        const segs = r.segments(text(), live(), p.sessionId ? paths.lookup(p.sessionId) : undefined);
        if (r.watching) linksVersion();
        return segs;
    });
    // Unknown paths are asked about together, at most every 400ms while the reply streams.
    let timer: ReturnType<typeof setTimeout> | undefined;
    createEffect(() => {
        segments();
        const id = p.sessionId;
        if (!id) return;
        const load = images();
        if (root && load && imagesReady(id)) loadImages(root, load);
        // What's on screen stays known (see lib/pathcache.ts), until the next render or unmount.
        onCleanup(paths.hold(id, r.paths));
        if (!r.pending.size || timer) return;
        timer = setTimeout(
            () => {
                timer = undefined;
                void paths.resolve(id, r.pending);
            },
            live() ? 400 : 0,
        );
    });
    onCleanup(() => clearTimeout(timer));
    const segment = (s: Accessor<Segment>) => {
        const code = createMemo(() => { const part = s(); return part.kind === "code" ? part : undefined; });
        const html = createMemo(() => { const part = s(); return part.kind === "html" ? part : undefined; });
        return <Switch>
            <Match when={code()}>{(c) => <CodeBlock code={c().code} lang={c().lang} streaming={c().open} />}</Match>
            <Match when={html()}>{(h) => <HtmlBlock html={h().html} live={live()} />}</Match>
        </Switch>;
    };
    // A long finished reply in a session opened at its end: its end first (in view), and what's above it after, a step
    // at a time (BuiltFromEnd). Built whole at once, a 60 KB reply was 6,451 elements, 6,401 of them above the view:
    // most of a switch's 67-83 ms on a Mac. Those above go in by the block, kept as they are (<For>) as more come in
    // above them; those from `cut` on are as any reply's (<Index>).
    const built = useContext(BuiltFromEnd);
    const cut = untrack(() => (built.fromEnd() && !live() ? endOf(segments(), BUILT_AT_ONCE) : 0));
    const [above, setAbove] = createSignal(cut);
    if (cut) {
        // A step a frame (about 4 ms of building at most), so what's above is in within a few frames: done in the page's
        // idle time, a Mac had it in only after 2 s (idle periods came seldom), and a reader who scrolled up meanwhile
        // had the rest put in at once under their wheel.
        let frame: number | undefined;
        const step = (now?: number) => {
            frame = undefined;
            // The frame's budget is shared by every reply building at once; a step isn't begun that it wouldn't fit.
            if (now === undefined || building.frame !== now) Object.assign(building, { frame: now, from: performance.now() });
            else if (performance.now() - building.from + building.step > FRAME_BUSY_MS) {
                frame = requestAnimationFrame(step);
                return;
            }
            do {
                const began = performance.now();
                const at = built.whole() ? 0 : endOf(segments().slice(0, untrack(above)), BUILT_A_STEP);
                // The first block in so far stays where it's seen (the end, while it's followed).
                built.keep(root?.firstElementChild, () => setAbove(at));
                building.step = performance.now() - began;
            } while (untrack(above) && performance.now() - building.from + building.step <= FRAME_BUSY_MS);
            if (untrack(above)) frame = requestAnimationFrame(step);
        };
        // Not in the frame that first shows it: its first step's layout would be that frame's (a switch to a session
        // ending in a 60 KB reply: its longest task 43.7 -> 71.3 ms on a Mac). From the frame after.
        // And a task between: what's waiting once that frame is painted (a key, a click) goes before the next frame's
        // step, rather than after it (Chromium runs a frame that's due first).
        let task: ReturnType<typeof setTimeout> | undefined;
        frame = requestAnimationFrame(() => {
            frame = undefined;
            task = setTimeout(() => {
                task = undefined;
                frame = requestAnimationFrame(step);
            }, 0);
        });
        onCleanup(() => clearTimeout(task));
        onCleanup(() => {
            if (frame !== undefined) cancelAnimationFrame(frame);
        });
        createEffect(() => {
            if (built.whole() && untrack(above)) built.keep(root?.firstElementChild, () => setAbove(0));
        });
        // Images in what's come in since are loaded with it.
        createEffect(() => {
            above();
            const id = p.sessionId;
            const load = id ? images() : undefined;
            if (id && root && load && imagesReady(id)) loadImages(root, load);
        });
    }
    return (
        <div ref={root} class={`md ${live() ? "streaming" : ""} ${p.class ?? ""}`} data-find={p.find} onClick={onLinkClick} onKeyDown={onLinkKey}>
            {cut ? <For each={segments().slice(above(), cut)}>{(s) => segment(() => s)}</For> : null}
            <Index each={cut ? segments().slice(cut) : segments()}>{(s) => segment(s)}</Index>
        </div>
    );
}

/** What's built of a long reply first (its HTML and code, in characters), and of what's above it at each step after. */
const BUILT_AT_ONCE = 6_000;
const BUILT_A_STEP = 3_000;
/** Building in a frame stops once it's taken this long (ms): a step is about 3-6 ms (measured, headless). */
const FRAME_BUSY_MS = 4;
/** The frame being built in (its requestAnimationFrame time), since when, and how long the last step took. */
const building = { frame: -1, from: 0, step: 0 };
/** Where the last `chars` characters of blocks start, in `segs` (0: all of it, as it's no more than that, or hardly more). */
function endOf(segs: readonly Segment[], chars: number): number {
    let n = 0;
    for (let i = segs.length - 1; i >= 0; i--) {
        const s = segs[i]!;
        n += s.kind === "html" ? s.html.length : s.code.length;
        if (n >= chars) return i > 1 ? i : 0;
    }
    return 0;
}
