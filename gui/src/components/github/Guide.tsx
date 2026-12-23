// A guide through a pull request: a model's ordered tour of it, each step with the lines it's about.
import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js";
import { Check, Route, ScanEye, Sparkles } from "lucide-solid";
import type { GhGuideStep, GhPull } from "@shared/protocol";
import { modelName } from "../../lib/model-name";
import { plural } from "../../lib/format";
import { failureOf, guideEntry, markStep, stepsRead, writeGuide, type Place } from "../../state/github";
import { Spinner } from "../ui/bits";
import { FileCard, LayoutPick, MoreFiles, useFiles } from "./Files";
import { Trouble, Waiting, When, Words } from "./bits";

export function Guide(p: { place: Place; pull: GhPull }) {
    const e = createMemo(() => guideEntry(p.place, p.pull.number));
    const files = useFiles(() => p.place, () => p.pull);
    const [failed, setFailed] = createSignal<string>();
    const guide = () => e().data?.guide;
    const writing = () => Boolean(e().data?.writing);
    const write = () => {
        setFailed(undefined);
        writeGuide(p.place, p.pull.number).catch((x) => setFailed(failureOf(x).text));
    };
    createEffect(on(e, (x) => {
        // One being written when this was left: waited for again.
        void (x.at ? Promise.resolve() : x.load()).then(() => { if (x.data?.writing) write(); });
    }));
    const read = () => (guide() ? stepsRead(p.place, p.pull.number, guide()!.at) : []);
    const steps = () => guide()?.steps ?? [];
    const by = createMemo(() => new Map((files().data?.files ?? []).map((f) => [f.path, f])));
    let scroller: HTMLDivElement | undefined;
    const cards: HTMLElement[] = [];
    const go = (i: number) => cards[i]?.scrollIntoView({ block: "start", behavior: document.documentElement.dataset.motion === "instant" ? "auto" : "smooth" });
    const done = (i: number, on: boolean) => {
        markStep(p.place, p.pull.number, guide()!.at, i, on);
        if (on) requestAnimationFrame(() => go(i + 1));
    };
    return (
        <Show when={guide()} fallback={
            <Show when={e().data} fallback={<Show when={e().error} fallback={<div class="gh-files-wait"><Waiting rows={5} /></div>}>{(x) => <Trouble place={p.place} error={x()} retry={() => void e().load()} />}</Show>}>
                <div class="gh-guide-none">
                    <span class="gh-guide-mark"><Route size={24} /></span>
                    <h2>{writing() ? "Writing the guide…" : "Read it in order"}</h2>
                    <p class="gh-dim">{writing() ? `Going through ${plural(p.pull.files, "file")}` : "A guide puts the changes in the order that makes sense, and says what to check."}</p>
                    <Show when={!writing()} fallback={<Spinner size={16} />}><button class="btn btn-primary" onClick={write}><Sparkles size={14} />Write a guide</button></Show>
                    <Show when={failed()}><p class="field-error" role="alert">{failed()}</p></Show>
                </div>
            </Show>
        }>
            {(g) => (
                <div class="gh-guide rv">
                    <aside class="gh-guide-nav">
                        <div class="gh-tree-head"><div class="gh-progress" role="progressbar" aria-label="Steps done" aria-valuemin={0} aria-valuemax={steps().length} aria-valuenow={read().length}><i style={{ width: `${steps().length ? (read().length / steps().length) * 100 : 0}%` }} /></div><span class="gh-tree-count">{read().length} of {steps().length} read</span><span class="grow" /><LayoutPick /></div>
                        <ol><For each={steps()}>{(s, i) => <li><button data-read={read().includes(i()) || undefined} onClick={() => go(i())}><span class="gh-step-n">{read().includes(i()) ? <Check size={12} /> : i() + 1}</span><span>{s.title}</span></button></li>}</For></ol>
                        <p class="gh-guide-by gh-dim">{modelName(g().model)}, <When at={g().at} /><button class="link-btn" disabled={writing()} onClick={write}>{writing() ? "Writing…" : "Rewrite"}</button></p>
                    </aside>
                    <div class="gh-diffs gh-steps" ref={scroller}>
                        <Show when={g().headOid !== p.pull.headOid || g().base !== p.pull.base}><div class="note" data-tone="amber" role="status"><span class="note-body">{g().headOid !== p.pull.headOid ? "New commits were pushed since this was written" : `Written against ${g().base}`}</span><button class="link-btn" disabled={writing()} onClick={write}>{writing() ? "Writing…" : "Rewrite"}</button></div></Show>
                        <Show when={failed()}><div class="note" data-tone="amber" role="alert"><span class="note-body">{failed()}</span></div></Show>
                        <div class="gh-guide-sum"><Words text={g().summary} /></div>
                        <For each={steps()}>{(s, i) => <Step place={p.place} pull={p.pull} step={s} n={i() + 1} fresh={g().headOid === files().data?.headOid && g().base === files().data?.base} files={by()} head={files().data?.headOid ?? ""} read={read().includes(i())} onRead={(on) => done(i(), on)} scroller={() => scroller} ref={(el) => (cards[i()] = el)} />}</For>
                        <MoreFiles of={files().data} url={p.pull.url} />
                    </div>
                </div>
            )}
        </Show>
    );
}

function Step(p: { place: Place; pull: GhPull; step: GhGuideStep; n: number; /** Its hunks are of the commit shown; else whole files are. */ fresh: boolean; files: Map<string, Parameters<typeof FileCard>[0]["file"]>; head: string; read: boolean; onRead: (on: boolean) => void; scroller: () => HTMLElement | undefined; ref: (el: HTMLElement) => void }) {
    const [folds, setFolds] = createSignal<ReadonlyMap<string, boolean>>(new Map());
    const closed = (path: string) => folds().get(path) ?? Boolean(p.step.rest);
    return (
        <section class="gh-step" ref={(el) => p.ref(el)} data-read={p.read || undefined} aria-label={p.step.title}>
            <header><span class="gh-step-n">{p.n}</span><h2>{p.step.title}</h2></header>
            <div class="gh-step-body">
                <Show when={p.step.text}><Words text={p.step.text} /></Show>
                <Show when={p.step.check}><div class="gh-step-check"><ScanEye size={15} aria-label="Worth checking" /><Words text={p.step.check!} /></div></Show>
                <For each={p.step.parts}>{(x) => <Show when={p.files.get(x.path)}>{(f) => <FileCard place={p.place} pull={p.pull} file={f()} head={p.head} hunks={p.fresh ? x.hunks : undefined} closed={closed(x.path)} onToggle={() => setFolds((m) => new Map(m).set(x.path, !closed(x.path)))} scroller={p.scroller} />}</Show>}</For>
                <button class="btn btn-sm gh-step-done" aria-pressed={p.read} onClick={() => p.onRead(!p.read)}><Check size={13} />{p.read ? "Read" : "Mark as read"}</button>
            </div>
        </section>
    );
}
