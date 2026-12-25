// Settings: the phone's own, and each machine's, over that machine's connection. What each setting says and offers is
// as the window's Settings has it (gui/src/components/Settings.tsx).

import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import { MODE_LABELS, type ComputerAccessState, type EditorInfo, type GuiSettings, type HelloResult, type ProviderModels, type TrashedSessionSummary } from "@shared/protocol";
import { modelName, refLabel } from "../../../../gui/src/components/ModelPicker";
import { EFFORTS } from "../../../../gui/src/lib/effort";
import { savedEffort } from "../../../../gui/src/lib/saved-effort";
import { ago } from "@words/format";
import { connOn, linkFor, machineReady } from "../../../../gui/src/state/machines";
import { reportError } from "../../../../gui/src/state/toasts";
import { restoredFrom, rpc } from "../../../../gui/src/state/app";
import { prefs, setPrefs } from "../../../../gui/src/state/prefs";
import { setDeletedOpen } from "../../../../gui/src/state/ui";
import { MODES } from "../../../../gui/src/components/ModePicker";
import { act } from "../act";
import { machineList } from "../hub";
import { asked, page, type Page, type PageRow } from "../page";
import { machineRows, nameOn, stays } from "./sessions";
import { learnHome } from "./terminal";

page<{ tab?: string }>("settings", () => {
    act({
        "phone.notifications": (p) => void setPrefs("notifications", p.on),
        "phone.thinking": (p) => void setPrefs("showThinking", p.on),
        "phone.activity": (p) => void setPrefs("expandActivity", p.on),
    });
    return (): Page => {
        const machines = machineRows();
        const several = machines.filter((m) => !m.via).length > 1;
        return {
            title: "Settings",
            sections: [
                {
                    title: "Machines",
                    rows: [
                        ...machines.flatMap((m): PageRow[] => [({ k: "row", id: m.key, icon: m.kind === "server" ? "server.rack" : "laptopcomputer", label: m.name, detail: m.via && several ? `Through ${m.via}` : undefined, value: m.note, tone: m.up ? undefined : "dim", go: ["machine", { key: m.key }] }),
                            // Its servers this phone can't use yet: why is worked out in its list of them.
                            ...m.waiting.map((w): PageRow => ({ k: "row", id: `${m.key}/${w.name}`, icon: "server.rack", label: w.name, detail: several ? `Through ${m.name}` : undefined, value: w.why === "old" ? "Needs an update" : "Offline", tone: "dim", go: ["servers", { key: m.key }] })),
                        ]),
                        { k: "row", id: "add", icon: "plus", label: "Add a machine", go: ["add-machine"] },
                    ],
                },
                { rows: [{ k: "row", id: "usage", icon: "chart.bar", label: "Usage", go: ["usage"] }, { k: "row", id: "archived", icon: "archivebox", label: "Archived", do: ["go", { page: "archived" }] }, { k: "row", id: "deleted", icon: "trash", label: "Recently deleted", go: ["deleted"] }] },
                {
                    title: "This iPhone",
                    rows: [
                        { k: "toggle", id: "notifications", label: "Notifications", detail: "When a session finishes or needs you", on: prefs.notifications, do: ["phone.notifications"] },
                        prefs.notifications && { k: "toggle", id: "stays", label: "Stay connected", detail: "After you leave, while a session works", on: stays(), do: ["phone.stays"] },
                        { k: "row", id: "appearance", label: "Appearance", do: ["go", { page: "appearance" }] },
                        { k: "toggle", id: "thinking", label: "Show thinking", detail: "The model's reasoning, when the provider shares it", on: prefs.showThinking, do: ["phone.thinking"] },
                        { k: "toggle", id: "activity", label: "Expand tool activity", detail: "Show every step of a finished turn", on: prefs.expandActivity, do: ["phone.activity"] },
                    ],
                },
            ],
        };
    };
});

/** One machine: what it's called, and its own settings. */
page<{ key: string }>("machine", ({ key }) => {
    const got = asked<{ settings: GuiSettings; hello: HelloResult }>(async () => {
        const link = await linkFor(key);
        const [settings, hello] = await Promise.all([link.call("settings.get", {}), link.call("hello", {})]);
        void learnHome(key);
        return { settings, hello };
    });
    return () => {
        const m = machineRows().find((x) => x.key === key);
        const mine = machineList().find((x) => x.key === key);
        if (!m) return { title: "Removed", sections: [], empty: "This machine was removed." };
        const up = connOn(key) === "open" || m.up;
        const its = machineList().some((x) => x.via === mine?.id);
        const remove: PageRow = { k: "button", id: "remove", label: "Remove", tone: "danger", do: ["machine.remove", { key }], sure: { title: `Remove ${m.name}?`, text: "To use it here again, pair with it again.", yes: "Remove" }, closes: true };
        if (mine?.removed) return {
            title: m.name, sub: m.note,
            sections: [{ foot: mine.via ? undefined : `To use it again, scan a new code from its Settings → Phone.`, rows: [!mine.via && { k: "button", id: "again", label: "Scan its code", tone: "accent", do: ["go", { page: "pair" }] }, remove] }],
        };
        return {
            title: m.name, sub: m.note,
            sections: [
                Boolean(m.waiting.length) && { title: "Its servers", foot: "They're added once they connect.", rows: m.waiting.map((w): PageRow => ({ k: "row", id: w.name, icon: "server.rack", label: w.name, value: w.why === "old" ? "Needs an update" : "Offline", tone: "dim" })) },
                {
                    rows: [
                        { k: "row", id: "defaults", icon: "slider.horizontal.3", label: "New sessions", off: !up, go: ["defaults", { key }] },
                        { k: "row", id: "conversation", icon: "bubble.left.and.bubble.right", label: "General", off: !up, go: ["conversation", { key }] },
                        { k: "row", id: "providers", icon: "person.crop.circle", label: "Providers", off: !up, go: ["providers", { key }] },
                        { k: "row", id: "plugins", icon: "puzzlepiece.extension", label: "Plugins", off: !up, go: ["plugins", { key }] },
                        !m.via && { k: "row", id: "servers", icon: "server.rack", label: "Servers", off: !up, go: ["servers", { key }] },
                        { k: "row", id: "terminal", icon: "terminal", label: "Terminal", off: !up || !got.get(), do: ["go", { page: "terminal", on: key, cwd: got.get()?.hello.homeDir }] },
                    ],
                },
                { rows: [{ k: "field", id: "name", label: "Name", value: m.name, do: ["machine.rename", { key }] }, Boolean(got.get()) && { k: "row", id: "version", label: "Cavvy", value: got.get()!.hello.version }] },
                { foot: its ? "Its servers go with it." : undefined, rows: [remove] },
            ],
        };
    };
});

/** A machine's settings, kept as they're changed: what it saved is shown. */
function settingsOf(key: string) {
    const got = asked<GuiSettings>(async () => (await linkFor(key)).call("settings.get", {}));
    const update = async (patch: GuiSettings) => {
        const had = got.get();
        got.set({ ...had, ...patch });
        try {
            const link = await linkFor(key);
            got.set(await link.call("settings.update", { patch }));
            // A new session there starts with it.
            void machineReady(key, link);
        } catch (e) {
            if (had) got.set(had);
            reportError(e);
        }
    };
    return { ...got, update };
}
const modelOptions = (models: ProviderModels[], value: string | undefined, empty: string) => {
    const known = !value || models.some((g) => g.models.some((m) => m.ref === value));
    return [{ id: "", label: empty }, ...(known ? [] : [{ id: value!, label: refLabel(value!, models).name, off: true }]), ...models.flatMap((g) => g.models.map((m) => ({ id: m.ref, label: modelName(m), detail: g.providerName })))];
};

page<{ key: string }>("defaults", ({ key }) => {
    const s = settingsOf(key);
    const models = asked<ProviderModels[]>(async () => (await linkFor(key)).call("models.list", {}));
    const providers = asked(async () => (await linkFor(key)).call("providers.list", {}));
    act({ "defaults.set": (p) => {
        const was = s.get()?.effort;
        if (p.value === "persistent" && was !== "persistent") setPrefs("effortBefore", "new", was);
        return s.update({ [p.name]: p.name === "effort" && !p.value ? "" : p.value } as GuiSettings);
    } });
    return () => {
        const v = s.get();
        const all = models.get() ?? [];
        const effort = savedEffort(all, v ?? {});
        const api = all.filter((g) => providers.get()?.find((x) => x.id === g.provider.split("@")[0])?.kind !== "agent");
        return {
            title: "New sessions", sub: nameOn(key), loading: !v && !s.error(), error: s.error(),
            sections: !v ? [] : [
                {
                    rows: [
                        { k: "pick", id: "model", label: "Model", value: v.model ?? "", options: modelOptions(all, v.model, "Automatic"), do: ["defaults.set", { name: "model" }] },
                        { k: "pick", id: "effort", label: "Reasoning effort", value: effort.value ?? "", options: [{ id: "", label: "Provider's default" }, ...EFFORTS.filter((e) => e.id !== "persistent" || effort.persistent).map((e) => ({ id: e.id as string, label: e.label }))], do: ["defaults.set", { name: "effort" }] },
                        { k: "pick", id: "mode", label: "Permission mode", value: v.defaultMode ?? "default", options: MODES.filter((m) => m !== "bypassPermissions" || v.allowBypass).map((m) => ({ id: m, label: MODE_LABELS[m].label })), do: ["defaults.set", { name: "defaultMode" }] },
                    ],
                },
                {
                    rows: [
                        { k: "pick", id: "small", label: "Small model", detail: "Titles, summaries and git drafts", value: v.smallModel ?? "", options: modelOptions(all, v.smallModel, "Provider's small default"), do: ["defaults.set", { name: "smallModel" }] },
                        { k: "pick", id: "review", label: "Auto-mode reviewer", detail: "Checks API models' actions in Auto", value: v.reviewModel ?? "", options: modelOptions(api, v.reviewModel, "Sonnet 5.5, or the session's model"), do: ["defaults.set", { name: "reviewModel" }] },
                    ],
                },
            ],
        };
    };
});

page<{ key: string }>("conversation", ({ key }) => {
    const s = settingsOf(key);
    const editors = asked<{ editors: EditorInfo[] }>(async () => (await linkFor(key)).call("editors.list", {}));
    const hello = asked<HelloResult>(async () => (await linkFor(key)).call("hello", {}));
    // Off, nothing is started there to ask macOS.
    const access = asked<ComputerAccessState>(async () => {
        const link = await linkFor(key);
        return link.call("computer.access", { look: (await link.call("settings.get", {})).computerUse === true });
    });
    // Allowed on the Mac, whenever that is: looked for while the page is open.
    const missing = () => Boolean(s.get()?.computerUse && (access.get()?.control === false || access.get()?.screen === false));
    let open = true, watching = false;
    onCleanup(() => (open = false));
    const watch = async () => {
        if (watching) return;
        watching = true;
        for (let i = 0; open && missing(); i++) {
            await new Promise((r) => setTimeout(r, i < 30 ? 2000 : 10_000));
            if (open) await access.again();
        }
        watching = false;
    };
    createEffect(() => missing() && void untrack(watch));
    act({
        "talk.on": (p) => s.update({ [p.name]: p.on } as GuiSettings).then(() => (p.name === "computerUse" ? access.again() : undefined)),
        "talk.allow": async (p) => { await (await linkFor(key)).call("computer.ask", { what: p.what }); await access.again(); },
        "talk.set": (p) => s.update({ [p.name]: p.name === "autoSettleDays" ? Number(p.value) : p.name === "idleCompaction" ? (p.value === "always" ? "always" : p.value !== "off") : p.value } as GuiSettings),
    });
    const on = (id: string, label: string, name: keyof GuiSettings, value: boolean, more: Partial<PageRow> = {}): PageRow => ({ k: "toggle", id, label, on: value, do: ["talk.on", { name }], ...more });
    return () => {
        const v = s.get();
        if (!v) return { title: "General", sub: nameOn(key), loading: !s.error(), error: s.error(), sections: [] };
        const found = (editors.get()?.editors ?? []).filter((e) => e.installed || e.id === v.editor);
        return {
            title: "General", sub: nameOn(key),
            sections: [
                {
                    rows: [
                        { k: "pick", id: "follow", label: "Messages sent while working", value: v.followUpBehavior ?? "steer", options: [{ id: "steer", label: "Steer the current turn" }, { id: "queue", label: "Queue for after it" }], do: ["talk.set", { name: "followUpBehavior" }] },
                        on("suggest", "Suggest tasks", "suggestTasks", v.suggestTasks !== false, { detail: "Agents offer a card for problems they come across" }),
                    ],
                },
                {
                    rows: [
                        on("compact", "Compact automatically", "autoCompact", v.autoCompact !== false, { detail: "When an API model's context fills up" }),
                        { k: "pick", id: "idle", label: "Compact while idle", off: v.autoCompact === false, value: v.autoCompact === false || v.idleCompaction === false ? "off" : v.idleCompaction === "always" ? "always" : "hour", options: [{ id: "hour", label: "After an hour away" }, { id: "always", label: "After five minutes too" }, { id: "off", label: "Off" }], do: ["talk.set", { name: "idleCompaction" }] },
                    ],
                },
                {
                    title: "Tools",
                    rows: [
                        { k: "pick", id: "web", label: "Web search", value: v.webSearch ?? "auto", options: [["auto", "Automatic"], ["anthropic", "Anthropic (built in)"], ["brave", "Brave"], ["tavily", "Tavily"], ["duckduckgo", "DuckDuckGo"], ["off", "Off"]].map(([id, label]) => ({ id: id!, label: label! })), do: ["talk.set", { name: "webSearch" }] },
                        on("browser", "Browser", "browser", v.browser !== false, { detail: "Agents can open and use web pages" }),
                        hello.get()?.platform === "darwin" && on("simulator", "Simulator", "simulator", v.simulator !== false, { detail: "Agents can use iOS simulators" }),
                        access.get()?.available && on("computer", "Computer use", "computerUse", v.computerUse === true, { detail: "Agents can use apps on the Mac" }),
                        ...(([["control", "Allow using apps"], ["screen", "Allow screenshots"]] as const).map(([what, label]) => v.computerUse === true && access.get()?.[what] === false && ({ k: "row", id: `allow:${what}`, label, detail: "Turn on “Cavvy Computer Use” in System Settings on the Mac", value: "Open", do: ["talk.allow", { what }] } as PageRow))),
                    ],
                },
                {
                    title: "This machine",
                    rows: [
                        { k: "pick", id: "settle", label: "Settle idle sessions after", value: String(v.autoSettleDays ?? 7), options: [["0", "Off"], ["1", "1 day"], ["3", "3 days"], ["7", "7 days"], ["14", "14 days"]].map(([id, label]) => ({ id: id!, label: label! })), do: ["talk.set", { name: "autoSettleDays" }] },
                        Boolean(found.length) && { k: "pick", id: "editor", label: "Open files with", value: v.editor ?? "", options: [{ id: "", label: v.editor ? "None" : "Choose an editor" }, ...found.map((e) => ({ id: e.id, label: e.name, detail: !e.installed ? "(not found)" : e.lines || e.id === "finder" ? undefined : "(without line numbers)" }))], do: ["talk.set", { name: "editor" }] },
                        on("awake", "Keep awake while agents work", "keepAwake", v.keepAwake !== false && !v.keepAwakeUnavailable, { off: v.keepAwakeUnavailable, detail: v.keepAwakeUnavailable ? "Not available on this computer." : undefined }),
                        !v.bypassAlways && on("bypass", "Allow bypass mode", "allowBypass", Boolean(v.allowBypass), { detail: "Bypass runs everything without asking", tone: "danger", sure: v.allowBypass ? undefined : { title: "Allow bypass mode?", text: "Sessions will run everything without asking: use it only in a sandbox or container.", yes: "Allow bypass mode" } }),
                    ],
                },
            ],
        };
    };
});

/** The trash, on every machine (RecentlyDeleted.tsx). */
page("deleted", () => {
    const list = asked(async () => {
        const r = await rpc.call("sessions.trash", { servers: true });
        const all = Array.isArray(r) ? { rows: r, silent: [] as string[] } : r;
        return { rows: [...all.rows].sort((a, b) => b.deletedAt - a.deletedAt), silent: all.silent };
    });
    const [back, setBack] = createSignal<ReadonlySet<string>>(new Set());
    const [busy, setBusy] = createSignal<string>();
    act({
        async "deleted.restore"(p) {
            setBusy(p.id);
            try {
                await (p.on ? rpc.call("servers.relay", { name: p.on, method: "session.restore", params: { id: p.id } }) : rpc.call("session.restore", { id: p.id }));
                setBack((s) => new Set([...s, p.id]));
            } catch (e) {
                reportError(e);
            } finally {
                setBusy(undefined);
            }
        },
        "deleted.open"(p) {
            setDeletedOpen(false);
            restoredFrom(p.id, p.on);
            return { open: p.id };
        },
    });
    return () => ({
        title: "Recently deleted", loading: !list.get() && !list.error(), error: list.error(), empty: "Nothing deleted in the last 7 days.",
        sections: [{
            foot: list.get()?.silent.length ? `Not shown: ${list.get()!.silent.map((s) => nameOn(s) ?? s).join(", ")}.` : undefined,
            rows: (list.get()?.rows ?? []).map((s: TrashedSessionSummary): PageRow => {
                const there = back().has(s.id);
                return { k: "row", id: s.id, label: s.title, detail: [nameOn(s.machine), s.projectName, there ? "Restored" : `Deleted ${ago(s.deletedAt) === "now" ? "just now" : `${ago(s.deletedAt)} ago`}`].filter(Boolean).join(" · "), value: there ? "Open" : "Restore", busy: busy() === s.id, off: busy() !== undefined, do: there ? ["deleted.open", { id: s.id, on: s.machine }] : ["deleted.restore", { id: s.id, on: s.machine }] };
            }),
        }],
    });
});
