// What the app does, by name: the window's own actions, called from Swift and from the pages' rows (act.ts).

import { batch } from "solid-js";
import { correctionHint, insertSpeech, speechPatch, vocabulary } from "../../../src/transcript/dictation";
import { accuracyLanguages } from "../../../src/transcript/speech";
import type { EffortLevel, InteractionResponse, MachineCardInfo, PermissionModeId, SignInAction } from "@shared/protocol";
import { changeSchedule, continueAfterLimit } from "../../../gui/src/state/schedules";
import { neverSettle, regenerateTitle, wakeSessions } from "../../../gui/src/state/row-actions";
import { signInPressed } from "../../../gui/src/lib/card-keys";
import { composerDrafts } from "../../../gui/src/lib/composer-draft";
import { composerStorage } from "../../../gui/src/lib/drafts";
import { dropLink, linkOf } from "../../../gui/src/lib/machine-links";
import { forkAnchor } from "../../../gui/src/lib/fork";
import { pickOption, questionAnswer } from "../../../gui/src/lib/question-pick";
import { answerText, permissionAnswer } from "../../../gui/src/lib/card-input";
import { restoreWaits } from "../../../gui/src/lib/queue";
import { moveQueued, sendQueuedNow, takeQueued } from "../../../gui/src/state/queue";
import { archive, archiveSessions, chooseProject, clearBackground, deleteSession, deleteSessions, exportSession, fork, interrupt, newSession, openProject, openSideChat, pin, rename, respond as sendResponse, setAccount, setEffort, setFastMode, setMode, setModel, settle, settleSessions, stopAgent, stopBackground } from "../../../gui/src/state/actions";
import { undoRestore } from "../../../gui/src/state/rewind-undo";
import { activate, app, awayMachine, homeHere, machineOf, machineReady, dismissToast, fillGap, handleFor, homeKey, homeSettings, homeOn, homeOnLink, homeProjects, linkFor, loadBlock, loadEarlier, loadTurn, openBeside, prepareEarlier, reportError, restoredFrom, rpc, senderSession, runToastChoice, setApp, setHomeDirect, toast, warmLink } from "../../../gui/src/state/app";
import { promptImages, toolThumb, toolImage, wholePromptImages } from "../../../gui/src/state/images";
import { setPrefs } from "../../../gui/src/state/prefs";
import { comparison } from "../../../gui/src/state/comparison";
import { inspectorPane, rewindTarget, setInspectorPane, setReview, setRewindOpen } from "../../../gui/src/state/ui";
import { act } from "./act";
import { attach, attachedText, boxFor, detach, going, history, pasted, pastedBack, setGoing, stash, submit, takeBack, typed, unstash } from "./composer";
import { sendToSeveral } from "./compare";
import { fetched, setOpen } from "./folds";
import { bulkPlan } from "../../../gui/src/lib/rail-select";
import { peerMachine } from "./whose";
import { addMachine, askAgain, cutOff, forgets, heard, machineList, machineOfKey, onMachines, onWake, overviewOf, removeMachine, renameMachine, retryLists } from "./hub";
import { backOn } from "./lane";
import { sendAnswer } from "./outside";
import { copyText, openExternal } from "./platform";
import { ask, IDLE_MS } from "./shims";
import { dropCard, dropPage, openPageOf } from "./sign-in-open";
import { dismiss, editSuggestion, openIt, pickFolder, restore, startIt } from "./suggest";
import * as saved from "./saved";
import { pickedTasks, taskTags } from "../../../gui/src/state/suggested";
import { signInAt } from "./views/terminal";
import { replyOf, setReadingUp } from "./views/turn";
export { call } from "./act";

forgets.add((key) => {
    // Written while it was waited for (start.on), and the machine it came with has it no more: the words stay.
    const b = going() === key ? boxFor(undefined) : undefined;
    const was = b && { text: b.draft.text(), attachments: [...b.draft.attachments()] };
    // A new session was to be there: nowhere now, so its draft isn't the next one's by that name.
    if (homeOn() === key) homeHere(), setApp("homeCwd", "");
    dropLink(key);
    if (localStorage.getItem(RECENT) === key) localStorage.removeItem(RECENT);
    localStorage.removeItem(`phone.project.${key}`);
    comparison.forget(`home@${key}`);
    composerStorage.delete(`home@${key}`);
    composerDrafts.delete(`home@${key}`);
    if (b && was) setGoing(undefined), (was.text.trim() || was.attachments.length) && b.draft.putBack({ key: b.key(), draft: was });
});

// Open a window alongside the list for just the last machine used (or the only one).
// A tap can then ask for its chat straight away. Nothing is opened or marked read on it.
const RECENT = "phone.recent";
let firstScreen = true;
let lastTyped = 0;
function warmLast() {
    if (!firstScreen || document.hidden || rpc.state !== "open") return;
    firstScreen = false;
    const all = machineList();
    const m = machineOfKey(going() ?? localStorage.getItem(RECENT) ?? localStorage.getItem(LAST) ?? undefined) ?? (all.length === 1 ? all[0] : undefined);
    if (m && !m.removed && !m.old) warmLink(m.key);
}
rpc.onState(warmLast);
onWake(warmLast);
// Back on screen. Ask for settings that could have changed elsewhere on a surviving link.
// A dropped link asks for them after catching up with its sessions (app.ts linkMade).
onWake(() => renew(app.activeId === undefined ? homeOn() : machineOf(app.activeId)));
function renew(on: string | undefined) {
    if (on === undefined) return;
    const link = linkOf(on);
    if (link?.idle) link.reconnectNow();
    else if (link?.state === "open") void machineReady(on, link, true);
}

/** Counts where the app went: a machine asked about for a new session, and left meanwhile, isn't gone to. */
let homing = 0;
/** The one of those that was a machine picked by hand. */
let pickedAt = 0;
/** Where the last new session was started, or was last asked for. */
const LAST = "phone.on";
/** Wake as soon as the machine answers, including when the chat socket beats the list.
 * The timeout also checks for a change of mind or a draft written in the meantime. */
function waitForMachine(key: string | undefined) {
    return new Promise<void>((resolve) => {
        const off = onMachines(done);
        const stop = key === undefined ? undefined : linkOf(key)?.onState((s) => s === "open" && done());
        const timer = setTimeout(done, 200);
        function done() {
            off();
            stop?.();
            clearTimeout(timer);
            resolve();
        }
    });
}
/** A new session goes to machine `key`, in the folder it was last in there, unless it's sent elsewhere meanwhile (`mine`). */
async function goTo(key: string, mine: number, cwd?: string) {
    const link = await linkFor(key);
    if (mine !== homing) return;
    // A folder already picked wins over the list. Its inspection, the menus and settings
    // can all come together, without a round trip before inspection even starts.
    const path = cwd ?? lastProject(key);
    if (path) return batch(() => (homeOnLink(key, path, link), setGoing(undefined)));
    const recent = link.call("projects.recent", {});
    void machineReady(key, link, true);
    const list = await recent;
    if (mine === homing) batch(() => (homeOnLink(key, list[0]?.path ?? "", link, list), setGoing(undefined)));
}

/** Its session's window view, opened if it isn't: a row's Allow, say. */
const opened = async (id: string) => handleFor(id) ?? (await openBeside(id));

/** The most of a reply's picture an iPhone draws (Prose.swift FilePicture): 400 by 320 points, at 3 pixels each. */
const DRAWN = { width: 1200, height: 960 };

/** An answer to what a session waits for. With no connection it's said at once, not once the old one is given up: it never goes later by itself. */
const respond: typeof sendResponse = (id, it, response) => (cutOff(machineOf(id)) ? (toast("Not sent: not connected"), Promise.resolve(false)) : sendResponse(id, it, response));

act({
    // ---- machines
    async pair(p) {
        const card = await ask<MachineCardInfo>("pair", { url: p.url, name: boot.name });
        const m = addMachine(card);
        return { key: m.key, name: m.name };
    },
    "machine.remove": (p) => removeMachine(p.key, true),
    "machine.rename": (p) => renameMachine(p.key, p.text ?? p.name),
    look: () => heard(12_000),
    /** The same of one machine: what's said to it next gets there. */
    reach: (p) => heard(8000, p.key),
    /** Pulled down on: each machine tried again now. One that's away is told so by the list, not waited for. */
    refresh: () => heard(4000),
    /** One machine asked again what it brings. */
    "machine.ask": (p) => askAgain(machineOfKey(p.key)!),

    // ---- sessions
    "peer.open"(p) {
        const here = machineOfKey(machineOf(p.session));
        const id = here && !here.removed && !here.old && senderSession(p.from, here.key, (name) => peerMachine(machineList(), here, name));
        if (!id) throw new Error("Couldn't locate this chat");
        return { open: id };
    },
    async activate(p) {
        homing++, setGoing(undefined);
        // Stop waiting for a late row even while reading the next chat's saved copy.
        if (app.opening?.waitingFor === "machine" && app.opening.id !== p.id) setApp("opening", undefined);
        // Only a saved row from a machine still paired here. A current row wins.
        const hint = p.on === undefined ? undefined : machineOfKey(p.on);
        if (hint && !hint.removed && !hint.old && machineOf(p.id) === undefined) restoredFrom(p.id, hint.key);
        const key = machineOf(p.id);
        if (key !== undefined) {
            localStorage.setItem(RECENT, key);
            if (handleFor(p.id)) renew(key);
            else warmLink(key);
        } else retryLists();
        if (await saved.show(p.id)) await activate(p.id);
    },
    leave: () => (saved.elsewhere(), setApp("activeId", undefined)),
    /** A message that waits for a connection, taken back. */
    unsend: (p) => takeBack(p.id),
    interrupt: (p) => interrupt(p.id),
    rename: (p) => (p.text ?? p.title)?.trim() && rename(p.id, (p.text ?? p.title).trim()),
    regenerateTitle: (p) => regenerateTitle(p.id),
    pin: (p) => pin(p.id, p.on),
    settle: (p) => settle(p.id, p.on),
    archive: (p) => archive(p.id, p.on !== false),
    delete: (p) => deleteSession(p.id),
    /** Several at once, as the sidebar's selection does it: what applies to those picked, with one Undo. */
    several(p) {
        const ids = new Set(p.ids as string[]);
        const plan = bulkPlan(app.sessions.filter((s) => ids.has(s.id)));
        if (p.what === "delete") return void deleteSessions(plan.delete);
        if (p.what === "archive") return void archiveSessions(plan.archive, true);
        if (plan.settle.length) void settleSessions(plan.settle, true);
        else if (plan.unsettle.length) void settleSessions(plan.unsettle, false);
    },
    wake: (p) => wakeSessions([p.id]),
    neverSettle: (p) => neverSettle(p.id, p.on),
    stopRow: async (p) => (await opened(p.id), interrupt(p.id)),
    export: (p) => exportSession(p.id),
    compact: (p) => rpc.call("session.compact", { id: p.id }),
    fork: async (p) => {
        const h = await opened(p.id);
        const i = p.turn ? (h?.view.turns.findIndex((t) => t.id === p.turn) ?? -1) : -1;
        const was = app.activeId;
        const then = homing;
        await fork(p.id, i >= 0 ? forkAnchor(h!.view.turns, i) : undefined);
        // Couldn't be made: the window went back to the session it's of, and here nothing was open.
        if (was === undefined && app.activeId === p.id && then === homing) setApp("activeId", undefined);
        return app.activeId !== was && app.activeId !== p.id ? { open: app.activeId } : undefined;
    },
    sideChat: (p) => openSideChat(p.id, p.text),
    undoRestore: (p) => undoRestore(p.id),
    rewindTo: (p) => (rewindTarget.set(p.index), void setRewindOpen(true)),

    // ---- the transcript
    toggle: (p) => setOpen(p.session, p.key, p.on),
    loadTurn: (p) => loadTurn(handleFor(p.session), p.turn),
    loadBlock: (p) => loadBlock(p.session, p.id),
    async earlier(p) {
        const h = handleFor(p.id);
        return h ? loadEarlier(h, p.all ? { all: true } : {}) : false;
    },
    async later(p) {
        const h = handleFor(p.id);
        return h ? fillGap(h) : false;
    },
    readingUp(p) {
        setReadingUp(p.id, p.on);
        const h = p.on && handleFor(p.id);
        if (h) prepareEarlier(h);
    },
    async whole(p) {
        const [, set] = fetched(`${p.session}:${p.id}`);
        try {
            set((await rpc.call("session.toolOutput", { id: p.session, toolId: p.id })).output);
        } catch (e) {
            reportError(e);
        }
    },
    copy: (p) => copyText(p.text).then((ok) => ok && p.said && toast(p.said, "success")),
    copyReply: (p) => copyText(replyOf(p.session, p.turn)),
    open: (p) => (dropPage(p.url), openExternal(p.url)),
    toolThumb: (p) => toolThumb(p.session, p.key),
    async toolImage(p) {
        const i = await toolImage(p.session, p.key);
        return { type: i.mediaType, data: i.data };
    },
    promptThumbs: async (p) => (await promptImages(p.session, p.pos, p.key)).map((i) => i.thumb),
    promptImages: async (p) => (await wholePromptImages(p.session, p.pos, p.key)).map((i) => ({ type: i.mediaType, data: i.data })),
    /** Where what's kept of a session goes on the phone: nowhere when it, or its machine, is gone. */
    roomFor: (p) => saved.roomFor(p.session),
    /**
     * A reply's picture as large as it's drawn there, or (`closely`) with all of its pixels: of the same file, by its
     * `version`. `have`: the version of the one kept on the phone, which isn't sent again (`same`).
     */
    async fileImage(p) {
        const i = await rpc.call("fs.image", { sessionId: p.session, path: p.path, ...(p.closely ? { version: p.version || undefined } : { box: DRAWN, have: p.have || undefined }) });
        return i.same ? { same: true } : { data: i.data, copy: i.copy, version: i.version };
    },
    backOn: (p) => backOn(p.session),

    // ---- what it waits for
    respond: async (p) => (cutOff(machineOf(p.id)) || (await opened(p.id)), respond(p.id, p.it, p.response as InteractionResponse)),
    /** From the Lock Screen or a notification, with nothing open yet. */
    answer: (p) => sendAnswer(() => opened(p.id), () => rpc.call("session.respond", { id: p.id, interactionId: p.it, response: permissionAnswer(p.allow ? "yes" : "no") }), p.until),
    pickAnswer(p) {
        const b = boxFor(p.id);
        const it = b.state()?.interactions[0];
        // The question on screen, or none.
        if (it?.kind !== "question" || it.id !== p.it) return;
        const next = pickOption(p.label, { multi: it.multi, reviewing: Boolean(answerText(b.draft.text(), it) || b.draft.attachments().length), picked: b.picked() });
        if ("picked" in next) b.setPicked(next.picked);
        else return respond(p.id, it.id, questionAnswer(next.send));
    },
    signin(p) {
        const a = p.do as SignInAction;
        const send = () => respond(p.id, p.it, { kind: "signin", ...a });
        if (cutOff(machineOf(p.id))) return send();
        if (a.action !== "start" && a.action !== "retry" && a.action !== "pick") return (dropCard(p.id, p.it), send());
        signInPressed.at = Date.now();
        const drop = openPageOf(p.id, { card: p.it });
        return send().then((taken) => (taken || drop(), taken));
    },
    async signInTerminal(p) {
        if (await signInAt(p.id, p.it)) return respond(p.id, p.it, { kind: "signin", action: "ran" });
    },
    askSignIn(p) {
        signInPressed.at = Date.now();
        const drop = openPageOf(p.id, { watch: p.watch });
        return rpc.call("session.signIn", { id: p.id, watchId: p.watch }).catch((e) => { drop(); throw e; });
    },
    stopWatch: (p) => rpc.call("session.stopWatch", { id: p.id, watchId: p.watch }),
    resumeAfterLimit: (p) => continueAfterLimit(p.id),

    // ---- the message box
    speechMacLanguages: () => accuracyLanguages,
    speechMacs() {
        // The name is the user's only way to identify the recipient in the consent dialog.
        // An offline namesake could be the Mac they meant, too.
        const macs = machineList().filter((m) => !m.via && !m.removed && (m.platform === "darwin" || m.platform === "macos"));
        const labels = macs.map((m) => m.name.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim().toLowerCase());
        return macs.flatMap((m, i) => {
            if (m.old) return [];
            const label = labels[i]!;
            const ambiguous = !label || labels.indexOf(label) !== labels.lastIndexOf(label);
            const online = !ambiguous && overviewOf(m.key) === "connected" && !cutOff(m.key);
            return [{ id: m.id, name: m.name, online, ambiguous }];
        });
    },
    speechPatch: (p) => speechPatch(p.before, p.recent, p.part, p.rules) ?? { skipped: true },
    speechRules: (p) => vocabulary(p.rules),
    speechSuggestion: (p) => correctionHint(p.spoken, p.edited),
    insertSpeech(p) {
        const box = boxFor(p.id);
        if (box.key() !== p.draft || box.draft.text() !== p.text || box.card() || box.sending()) return;
        return insertSpeech(p.text, p.speech, p.start, p.end);
    },
    typed(p) {
        const result = typed(p.id, p.text, p.ask, p.draft);
        // Resuming an existing draft sends no session.draft. Let its connection
        // recover while the person types, before they press Send.
        const now = Date.now();
        if (now - lastTyped > IDLE_MS) linkOf(awayMachine(p.id))?.checkAfterIdle();
        lastTyped = now;
        return result;
    },
    async submit(p) {
        if (p.id) return submit(p.id, p);
        const on = homeOn(), cwd = app.homeCwd, had = lastProject(on ?? ""), picked = pickedAt;
        const picks = comparison.picks();
        const r = await (picks ? sendToSeveral(picks, p.text, p.draft) : submit(undefined, p));
        // The next one starts there too, not in the worktree this one got; unless another folder was picked meanwhile.
        if (r.how === "sent" && on && cwd && lastProject(on) === had) localStorage.setItem(`phone.project.${on}`, cwd);
        if (r.how === "sent" && on && picked === pickedAt) localStorage.setItem(LAST, on);
        return r;
    },
    attach: (p) => attach(p.id, p as never),
    detach: (p) => detach(p.id, p.file),
    pasted: (p) => pasted(p.id, p.text),
    attachedText: (p) => attachedText(p.id, p.file),
    pastedBack: (p) => pastedBack(p.id, p.file),
    stash: (p) => stash(p.id),
    unstash: (p) => unstash(p.id, p.key, p.drop),
    history: (p) => history(p.id),
    /** Text put in the box: an earlier message again. */
    fill: (p) => boxFor(p.id).setText(p.text),
    /** Over what's been written since. */
    giveBack: (p) => boxFor(p.id).setText([p.text, boxFor(p.id).draft.text()].filter(Boolean).join("\n")),
    queueEdit: (p) => takeQueued(p.id, p.queue, p.edit === true),
    queueNow: (p) => sendQueuedNow(p.id, p.queue),
    queueMove: (p) => moveQueued(p.id, p.queue, p.direction),

    // ---- how it works
    model: (p) => setModel(p.ref, p.id),
    account: (p) => setAccount(p.provider, p.account, p.id),
    mode: (p) => setMode(p.mode as PermissionModeId, p.id),
    effort: (p) => {
        const was = p.id ? handleFor(p.id)?.view.state.effort : homeSettings().effort;
        if (p.effort === "persistent" && was !== "persistent") setPrefs("effortBefore", p.id ?? "new", was);
        return setEffort(p.effort as EffortLevel, p.id);
    },
    fast: (p) => setFastMode(p.on, p.id),
    favorite: (p) => setPrefs("favoriteModels", (l) => (l.includes(p.ref) ? l.filter((r) => r !== p.ref) : [...l, p.ref])),

    // ---- background work
    stopAgent: (p) => stopAgent(p.id, p.agent),
    stopTasks: (p) => stopBackground(p.id, p.tasks),
    clearTasks: (p) => clearBackground(p.id),
    goal: (p) => rpc.call("session.send", { id: p.id, text: `/goal ${p.do}` }),
    schedule: (p) => changeSchedule(p.id, p.schedule, p.do),
    forgetSecret: (p) => rpc.call("session.forgetSecret", { id: p.id, name: p.name }),
    restartCli: (p) => rpc.call("session.restartCli", { id: p.id }),

    // ---- suggested tasks
    "suggest.edit": (p) => editSuggestion(p.id, p.task, p.patch),
    "suggest.folder": (p) => pickFolder(p.id, p.task),
    "suggest.start": (p) => startIt(p.id, p.task, p.page),
    "suggest.dismiss": (p) => dismiss(p.id, p.task),
    "suggest.restore": (p) => restore(p.id, p.task),
    "suggest.open": (p) => openIt(p.id, p.task),

    // ---- a new session
    /**
     * Its screen is up: on machine `on` (the one the list shows alone), else the last one used, else the first in the
     * list. That one is named at once and waited for while it connects: the first to answer isn't where the work was
     * meant to go. With it away, the first that's there, unless something is written: that was for this one.
     * `keep`: where the core already put it (/new in a session) stays. Whether it's somewhere.
     */
    async "start.on"(p) {
        const mine = ++homing, until = Date.now() + 12_000;
        const settled = () => machineOfKey(homeOn()) && app.homeCwd;
        if (p.keep && settled()) return setGoing(undefined), renew(homeOn()), { on: true };
        const wanted = [p.on, localStorage.getItem(LAST)].find((k) => k && machineOfKey(k)) as string | undefined;
        while (mine === homing) {
            const m = machineOfKey(wanted) ?? machineOfKey(homeOn()) ?? machineList()[0];
            const key = m?.key;
            if (key !== undefined && homeOn() === key && settled() && overviewOf(key) === "connected") return setGoing(undefined), renew(key), { on: true };
            if (going() !== key) {
                setGoing(key);
                if (m && !m.removed && !m.old && rpc.state === "open") warmLink(m.key);
            }
            const how = key === undefined ? undefined : linkOf(key)?.state === "open" && !m?.removed ? "connected" : overviewOf(key);
            const other = machineList().find((m) => m.key !== key && overviewOf(m.key) === "connected")?.key;
            const waits = how === undefined || how === "connecting" || how === "connected";
            const b = boxFor(undefined).draft;
            const to = how === "connected" ? key : (waits && Date.now() < until) || b.text().trim() || b.attachments().length ? undefined : other;
            if (to !== undefined) await (setGoing(to), goTo(to, mine)).catch(() => undefined);
            if (mine === homing && going() !== undefined) await waitForMachine(key);
            else if (mine === homing) return { on: true };
        }
        return { on: homing === pickedAt };
    },
    /** Its screen is gone before it was somewhere: nothing waits any more. */
    "start.leave": () => void homing++,
    async homeOn(p) {
        const mine = (pickedAt = ++homing);
        localStorage.setItem(LAST, p.machine);
        if (homeOn() === p.machine && machineOfKey(p.machine) && app.homeCwd) return renew(p.machine), void setGoing(undefined);
        setGoing(p.machine);
        try {
            await goTo(p.machine, mine, p.cwd);
        } finally {
            // It didn't answer: back on the one before it. With none, it stays the one asked for, with what's written.
            if (mine === homing && homeOn() !== undefined) setGoing(undefined);
        }
    },
    async project(p) {
        await openProject(p.path, true);
        keepProject();
    },
    async pickProject() {
        const path = await chooseProject(true);
        if (path) await openProject(path, true), keepProject();
        return path;
    },
    /** A new session in their project with these suggested tasks tagged: what to ask is the user's to write. They stay on the list. */
    async "suggested.ask"(p) {
        const rows = pickedTasks(p.keys, p.project);
        const first = rows[0];
        if (!first?.machine) return;
        const b = boxFor(undefined);
        if (b.sending()) return void toast("Still sending your last message", "info");
        const mine = ++homing;
        await goTo(first.machine, mine, first.project);
        if (mine !== homing) return;
        const tags = taskTags(rows);
        // A question of its own: what was being written is put away, or kept above it where the stash is full.
        if (b.draft.text().trim() || b.draft.attachments().length) stash(undefined);
        const had = b.draft.text();
        // Not after a command, which would take them as its own.
        b.setText(!had.trim() ? `${tags} ` : restoreWaits(had, false) ? `${tags}\n\n${had}` : `${had.trimEnd()}\n\n${tags} `);
        return { home: true };
    },
    newIn: (p) => newSession(p.cwd, { machine: p.machine }),
    ownWorktree: (p) => setHomeDirect(p.on ? undefined : homeKey(app.homeCwd!, homeOn())),

    // ---- said to the user
    async "toast.do"(p) {
        const was = app.activeId, then = homing;
        setInspectorPane("tasks");
        await runToastChoice(p.id, p.i ?? 0);
        // "Show", of a page or the simulator: the window opens its panel on it, the phone its screen.
        const now = inspectorPane();
        if (was !== undefined && app.activeId === was && (now === "browser" || now === "simulator")) return { live: now, id: was };
        // It went to a session ("Send as message", on the list): the screen does too.
        return was === undefined && app.activeId !== undefined && then === homing ? { open: app.activeId } : undefined;
    },
    "toast.dismiss": (p) => dismissToast(p.id),
    say: (p) => void toast(p.text, p.level ?? "info"),

    /** One of the machine's own calls, as it is: for what Swift draws from bytes (a terminal, frames, a file). */
    rpc: async (p) => (p.on !== undefined ? (await linkFor(p.on)).call(p.method, p.params) : rpc.call(p.method, p.params ?? {})),
    review: (p) => setReview(p as never),
    state: () => ({ conn: app.conn, sessions: app.sessions.length, activeId: app.activeId, home: app.homeCwd, on: homeOn(), machines: machineList().length }),
});

const keepProject = () => void (homeOn() && app.homeCwd && localStorage.setItem(`phone.project.${homeOn()}`, app.homeCwd));
export const lastProject = (on: string) => localStorage.getItem(`phone.project.${on}`) ?? undefined;
export { awayMachine, homeProjects };
