// What the Files tab (FilesPane.tsx) draws a file with. Code is highlighted by the highlighter's worker and drawn only
// where it's in view (rows of one height, no wrapping: a long file costs what a screenful does); an image is shown
// fitted, and a click opens the image viewer.

import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount } from "solid-js";
import type { FileContent } from "@shared/protocol";
import { setViewedImage } from "../state/ui";
import { highlightLineStream } from "../lib/highlight";
import { escapeHtml } from "../lib/markdown";
import { langOf } from "../../../src/util/code-language";
import { columns } from "../lib/diff-window";
import { fromBase64 } from "../lib/attachments";
import { nameOf } from "../lib/inspector";
import "../styles/files.css";

/** Rows drawn past the edges of the view, each way. */
const OVER = 30;
/** A tab's width in columns, as the view draws it (files.css tab-size). */
const TAB = 4;

/** The lines of a text file, drawn where they're in view; `line` (1-based) scrolled to and marked, each time `jump` changes. */
export function Lines(p: { text: string; path: string; line?: number; jump: number }) {
    const lines = createMemo(() => {
        const all = p.text.split("\n");
        if (all.length > 1 && all[all.length - 1] === "") all.pop();
        return all.map((l) => l.replace(/\r$/, ""));
    });
    const width = createMemo(() => {
        let most = 0;
        for (const l of lines()) if (l.length > most || l.includes("\t")) most = Math.max(most, columns(l, TAB));
        return most;
    });
    let scroller!: HTMLDivElement;
    const [top, setTop] = createSignal(0);
    const [height, setHeight] = createSignal(800);
    const [rowH, setRowH] = createSignal(20);
    // Highlighted a part at a time, the first screenful first; plain until each part comes.
    let hl: (string | undefined)[] = [];
    let drawn: string[] = [];
    const [hlv, setHlv] = createSignal(0);
    createEffect(on([() => p.text, () => p.path], ([text, path], was) => {
        // The same file read again (an edit landed): a line that's as it was keeps its colours until the new ones come.
        const now = lines();
        hl = was?.[1] === path ? hl.map((h, i) => (drawn[i] === now[i] ? h : undefined)) : [];
        drawn = now;
        setHlv((n) => n + 1);
        const lang = langOf(path);
        if (!lang) return;
        let coloured = false;
        let current = true;
        const stream = highlightLineStream(text, lang, (from, part) => {
            coloured = true;
            for (let i = 0; i < part.length; i++) hl[from + i] = part[i];
            setHlv((n) => n + 1);
        });
        // None came (it's too long to colour now, or the highlighter failed): the kept ones go too, so the file is
        // drawn one way throughout.
        const none = () => {
            if (!current || coloured) return;
            hl = [];
            setHlv((n) => n + 1);
        };
        stream.done.then(none, none);
        onCleanup(() => {
            current = false;
            stream.cancel();
        });
    }));
    const range = createMemo(() => {
        const n = lines().length;
        const h = rowH();
        const first = Math.max(0, Math.floor(top() / h) - OVER);
        const last = Math.min(n - 1, Math.ceil((top() + height()) / h) + OVER);
        const out: number[] = [];
        for (let i = first; i <= last; i++) out.push(i);
        return out;
    });
    const html = (i: number) => {
        hlv();
        return hl[i] ?? escapeHtml(lines()[i] ?? "");
    };
    onMount(() => {
        const ro = new ResizeObserver(() => {
            setHeight(scroller.clientHeight);
            const row = scroller.querySelector<HTMLElement>(".fv-row");
            if (row?.offsetHeight) setRowH(row.offsetHeight);
        });
        ro.observe(scroller);
        onCleanup(() => ro.disconnect());
    });
    // Another file starts at its top (or at its line, below).
    createEffect(on(() => p.path, () => {
        scroller.scrollTop = 0;
        setTop(0);
    }, { defer: true }));
    // The line asked for, a third of the way down.
    createEffect(on(() => [p.line, p.jump] as const, ([line]) => {
        if (!line) return;
        requestAnimationFrame(() => {
            const row = scroller.querySelector<HTMLElement>(".fv-row");
            const h = row?.offsetHeight || rowH();
            scroller.scrollTop = Math.max(0, (line - 1) * h - scroller.clientHeight / 3);
            setTop(scroller.scrollTop);
        });
    }));
    const digits = () => String(lines().length).length;
    return (
        <div ref={scroller} class="fv-scroll" onScroll={(e) => setTop(e.currentTarget.scrollTop)} tabIndex={0} aria-label={`${nameOf(p.path)}, ${lines().length} lines`}>
            <div class="fv-lines" style={{ height: `${lines().length * rowH()}px`, "--fv-digits": digits(), "--fv-cols": width() }}>
                <div class="fv-win" style={{ transform: `translateY(${(range()[0] ?? 0) * rowH()}px)` }}>
                    <For each={range()}>
                        {(i) => (
                            <div class="fv-row" classList={{ at: p.line === i + 1 }}>
                                <span class="fv-n">{i + 1}</span>
                                <span class="fv-c" innerHTML={html(i)} />
                            </div>
                        )}
                    </For>
                </div>
            </div>
        </div>
    );
}

/** An image file: shown fitted, a click opens it full size. */
export function ImageFile(p: { file: FileContent & { kind: "image" } }) {
    const url = createMemo(() => {
        const u = URL.createObjectURL(new Blob([fromBase64(p.file.data) as BlobPart], { type: p.file.mediaType }));
        onCleanup(() => URL.revokeObjectURL(u));
        return u;
    });
    return (
        <div class="fv-img">
            <img
                src={url()}
                alt={nameOf(p.file.rel)}
                onClick={(e) => {
                    const img = e.currentTarget;
                    setViewedImage({ images: [{ name: nameOf(p.file.rel), full: { mediaType: p.file.mediaType, data: p.file.data }, preview: url(), size: img.naturalWidth ? { width: img.naturalWidth, height: img.naturalHeight } : undefined }], index: 0, from: img });
                }}
            />
        </div>
    );
}
