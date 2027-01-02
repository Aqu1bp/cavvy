import { createEffect, createMemo, createSignal, createUniqueId, For, lazy, on, onCleanup, onMount, Show, Suspense, type JSX } from "solid-js";
import { electron, isMod, machine, mod } from "../lib/platform";
import { ArrowUp, CornerDownRight, KeyRound, ListEnd, Maximize2, Minimize2, Mic, Square, SquareTerminal, Plus, X } from "lucide-solid";
import type { CommandInfo, FollowUpMode, PermissionModeId } from "@shared/protocol";
import { app, awayMachine, clearHomeChoice, connFor, handleFor, homeDraftKey, homeSettings, homeShownMode, homeStartsFrom, modelsFor, reportError, rpc, rpcFor, serversUi, showSending, startPicked, toast, wasDeleted } from "../state/app";
import { far, interrupt, send, setMode } from "../state/actions";
import { prefs } from "../state/prefs";
import { composerAdd, setComposerAdd, focusComposer,modePickerOpen, modelPickerOpen, setModePickerOpen, setModelPickerOpen, setReview, settingsTab, columnHeight, glideDock, shellLayout } from "../state/ui";
import { keymap, matchKey, shortcut, shortcutHint, withShortcut } from "../state/keybindings";
import { eventStrokes } from "../lib/keystrokes";
import type { MatchResult } from "../../../src/keybindings/core";
import { comparison } from "../state/comparison";
import { comparisonAttachmentProblem, enoughModels, type CompareOption } from "../lib/comparison";
import { defaultRef, listedModel } from "../lib/model-catalog";
import { ModelPicker } from "./ModelPicker";
import { startRun } from "./RunSheetSlot";
import { ModePicker } from "./ModePicker";
import { modeOn, nextMode } from "../lib/permission-modes";
import { keysHere, usePane } from "../state/split";
import { InteractionTab } from "./InteractionDock";
import { ComposerBoxContext, type CardTarget, type ComposerBox } from "../lib/card-answer";
import { answerText, composerFileProblem, takesPdf } from "../lib/card-input";
import { ProviderIcon } from "./ui/ProviderIcon";
import { ScheduleTab } from "./ScheduleTab";
import { GoalTab } from "./GoalTab";
import { ComposerMeter } from "./ComposerMeter";
import { refModel } from "../lib/limits";
import { ReviewCommentChips } from "./ReviewCommentChips";
import { takesComments, withComments } from "../../../src/transcript/review-comments";
import { fitComposerBar } from "../lib/composer-fit";
import { plural } from "../lib/format";
import { putOffSignIn, signInCardFor, signInMark, signInPressed } from "../lib/card-keys";
import { reviewComments } from "../state/review-comments";
import { isLongPaste, pastedText, readAttachment, type Attachment } from "../lib/attachments";
import { createLifetimeGuard } from "../lib/lifetime";
import { useSessionDraft } from "../state/session-draft";
import { createComposerDraft } from "../lib/composer-draft";
import { expandedDown, expandedHeight, grow, GROW_MS } from "../lib/composer-size";
import { motionMs } from "./LiveLine";

import { composerStorage } from "../lib/drafts";
import { composingKey, revealMenuOption } from "../lib/composer-menu";
import { argsHint, textPieces } from "../lib/commands";
import { firstSendable, FOLLOW_UP_WORDS, followUpFor, followUpLabels, otherFollowUp } from "../lib/queue";
import { canStop } from "../lib/session-status";
import { listedSchedules } from "../../../src/transcript/notices";
import { QueueTab } from "./QueueTab";
import { sendQueuedNow } from "../state/queue";
import { StashTray } from "./StashTray";
import { StepsTray, stepsTrayShown } from "./StepsTray";
import { completionSource } from "../state/completions";
import { tagsFor } from "../lib/tags-slot";
import type { TagPlace } from "../lib/tags";
import { completionEdit, completionToken, createCompletions, type MenuItem, type MenuStatus } from "../lib/completions";

// Both audio and attachments bring their own preview. Keep that work out of
// a plain text composer and load it only when the respective input is used.
const AttachmentChips = lazy(() => import("./AttachmentChips").then((m) => ({ default: m.AttachmentChips })));
const Dictation = lazy(() => import("./Dictation"));
const ComposerMenu = lazy(() => import("./ComposerMenu"));

/** Joins a composer's draft key and a card's id: that card's answer's draft (below). */
const CARD = "#card:";

/** The field grows with its text in CSS (field-sizing: content, composer.css), where the engine has it. */
const SIZED_BY_CSS = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");

/**
 * A side chat's (SideChatPane), in the side panel: `of`, the session it's about. Its messages go as they're written (no
 * commands); its model is its own. With none open yet (no `sessionId`), sending opens one (`open`), and there's no
 * model or mode to pick until then.
 */
export interface ComposerAside {
    of: string;
    open?: (text: string, attachments: Attachment[], settled: (id: string, sent: boolean) => void) => Promise<boolean>;
}

export function Composer(p: { sessionId?: string; placeholder?: string; autofocus?: boolean; variant?: "home" | "session"; aside?: ComposerAside; /** A row at the top of the card (Home: trusting the folder). */ lead?: JSX.Element; /** Under the card, at its far end (Home: the composer's prefixes). */ under?: JSX.Element; /** Home: sending to several models at once. */ compare?: CompareOption; /** Home: told what's in the box each time it changes. */ onText?: (text: string) => void }) {
    /** The last @ search asked MCP servers too, so its empty state says so. */
    const [searchedResources, setSearchedResources] = createSignal(false);
    const whileMounted = createLifetimeGuard();
    let ta: HTMLTextAreaElement | undefined;
    let fileInput: HTMLInputElement | undefined;
    let box: HTMLDivElement | undefined;
    let root: HTMLDivElement | undefined;
    let bar: HTMLDivElement | undefined;
    // Tight, the controls give way a step at a time (lib/composer-fit.ts).
    onMount(() => onCleanup(fitComposerBar(bar!)));
    /** The request card up over the box that takes its words (lib/card-answer.ts): what's sent goes to it. */
    const [cardTarget, setCardTarget] = createSignal<CardTarget>();
    /** What's typed goes to that card now, `!` included. */
    const answering = cardTarget;
    const baseKey = () => p.sessionId ?? (p.aside ? `aside:${p.aside.of}` : homeDraftKey());
    /** The session whose machine it's on: a side chat not open yet is on its session's. */
    const onId = () => p.sessionId ?? p.aside?.of;
    // A card's answer is a draft of its own: an unfinished message waits under it, and what's typed for a card that
    // went (answered or skipped) doesn't come back for the next one or as a message.
    const draftKey = () => (cardTarget() ? `${baseKey()}${CARD}${cardTarget()!.id}` : baseKey());
    const draftGone = (key: string) => {
        const at = key.indexOf(CARD);
        if (at < 0) return wasDeleted(key);
        const session = key.slice(0, at);
        const id = key.slice(at + CARD.length);
        return wasDeleted(session) || !handleFor(session)?.view.state.interactions.some((i) => i.id === id);
    };
    // In a split (state/split.ts), focus and the pickers opened from the keyboard are the focused pane's.
    const pane = usePane();
    // Each window showing a card clears its answer when the card goes: no marker needed against another's edit.
    const draft = createComposerDraft(draftKey, draftGone, (key) => key.includes(CARD));
    const { text, setText, attachments, setAttachments } = draft;
    const [menu, setMenu] = createSignal<MenuItem[]>([]);
    const [menuSel, setMenuSel] = createSignal(0);
    const [menuDismissedFor, setMenuDismissedFor] = createSignal<string>();
    const [dragging, setDragging] = createSignal(false);
    /** dragenters less dragleaves: entering a child comes before leaving its parent, so it's 0 only once the drag is out. */
    let dragDepth = 0;
    const [sending, setSending] = createSignal(false);
    let histIdx = -1;
    let historyDraft = "";
    const menuId = `composer-menu-${createUniqueId()}`;
    let menuList: HTMLDivElement | undefined;
    const [menuStatus, setMenuStatus] = createSignal<MenuStatus>();
    const menuOpen = () => menu().length > 0 || !!menuStatus();
    /** Commands and skills to highlight in the draft. */
    const [known, setKnown] = createSignal<CommandInfo[]>([]);

    const h = () => handleFor(p.sessionId);
    const st = () => h()?.view.state;
    /** The folder its @ menu searches: the session's, a side chat's session's, or Home's. */
    const cwd = () => st()?.cwd ?? (p.aside ? handleFor(p.aside.of)?.view.state.cwd : app.homeCwd);
    type SpeechPlace = { key: string; folder?: string; text: string; start: number; end: number };
    const [dictating, setDictating] = createSignal<SpeechPlace>();
    function dictate() {
        if (!ta || answering() || sending()) return;
        dismissMenu();
        setDictating({ key: draftKey(), folder: cwd(), text: text(), start: ta.selectionStart, end: ta.selectionEnd });
    }
    // A parked pane is still mounted. Its portal and microphone must not survive it.
    const here = (target: SpeechPlace) => target.key === draftKey() && target.folder === cwd() &&
        !pane.parked() && !settingsTab() && !sending() && !answering();
    if (electron?.speech) createEffect(() => {
        const target = dictating();
        if (target && !here(target)) setDictating(undefined);
    });
    const busy = () => Boolean(st()?.busy);
    // Home's are its machine's (another's, in a folder of its).
    const settings = () => (p.sessionId ? app.settings : homeSettings());
    /**
     * The model a new session starts on: the saved default, or what's picked with none (Automatic) when there's none or
     * it names a provider that was removed or turned off. A session's own comes from it.
     */
    const savedRef = () => defaultRef(settings(), modelsFor(p.sessionId));
    /** Whose modes it offers: its model's, or every one for a comparison of several. */
    const provider = () => (!p.sessionId && p.compare && comparison.picks() ? undefined : (st()?.model?.provider ?? savedRef()?.split(":")[0]));
    // Home's: the one picked there, else what its server says a session in that folder starts in (an older one: the default).
    const mode = (): PermissionModeId => st()?.mode ?? modeOn((p.sessionId ? undefined : homeShownMode()) ?? settings().defaultMode ?? "default", provider());
    // An open session reports its own machine's policy, which can differ from this window's.
    const bypassAllowed = () => Boolean(p.sessionId ? st()?.bypassAllowed : settings().allowBypass);
    // A side chat runs no shell lines: what's written is what's asked.
    const shell = () => !p.aside && !answering() && text().startsWith("!");
    /** Review comments left in this session's diff; they go with the next message. */
    const comments = () => (p.sessionId && !wasDeleted(p.sessionId) ? reviewComments.list(p.sessionId) : []);
    /** A command or a shell line doesn't take them: they wait for the next message. */
    const holdsComments = () => !takesComments(text());
    /** Compare is only available on Home in a Git project. */
    const runPicks = () => (!p.sessionId && p.compare ? comparison.picks() : undefined);
    const runProblem = createMemo(() => runPicks() && comparison.problem(p.compare!));
    /** The text runs past the box's modest height (composer.css), so it scrolls: the expand button shows. */
    const [overflows, setOverflows] = createSignal(false);
    /** Opened large (the expand button or its key) until it's closed, sent, or another draft is shown. */
    const [expanded, setExpanded] = createSignal(false);
    /** The text's height when it was opened large: the large size is never less. */
    let least = 0;
    /** The text's height at the large size (lib/composer-size): up from the window's foot to near the column's top, or (Home) down to near the page's foot. */
    const largeHeight = () => {
        if (!ta || !root) return least;
        const stage = root.closest(".stage, .home");
        if (stage) return expandedHeight({ text: ta.offsetHeight, top: root.getBoundingClientRect().top, columnTop: stage.getBoundingClientRect().top, column: (!p.aside && shellLayout().column.h) || stage.clientHeight, least });
        const page = document.documentElement;
        return expandedDown({ text: ta.offsetHeight, bottom: root.getBoundingClientRect().bottom, pageBottom: page.getBoundingClientRect().bottom, least });
    };
    const resize = () => {
        if (!ta) return;
        if (expanded()) {
            ta.style.height = `${largeHeight()}px`;
            return;
        }
        // Sized by its text in CSS where it can be (composer.css): nothing laid out here at each key. Measured there,
        // in a frame of its own, a key's letter was drawn a frame late about half the time (headless, Event Timing).
        if (SIZED_BY_CSS) {
            ta.style.height = "";
            if (atMost) setOverflows(ta.scrollHeight > ta.clientHeight + 1);
            return;
        }
        ta.style.height = "auto";
        // Up to the modest height composer.css gives it; past that it scrolls.
        ta.style.height = `${ta.scrollHeight}px`;
        setOverflows(ta.scrollHeight > ta.clientHeight + 1);
    };
    /** At its modest height's cap (a ResizeObserver says, below): only then can more text overflow it, and is it measured. */
    let atMost = false;
    const atCap = (field: HTMLTextAreaElement) => {
        if (!SIZED_BY_CSS || expanded()) return;
        const cap = parseFloat(getComputedStyle(field).maxHeight);
        atMost = Number.isFinite(cap) && field.offsetHeight >= cap - 1;
        setOverflows(atMost && field.scrollHeight > field.clientHeight + 1);
    };
    // What will run, in color: while the text has a /command or a $skill, a layer behind it draws the same lines with
    // them in the accent and what the command takes after it, and the textarea's own letters go clear. The caret,
    // selection, typing and spellcheck stay the textarea's.
    let mirror: HTMLDivElement | undefined;
    /** Where what's tagged is looked up. */
    const place: TagPlace = { key: () => `${onId() ?? homeDraftKey()}\n${cwd()}`, call: (m, q) => rpcFor(onId()).call(m, { ...q, cwd: cwd()! }) };
    const marked = createMemo(() => {
        if (shell()) return undefined;
        const tags = tagsFor(text());
        const cut = textPieces(text(), known());
        const pieces = tags && cwd() ? tags.withTags(cut, tags.liveTags(text(), place)) : cut;
        return pieces.some((piece) => piece.kind) ? { pieces, hint: argsHint(text(), known()) } : undefined;
    });
    /** The layer as wide as the text's lines (a scrollbar takes from them), as tall as the field, and scrolled with it. */
    const syncMirror = () => {
        if (!mirror || !ta) return;
        mirror.style.width = `${ta.clientWidth}px`;
        mirror.style.height = `${ta.clientHeight}px`;
        mirror.scrollTop = ta.scrollTop;
    };
    createEffect(on(marked, syncMirror));
    /** The field scrolled or changed size: the layer goes with it, and the field is marked while it's scrolled, since
     *  only then is its top faded (composer.css). Where it's scrolled to is read first, while it's still laid out, and
     *  the mark made last, after what else is measured here (`first`): it restyles the field. */
    const fieldMoved = (first?: () => void) => {
        const scrolled = ta!.scrollTop > 0;
        first?.();
        syncMirror();
        ta!.toggleAttribute("data-scrolled", scrolled);
    };
    onMount(() => {
        if (!ta || typeof ResizeObserver === "undefined") return;
        const field = ta;
        const observer = new ResizeObserver(() => fieldMoved(() => atCap(field)));
        observer.observe(field);
        onCleanup(() => observer.disconnect());
    });
    /** Opens the large size or closes it: laid out at once, drawn growing from where it was (lib/composer-size), the conversation gliding with it. */
    const toggleExpanded = (open = !expanded()) => {
        if (!ta || !box || open === expanded()) return;
        const from = box.getBoundingClientRect().height;
        // Its height as shown, not the taller one asked for that composer.css caps: what it grows from.
        least = ta.offsetHeight;
        ta.style.height = `${least}px`;
        setExpanded(open);
        resize();
        // Closed with the caret at the end: the end is what shows.
        if (!open && ta.selectionEnd === text().length) ta.scrollTop = ta.scrollHeight;
        if (p.variant !== "home") glideDock();
        grow(box, from, box.offsetHeight, "bottom", motionMs(GROW_MS));
        ta.focus();
    };

    // Sized by CSS, a key needs nothing more unless it's at its cap (then whether it overflows, a frame later).
    createEffect(on([draftKey, text], () => {
        if (!SIZED_BY_CSS || atMost || expanded() || ta?.style.height) requestAnimationFrame(resize);
    }));
    // Every change, whatever made it: typing, history, a send clearing the box.
    createEffect(() => p.onText?.(text()));
    // The modest height is a few lines of the text size, or a share of the column: either changing moves it.
    createEffect(on([columnHeight, () => prefs.fontSize], () => requestAnimationFrame(resize), { defer: true }));
    // Large, it keeps its top where it is as what's above or in the box comes and goes (the tray, a request, attachments).
    createEffect(() => {
        if (!expanded() || !root || typeof ResizeObserver === "undefined") return;
        let frame = 0;
        const ro = new ResizeObserver(() => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(resize);
        });
        ro.observe(root);
        onCleanup(() => {
            ro.disconnect();
            cancelAnimationFrame(frame);
        });
    });
    // A message is held because the session's CLI account was removed (#410): the model picker opens on its accounts.
    createEffect(on(() => st()?.accountNeeded, (provider, was) => {
        if (!provider || provider === was) return;
        // Another machine's session opened here: its accounts are that machine's, picked in a window there.
        const away = awayMachine(p.sessionId);
        if (away !== undefined) return toast(`Pick its account on ${away || "this computer"}`, "warn", { label: "Go there", run: () => void serversUi().then((m) => m.switchMachine(away || undefined, p.sessionId), reportError) });
        setModelPickerOpen(true);
    }, { defer: true }));
    useSessionDraft({
        handle: h, draft, answering, sending, rpc, reviewComments,
        // Restoring a message shouldn't steal focus from Settings.
        restored: () => requestAnimationFrame(() => {
            resize();
            if (!settingsTab() && pane.focused()) ta?.focus();
        }),
    });
    // Not while Settings covers it (App.tsx keeps it mounted there).
    createEffect(on(focusComposer, () => requestAnimationFrame(() => !settingsTab() && pane.focused() && ta?.focus()), { defer: true }));

    /** Takes focus on the next frame, as on opening, unless something else is being typed in or a dialog is open. */
    const focusSoon = () => {
        const frame = requestAnimationFrame(() => {
            if (settingsTab() || !pane.focused() || window.matchMedia("(max-width: 760px)").matches) return;
            const active = document.activeElement;
            if (active !== ta && active?.matches("input, textarea, select, [contenteditable='true']")) return;
            if (document.querySelector('[role="dialog"]')) return;
            ta?.focus();
        });
        onCleanup(() => cancelAnimationFrame(frame));
    };
    createEffect(on(draftKey, () => {
        setExpanded(false);
        histIdx = -1;
        historyDraft = "";
        dismissMenu();
        setMenuDismissedFor(undefined);
        focusSoon();
    }));
    // Back from Settings, which keeps this mounted under it, or shown again after being kept out of sight (Panes.tsx):
    // focused as when it opened.
    createEffect(on(settingsTab, (tab, was) => { if (was && !tab) focusSoon(); }, { defer: true }));
    // Chromium can keep ticking a focus fade under content-visibility: hidden, even one marked finished.
    // A switch can park the pane on either side of transitionrun. Keep the fade until transitionend so
    // switching never has to ask the page for its animations.
    let focusFade: Animation | undefined;
    const onFade = (e: TransitionEvent & { animation?: Animation }) => {
        if (e.target !== box || e.propertyName !== "box-shadow") return;
        if (e.type === "transitionend") focusFade = undefined;
        else if (pane.parked()) e.animation?.cancel();
        else focusFade = e.animation;
    };
    createEffect(on(pane.parked, (parked, was) => {
        if (parked) {
            focusFade?.cancel();
            focusFade = undefined;
        } else if (was) focusSoon();
    }, { defer: true }));
    createEffect(() => {
        const selected = menuSel();
        const items = menu();
        const frame = requestAnimationFrame(() => {
            const option = menuList?.children[selected] as HTMLElement | undefined;
            if (items.length && menuList && option) revealMenuOption(menuList, option);
        });
        onCleanup(() => cancelAnimationFrame(frame));
    });
    // ---- menus: /commands at the start, @files and $skills at the cursor
    const completions = createCompletions({
        // Local file lists can be large. A typing burst needs just its last lookup.
        mode: "debounce",
        known: setKnown,
        show({ items, status, resources }) {
            setMenu(items);
            setMenuStatus(status);
            setSearchedResources(!!resources);
            setMenuSel(0);
        },
    });
    const dismissMenu = completions.dismiss;
    const token = () => ta && completionToken(text(), ta.selectionStart ?? text().length);
    const updateMenu = (refresh = true) => completions.update(answering() || menuDismissedFor() === text() ? undefined : token(), refresh);
    onCleanup(completions.dispose);
    // Home retains the draft while changing projects or machines. Retire old
    // suggestions immediately, even if commands.list has not answered.
    createEffect(on(() => completionSource(p.sessionId, p.aside?.of), (source) => {
        const active = completions.active();
        if (completions.connect(source) && (active || token()?.kind !== "mention")) updateMenu(false);
    }));

    const apply = (item: MenuItem, run: boolean) => {
        const t = token();
        if (!ta || !t) return;
        const { insert, at } = completionEdit(item, t, text());
        // Enter can run a complete command with no arguments. A click fills it in.
        const runs = run && item.kind === "command" && !item.mention && !item.cmd.args && text() === `/${item.cmd.name}`;
        if (t.kind === "mention") tagsFor("@")?.picked(place, insert);
        dismissMenu();
        if (runs) void submit();
        else {
            setText(text().slice(0, t.start) + insert + text().slice(t.end));
            requestAnimationFrame(() => {
                ta?.setSelectionRange(at, at);
                if (t.kind === "mention") updateMenu();
            });
        }
        ta.focus();
    };

    // ---- sending
    /** The session's model takes a message while its turn runs (an agent CLI may not: then every message is queued). */
    const steers = () => st()?.model?.steers !== false;
    /** What a message sent now does while a turn runs: the setting, or with `opposite` (the steer-or-queue key, mod-click) the other. */
    const followUp = (opposite = false): FollowUpMode => followUpFor(app.settings.followUpBehavior, opposite, steers());
    /** mod+shift held in the box: the send button shows the other. */
    const [flipped, setFlipped] = createSignal(false);
    const shown = () => followUp(flipped());
    const composerBox: ComposerBox = {
        text,
        attachments,
        offer: (target) => {
            setCardTarget(() => target);
            return () => setCardTarget((t) => (t === target ? undefined : t));
        },
        send: () => submit(),
        focus: () => ta?.focus(),
    };
    const submit = async (opposite = false) => {
        if (connFor(onId()) !== "open") return toast("Not sent: not connected");
        const t = text();
        if (!canSend() || sending()) return;
        // The card that's up takes what's in the box as its answer, not the agent.
        const card = answering();
        if (card && blocked()) return toast(blocked()!, "warn");
        const picks = runPicks();
        if (runProblem()) return toast(runProblem()!, "warn");
        setSending(true);
        const submitted = draft.capture();
        const { attachments: atts } = submitted.draft;
        const sessionId = p.sessionId;
        const home = app.homeCwd;
        const sentComments = sessionId && !card && !holdsComments() ? [...comments()] : [];
        const message = withComments(t, sentComments);
        // A toast retry may finish after Home has unmounted too.
        const resizeAfterSend = whileMounted(() => requestAnimationFrame(resize));
        // Sent, the box closes: not if a newer draft is in it by then (typed, maybe opened large, while this went).
        const collapseSent = () => { if (draft.holds(submitted)) setExpanded(false); };
        const sent = () => {
            collapseSent();
            draft.clearSent(submitted);
            resizeAfterSend();
        };
        const finish = whileMounted((ok: boolean | "command") => {
            setSending(false);
            if (!ok) return;
            histIdx = -1;
            dismissMenu();
            requestAnimationFrame(resize);
        });
        // A plain message to a session that isn't working: on screen at once, the box cleared, as its turn will be; put
        // back if the send fails.
        const quick = !card && !picks && sessionId && !busy() && !atts.length && !sentComments.length && !message.trimStart().startsWith("/") && !shell() ? showSending(sessionId, message) : undefined;
        if (quick) sent();
        const opening = p.aside && !sessionId ? p.aside.open : undefined;
        // Compare is offered on the window's own Home. Keep a later choice when its sheet closes.
        const start = picks ? startPicked(home, undefined) : undefined;
        const ran = picks && { path: app.homeCwd!, models: [...picks], text: t, attachments: atts, mode: mode(), from: homeStartsFrom() };
        // A first comparison can still be loading its view. Don't send the old prompt or selection after leaving Home.
        const currentRun = () => Boolean(ran && draft.holds(submitted) && picks === runPicks() && !runProblem() && canSend()
            && app.homeCwd === home && homeStartsFrom() === ran.from && mode() === ran.mode && connFor(onId()) === "open");
        const ok = card ? await card.answer(t, [...atts]).catch(() => false) : ran ? await startRun(ran, currentRun) : opening ? await opening(message, atts, (id, sent) => draft.openedChat(submitted, id, sent)) : await send(message, atts, { followUp: busy() ? followUp(opposite) : undefined, ...(p.aside ? { to: { id: sessionId } } : {}), sent, accepted: (id) => {
            if (!wasDeleted(id) && t.trim()) composerStorage.remember(id, t);
            // While what was sent is still in the box: not once it's cleared (quick), from the toast's retry, or on another
            // project's Home gone to meanwhile.
            if (!quick && sending() && (sessionId || (!app.activeId && app.homeCwd === home))) draft.moveTyped(submitted, sessionId ? submitted.key : id);
            // Sent: out of the box and the diff. Ones added meanwhile stay for the next message.
            if (sentComments.length) reviewComments.removeSent(id, sentComments);
        } });
        if (quick) {
            // Answered: its turn came with the answer (it's in its place now), or none will (it went in a queue).
            quick(Boolean(ok));
            if (!ok) draft.putBack(submitted);
        }
        if (ok) {
            if (ran) {
                comparison.sent(submitted.key, picks!, t);
                clearHomeChoice(ran.path, undefined, { start });
            }
            collapseSent();
            if (ran) draft.clearHome(submitted);
            else draft.clearSent(submitted, ok === "command");
            if (ok === "command" && t.trim() && !atts.length) {
                if (!wasDeleted(submitted.key)) composerStorage.remember(submitted.key, t);
            }
        }
        finish(ok);
    };

    /** A prompt was put away or brought back: the box as a fresh draft shows it, with the focus. */
    const afterStash = () => {
        histIdx = -1;
        setExpanded(false);
        setMenuDismissedFor(undefined);
        dismissMenu();
        requestAnimationFrame(() => {
            resize();
            ta?.focus();
        });
    };
    /** The stash key: the prompt is put away, on top of the others; with nothing written, the newest comes back. */
    const stashKey = () => {
        // A send under way clears what it sent: put away meanwhile, that prompt would stay stashed after it went.
        if (sending()) return;
        const done = text().trim() || attachments().length ? draft.pushStash() : draft.takeStash();
        if (done === "full") toast("Stash is full", "warn");
        else if (done) afterStash();
    };
    /** One picked from the stashed list: it comes back, and what's written is stashed in its place. */
    const restoreStash = (item: ReturnType<typeof draft.stashes>[number]) => {
        if (!sending() && draft.takeStash(item)) afterStash();
    };
    const discardStash = (item: ReturnType<typeof draft.stashes>[number]) => {
        const undo = draft.dropStash(item);
        if (!undo) return;
        toast("Stash discarded", "info", { label: "Undo", run: undo });
        // The last one gone, its list goes with it: back to the box.
        if (!draft.stashes().length) requestAnimationFrame(() => ta?.focus());
    };

    /** Adds a line where the caret is, keeping the box's own undo. */
    const newline = () => {
        if (!ta) return;
        if (!document.execCommand?.("insertText", false, "\n")) ta.setRangeText("\n", ta.selectionStart, ta.selectionEnd, "end");
        setText(ta.value);
        requestAnimationFrame(resize);
    };

    const onKeyDown = (e: KeyboardEvent) => {
        if (composingKey(e)) return;
        const items = menu();
        // Enter on the / and @ menu takes the suggestion, whatever Enter is bound to (a modified Enter goes by its binding).
        if (items.length && e.key === "Enter" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            apply(items[menuSel()] ?? items[0]!, true);
            return;
        }
        // A menu with nothing to pick (a status line) only takes the key that closes it.
        const closesStatus = !items.length && menuOpen() && eventStrokes(e).some((id) => keymap().table.get("Autocomplete")?.get(id) === "autocomplete:dismiss");
        const r: MatchResult = closesStatus ? { kind: "action", action: "autocomplete:dismiss", context: "Autocomplete", abandoned: 0 } : matchKey(e, items.length ? ["Autocomplete", "Chat", "Global"] : ["Chat", "Global"]);
        if (r.kind !== "action") return;
        const history = composerStorage.history(draftKey());
        switch (r.action) {
            case "autocomplete:dismiss":
                if (!menuOpen()) return;
                e.preventDefault();
                // Not also a way out of the view behind.
                e.stopPropagation();
                setMenuDismissedFor(text());
                dismissMenu();
                return;
            case "autocomplete:previous":
            case "autocomplete:next":
                if (!items.length) return;
                e.preventDefault();
                setMenuSel((s) => (s + (r.action === "autocomplete:next" ? 1 : -1) + items.length) % items.length);
                return;
            case "autocomplete:accept":
                if (!items.length) return;
                e.preventDefault();
                apply(items[menuSel()] ?? items[0]!, false);
                return;
            case "chat:cycleMode":
                e.preventDefault();
                // A side chat not opened yet has no mode to change.
                if (p.aside && !p.sessionId) return;
                void setMode(nextMode(mode(), bypassAllowed(), provider()), p.sessionId);
                return;
            case "chat:submit":
                e.preventDefault();
                // Sending with the menu open takes the suggestion (and runs a command typed in full).
                if (items.length) return apply(items[menuSel()] ?? items[0]!, true);
                void submit();
                return;
            case "chat:newline":
                e.preventDefault();
                newline();
                return;
            case "chat:expand":
                e.preventDefault();
                toggleExpanded();
                return;
            case "chat:stash":
                // The key is taken either way: with nothing to stash it isn't the browser's Save.
                e.preventDefault();
                stashKey();
                return;
            case "chat:submitOtherWay":
                // While a turn runs, with the / and @ menu open too: the message goes the other way, or the first queued one
                // now. With none running (it may have just ended) there's one way: it's sent.
                if (!busy() && !hasContent()) return;
                e.preventDefault();
                if (hasContent()) void submit(true);
                else sendFirstQueued();
                return;
            case "app:interrupt":
                // Not while it asks something: Esc is then the card's, which says so (with nothing typed here it
                // denies it: lib/card-keys.ts), and never stops the whole turn in its place.
                if (!canStop(st()) || (p.sessionId && busy() && !working())) return;
                e.preventDefault();
                interrupt(p.sessionId);
                return;
            case "history:previous":
                if ((text() && !(histIdx >= 0 && (ta?.selectionStart ?? 0) === 0)) || !history.length) return;
                e.preventDefault();
                if (histIdx < 0) historyDraft = text();
                histIdx = histIdx < 0 ? history.length - 1 : Math.max(0, histIdx - 1);
                setText(history[histIdx]!);
                requestAnimationFrame(resize);
                return;
            case "history:next":
                if (histIdx < 0 || (ta?.selectionStart ?? 0) !== text().length) return;
                e.preventDefault();
                histIdx = histIdx + 1 >= history.length ? -1 : histIdx + 1;
                setText(histIdx < 0 ? historyDraft : history[histIdx]!);
                requestAnimationFrame(resize);
                return;
        }
    };

    // ---- attachments: any file (sorted by what's in it, see lib/attachments), and long pastes
    const addFiles = async (files: FileList | File[]) => {
        for (const f of Array.from(files)) {
            const a = await readAttachment(f, attachments());
            setAttachments((list) => [...list, a]);
        }
    };
    const onPaste = (e: ClipboardEvent) => {
        const files = Array.from(e.clipboardData?.files ?? []);
        if (files.length) {
            e.preventDefault();
            void addFiles(files);
            return;
        }
        const pasted = e.clipboardData?.getData("text/plain") ?? "";
        // A long paste becomes a file, but for a card whose answer can't take one.
        if (isLongPaste(pasted) && (!answering() || answering()!.attach)) {
            e.preventDefault();
            setAttachments((list) => [...list, pastedText(pasted, list)]);
        }
    };
    /** A "Pasted text" chip back into the box as plain text, where the cursor is. */
    const toText = (i: number) => {
        const a = attachments()[i];
        if (a?.kind !== "text") return;
        setAttachments((list) => list.filter((_, j) => j !== i));
        const at = ta?.selectionStart ?? text().length;
        setText((t) => t.slice(0, at) + a.text + t.slice(ta?.selectionEnd ?? at));
        requestAnimationFrame(() => {
            resize();
            ta?.focus();
        });
    };
    // Sent here from elsewhere (the terminal's Add to chat).
    createEffect(on(composerAdd, (a) => {
        if (!a || a.sessionId !== p.sessionId) return;
        setComposerAdd(undefined);
        // A question of its own: what was being written is put away, to come back after it (or kept above it, where the stash is full).
        if (a.fresh && !sending() && (text().trim() || attachments().length) && draft.pushStash() !== "full") afterStash();
        if (a.attach) setAttachments((list) => [...list, a.attach!(list)]);
        else setText((t) => (t.trim() ? `${t.trimEnd()}\n\n` : "") + a.text);
        requestAnimationFrame(() => (resize(), ta?.focus()));
    }));
    /** The model this message goes to: the session's, or (Home) the one a new session starts with. */
    const model = createMemo(() => st()?.model ?? listedModel(savedRef(), modelsFor(p.sessionId)));
    // A comparison checks the selected models instead of the default.
    const readsPdf = () => Boolean(runPicks()) || takesPdf(model(), answering());
    const blocked = createMemo(() => {
        const files = attachments();
        if (!files.length) return;
        const refs = runPicks();
        return refs ? comparisonAttachmentProblem(files, refs, modelsFor(undefined)) : composerFileProblem(files, model(), answering());
    });

    const sendFirstQueued = () => {
        const s = st();
        const i = s && p.sessionId ? firstSendable(s.queuedModes ?? s.queued.map(() => "steer" as const), busy()) : -1;
        const queueId = i >= 0 ? s!.queueIds[i] : undefined;
        if (queueId === undefined) return;
        void sendQueuedNow(p.sessionId!, queueId).catch(reportError);
    };

    const placeholder = () => {
        if (cardTarget()) return cardTarget()!.placeholder;
        if (shell()) return "Run a shell command";
        // A message doesn't wait for an idle compaction: it stops it and goes.
        if (busy() && st()?.activity?.idle) return "Send to stop compacting…";
        if (busy()) return labels().placeholder;
        return p.placeholder ?? "Ask, plan, or describe a change…";
    };
    // Review comments don't go with a card's answer: alone, they're no answer.
    const hasContent = () => Boolean(answerText(text(), answering()) || attachments().length || (!answering() && comments().length));
    /** While a turn runs: what Enter does now and what the steer-or-queue key does, in the box and on the send button. */
    const labels = () => followUpLabels({ mode: followUp(), steers: steers(), send: prefs.enterSends ? "Enter" : `${mod}+Enter`, other: shortcut("chat:submitOtherWay"), click: `${mod}-click`, who: st()?.model?.providerName });
    const sendTitle = () => answering()?.send ?? labels().title;
    /**
     * What the send button does, as a hint over it while it's pointed at (or focused): with a turn running, the key
     * that sends this way and the one that sends the other; with nothing written, the key that stops it.
     */
    const sendHint = (): [string, string][] | undefined => {
        if (runPicks() || connFor(onId()) !== "open") return undefined;
        if (answering() && hasContent()) return [[prefs.enterSends ? "Enter" : `${mod} Enter`, answering()!.send]];
        if (canStop(st()) && !hasContent()) {
            const k = shortcut("app:interrupt");
            return [[k === "Esc" ? "esc" : k ?? "", busy() ? "Stop" : "Pause the goal"]];
        }
        if (!busy()) return undefined;
        const enter = prefs.enterSends ? "Enter" : `${mod} Enter`;
        // Nothing to steer with: Enter queues, and no key does otherwise.
        if (!steers()) return [[enter, FOLLOW_UP_WORDS.queue]];
        const other = otherFollowUp(shown());
        const otherKey = shortcutHint("chat:submitOtherWay");
        return [[enter, FOLLOW_UP_WORDS[shown()]], [otherKey || `${mod}-click`, FOLLOW_UP_WORDS[other]]];
    };
    // An answer can also be sent from its card. Explain a blocked file the same way from either button.
    const canSend = createMemo(() => hasContent() && (Boolean(answering()) || !blocked()));
    // The pickers open from their own button, left-aligned with it (design/glass placePop), above it: the composer is
    // at the column's foot, on Home too. Each flips if there's no room.
    const menuSide = () => "top" as const;
    const interactions = () => st()?.interactions ?? [];
    /** A sign-in's card is up for this put-off row: the row isn't shown beside its own card. */
    const signInCardUp = (watchId: string) => interactions().some((i) => i.kind === "signin" && signInCardFor(watchId, i));
    const laterSignIns = () => (p.sessionId ? st()?.watches?.filter((w) => w.kind === "sign-in" && !signInCardUp(w.id)) ?? [] : []);
    /** A tray sits on the box: its top corners square off to meet it. */
    const attached = () => Boolean((p.sessionId && h() && stepsTrayShown(p.sessionId, h()!.view)) || (p.sessionId && st()?.queued.length) || laterSignIns().length);
    /** A turn runs, and no request card is up: what it's doing is the turn's live line (LiveLine.tsx), not a row here. */
    const working = () => Boolean(p.sessionId && busy() && !interactions().length && !far.asks?.(p.sessionId));

    // The model (with its effort) and the permission mode, in the card's bar; and the context.
    // Worked out once, here: a prop like `open={a() && b()}` makes a memo each time it's read, and the pickers read it
    // from their listeners too (a click, the page's pointerdown), where nothing owns it: each was kept for good, and with
    // it this composer and its conversation (ui/Popover.tsx).
    const modelOpen = createMemo(() => modelPickerOpen() && keysHere(pane));
    const modeOpen = createMemo(() => modePickerOpen() && keysHere(pane));
    const pickers = () => (
        // A side chat not opened yet: its model and mode come with it.
        <Show when={!p.aside || p.sessionId}>
            <ModelPicker
                sessionId={p.sessionId} ownOnly={Boolean(p.aside)} current={st()?.model} currentRef={savedRef()} open={modelOpen()} setOpen={setModelPickerOpen} placement={menuSide()} compare={p.sessionId ? undefined : p.compare}
                effort={st() ? st()!.effort : settings().effort} fast={st() ? st()!.fastMode : settings().fastMode} busy={st()?.busy && !st()?.activity?.idle}
            />
            <ModePicker sessionId={p.sessionId} mode={mode()} bypassAllowed={bypassAllowed()} provider={provider()} open={modeOpen()} setOpen={setModePickerOpen} placement={menuSide()} />
        </Show>
    );
    // The model a turn would use: listed, else the configured reference's id (a model not in the list yet).
    const meterModel = () => model() ?? refModel(savedRef());
    const meter = () => <ComposerMeter sessionId={p.sessionId} provider={st()?.model?.provider ?? savedRef()?.split(":")[0]} model={meterModel()} home={p.variant === "home"} aside={Boolean(p.aside)} />;
    return (
        <div
            ref={root}
            class={`composer-root v-${p.variant ?? "session"} ${p.aside ? "aside" : ""} ${shell() ? "shell" : ""} ${dragging() ? "dragging" : ""} ${working() ? "running" : ""} ${expanded() ? "expanded" : ""} ${expanded() || overflows() ? "expandable" : ""}`}
            onDragEnter={(e) => {
                if (!e.dataTransfer?.types.includes("Files")) return;
                dragDepth++;
                setDragging(true);
            }}
            onDragOver={(e) => {
                if (e.dataTransfer?.types.includes("Files")) {
                    e.preventDefault();
                    setDragging(true);
                }
            }}
            onDragLeave={() => {
                // Leaving for one of its own children isn't leaving: the ring stays on, instead of blinking off and fading back.
                dragDepth = Math.max(0, dragDepth - 1);
                if (!dragDepth) setDragging(false);
            }}
            onDrop={(e) => {
                e.preventDefault();
                dragDepth = 0;
                setDragging(false);
                if (e.dataTransfer?.files) void addFiles(e.dataTransfer.files);
            }}
        >
            {/* One at a time (each card takes the number keys and Esc): what this computer asks for a session on a server comes first. */}
            <ComposerBoxContext.Provider value={composerBox}>
                <Show
                    when={far.asks?.(p.sessionId ?? "")}
                    fallback={
                        <Show when={p.sessionId && interactions().length}>
                            <InteractionTab sessionId={p.sessionId!} items={interactions()} />
                        </Show>
                    }
                >
                    {(a) => <InteractionTab sessionId={a().id} items={a().items} />}
                </Show>
            </ComposerBoxContext.Provider>
            <div class="composer-stack">
            <Show when={menuOpen()}>
                <Suspense>
                    <ComposerMenu id={menuId} ref={(el) => (menuList = el)} items={menu()} sel={menuSel()} onSel={setMenuSel} status={menuStatus()} searchedResources={searchedResources()} attachments={attachments().length} onPick={(item) => apply(item, false)} />
                </Suspense>
            </Show>
            <Show when={draft.stashes().length}>
                <StashTray items={draft.stashes()} box={() => ta} onRestore={restoreStash} onDiscard={discardStash} />
            </Show>
            <div class="trays">
                <Show when={p.sessionId ? h() : undefined}>{(handle) => <StepsTray sessionId={p.sessionId!} view={handle().view} />}</Show>
                <Show when={p.sessionId && st()?.queued.length}>
                    <QueueTab sessionId={p.sessionId!} state={st()!} />
                </Show>
                {/* Sign-ins put off with Later: a tray each above the box, until each is signed in or dismissed. Not the one whose card is up. */}
                <For each={laterSignIns()}>
                    {(w) => {
                        // A session on a server doesn't know what this machine calls it: the window does.
                        const what = putOffSignIn(w.label, machine);
                        return (
                            <div class="tray tray-signin" role="status" title={w.label}>
                                {/* The service's own mark where there is one; a key for the rest (and for several at once). */}
                                <Show when={signInMark(w.id)} fallback={<KeyRound size={14} />}>
                                    {(mark) => <ProviderIcon id={mark()} size={14} />}
                                </Show>
                                <span class="tray-text">
                                    <b>{what.name}</b> Not signed in
                                    <Show when={what.on}>
                                        {" on "}
                                        <span class="mono">{what.on}</span>
                                    </Show>
                                </span>
                                <button type="button" class="btn btn-sm" onClick={() => { signInPressed.at = Date.now(); void rpc.call("session.signIn", { id: p.sessionId!, watchId: w.id }).catch(reportError); }}>
                                    Sign in
                                </button>
                                <button type="button" class="icon-btn icon-btn-sm" title="Dismiss" aria-label={`Dismiss: ${w.label}`} onClick={() => void rpc.call("session.stopWatch", { id: p.sessionId!, watchId: w.id }).catch(reportError)}>
                                    <X size={13} />
                                </button>
                            </div>
                        );
                    }}
                </For>
            </div>
            <div class="composer-box card-surface" classList={{ composer: true, "composer-attached": attached() }} data-dropping={dragging() || undefined} ref={box}
                onTransitionRun={onFade} onTransitionEnd={onFade}>
                {p.lead}
                <Show when={p.sessionId ? st()?.goal : undefined}>
                    {(goal) => <GoalTab sessionId={p.sessionId!} goal={goal()} />}
                </Show>
                <Show when={p.sessionId && st()?.schedules?.length ? listedSchedules(st()!.schedules, handleFor(p.sessionId)?.view.turns.at(-1)?.blocks) : undefined}>
                    {(items) => (
                        <Show when={items().length}>
                            <ScheduleTab sessionId={p.sessionId!} items={items()} />
                        </Show>
                    )}
                </Show>
                <Show when={comments().length}>
                    <ReviewCommentChips
                        items={comments()}
                        held={holdsComments() ? "Comments wait: commands don't take them" : undefined}
                        onOpen={(c) => setReview({ path: c.path })}
                        onRemove={(c) => reviewComments.remove(p.sessionId!, [c.id])}
                        onClear={() => reviewComments.remove(p.sessionId!, comments().map((c) => c.id))}
                    />
                </Show>
                <Show when={attachments().length}>
                    <Suspense fallback={<div role="status">{plural(attachments().length, "attachment")}</div>}>
                        <AttachmentChips items={attachments()} readsPdf={readsPdf()} blocked={blocked()} onRemove={(i) => setAttachments((list) => list.filter((_, j) => j !== i))} onToText={toText} />
                    </Suspense>
                </Show>
                <div class="composer-field" classList={{ marked: Boolean(marked()) }}>
                    <Show when={shell()}>
                        <span class="shell-badge" title="Runs in your shell; the model sees the output">
                            <SquareTerminal size={13} />
                        </span>
                    </Show>
                        <Show when={marked()}>
                            {(m) => (
                                <div ref={mirror} class="composer-mirror" aria-hidden="true">
                                    <For each={m().pieces}>{(piece) => (piece.kind === "tag" ? tagsFor("@")?.drawTag(piece.text, true) : piece.kind ? <span class={piece.kind === "skill" ? "hl-skill" : "hl-cmd"}>{piece.text}</span> : piece.text)}</For>
                                    <Show when={m().hint}>{(hint) => <span class="hl-hint">{hint()}</span>}</Show>
                                    {/* A last line that's empty is a line in the textarea too. */}
                                    {"\u200b"}
                                </div>
                            )}
                        </Show>
                        <textarea
                            ref={ta}
                            class="composer-input"
                            data-shell={shell() || undefined}
                            rows={1}
                            style={{ "--column-h": columnHeight() }}
                            value={text()}
                            placeholder={placeholder()}
                            spellcheck={!shell()}
                            onInput={(e) => {
                                histIdx = -1;
                                setText(e.currentTarget.value);
                                setMenuDismissedFor(undefined);
                                resize();
                                updateMenu();
                            }}
                            onKeyDown={(e) => {
                                setFlipped(isMod(e) && e.shiftKey);
                                onKeyDown(e);
                            }}
                            onKeyUp={(e) => {
                                setFlipped(isMod(e) && e.shiftKey);
                                if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key) && !composingKey(e)) updateMenu();
                            }}
                            onBlur={() => setFlipped(false)}
                            onPaste={onPaste}
                            onClick={() => updateMenu()}
                            onScroll={() => fieldMoved()}
                            aria-label="Message"
                            role="combobox"
                            aria-autocomplete="list"
                            aria-haspopup="listbox"
                            aria-expanded={menuOpen()}
                            aria-controls={menuOpen() ? menuId : undefined}
                            aria-activedescendant={menu().length ? `${menuId}-${menuSel()}` : undefined}
                        />
                        {/* Past its modest height the text scrolls: this opens it large (and closes it again). */}
                        <Show when={expanded() || overflows()}>
                            <button
                                class="icon-btn icon-btn-sm composer-expand"
                                title={withShortcut(expanded() ? "Collapse" : "Expand", "chat:expand")}
                                aria-label={expanded() ? "Collapse the message box" : "Expand the message box"}
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => toggleExpanded()}
                            >
                                <Show when={expanded()} fallback={<Maximize2 size={13} />}>
                                    <Minimize2 size={13} />
                                </Show>
                            </button>
                        </Show>
                </div>
                <div ref={bar} class="composer-bar">
                    <input
                        ref={fileInput}
                        type="file"
                        multiple
                        hidden
                        onChange={(e) => {
                            const input = e.currentTarget;
                            if (input.files) void addFiles(Array.from(input.files));
                            // Picking the same file again should add it again.
                            input.value = "";
                        }}
                    />
                    <button class="icon-btn bar-attach" title="Attach files" aria-label="Attach files" onClick={() => fileInput?.click()}>
                        <Plus size={16} />
                    </button>
                    {pickers()}
                    <span class="composer-spacer" />
                    {electron?.speech && <Show when={!answering()}>
                        <button class="icon-btn" title="Dictate" aria-label="Dictate" disabled={sending()} onClick={dictate}>
                            <Mic size={16} />
                        </button>
                    </Show>}
                    <span class="send-wrap">
                    <Show when={sendHint()}>
                        {(rows) => (
                            <span class="send-hint" aria-hidden="true">
                                <For each={rows()}>
                                    {([key, what]) => (
                                        <span class="sh-row">
                                            <kbd class="kbd">{key}</kbd>
                                            <span>{what}</span>
                                        </span>
                                    )}
                                </For>
                            </span>
                        )}
                    </Show>
                    <Show
                        when={canStop(st()) && !hasContent()}
                        fallback={
                            <button
                                class={`send-btn ${runPicks() && enoughModels(runPicks()!) ? "send-wide" : ""} ${busy() && !answering() ? `mid-${shown()}` : ""}`}
                                disabled={connFor(onId()) !== "open" || !canSend() || sending() || Boolean(runProblem())}
                                onClick={(e) => void submit(busy() && isMod(e))}
                                title={connFor(onId()) !== "open" ? "Not connected" : runPicks() ? (runProblem() ?? "Each model gets a new worktree") : busy() ? undefined : withShortcut("Send", "chat:submit")}
                                aria-description={connFor(onId()) !== "open" ? "Not connected" : busy() ? sendTitle() : undefined}
                                aria-label={runPicks() ? `Send to ${runPicks()!.length} ${runPicks()!.length === 1 ? "model" : "models"}` : answering() ? answering()!.send : busy() ? (shown() === "steer" ? "Steer the current turn" : "Queue for after this turn") : "Send"}
                            >
                                <Show when={runPicks() && enoughModels(runPicks()!)}><span>Send to {runPicks()!.length} models</span></Show>
                                {/* Answering the card that's up: a plain send, not a steer or a queue. */}
                                <Show when={busy() && !answering()} fallback={shell() ? <SquareTerminal size={16} stroke-width={2.2} /> : <ArrowUp size={16} stroke-width={2.2} />}>
                                    {shown() === "steer" ? <CornerDownRight size={16} stroke-width={2.2} /> : <ListEnd size={16} stroke-width={2.2} />}
                                </Show>
                            </button>
                        }
                    >
                        <button class="send-btn send-stop" onClick={() => interrupt(p.sessionId)} aria-label={busy() ? "Stop" : "Pause the goal"} aria-keyshortcuts="Escape">
                            <Square size={11} fill="currentColor" stroke-width={0} />
                        </button>
                    </Show>
                    </span>
                </div>
            </div>
            </div>
            {electron?.speech && <Show when={dictating()} keyed>
                {(place) => <Suspense>
                    <Dictation speech={electron!.speech!} selection={place} close={() => setDictating(undefined)} insert={(result) => {
                        if (place !== dictating() || !here(place) || place.text !== text() || !ta) return false;
                        setText(result.text);
                        setDictating(undefined);
                        ta.focus();
                        ta.setSelectionRange(result.cursor, result.cursor);
                        return true;
                    }} />
                </Suspense>}
            </Show>}
            {/* How full the context is (Home: only a plan near its limit), a few quiet words under the card; then what Home puts at its far end. */}
            <div class="composer-under">
                {meter()}
                {p.under}
            </div>
        </div>
    );
}
