// A computer's servers: the list its Cavvy keeps, and adding one, as the window does it (gui/src/components/Servers.tsx).
// The computer connects to them with its own SSH keys; what it adds, this phone is introduced to.

import { createMemo, onCleanup } from "solid-js";
import type { ServerSummary } from "@shared/protocol";
import { createServerForm, hostKey } from "../../../../gui/src/lib/server-form";
import { updateServerOn } from "../../../../gui/src/lib/server-update";
import { removeServerOn, syncServerOn } from "../../../../gui/src/state/servers";
import { linkFor, reportError } from "../../../../gui/src/state/app";
import { act } from "../act";
import { askAgain, machineOfKey } from "../hub";
import { asked, page, type PageRow } from "../page";
import { machineRows, nameOn } from "./sessions";
import { learnHome, typeOn } from "./terminal";

const introduced = (key: string) => {
    const m = machineOfKey(key);
    if (m) void askAgain(m).catch(() => undefined);
};

let serial = 0;
const commands = () => {
    const n = ++serial;
    return (name: string) => `${name}:${n}`;
};

page<{ key: string }>("servers", ({ key }) => {
    const cmd = commands();
    const got = asked<ServerSummary[]>(async () => (await (await linkFor(key)).call("servers.list", {})).servers);
    const call = async <T,>(f: (link: Awaited<ReturnType<typeof linkFor>>) => Promise<T>) => {
        try {
            return await f(await linkFor(key));
        } catch (e) {
            reportError(e);
            refresh();
        }
    };
    let off: (() => void) | undefined;
    let gone = false;
    const refresh = () => { if (!gone) void got.again(); };
    void linkFor(key).then((l) => { if (!gone) off = l.onEvent((e) => (e.type === "servers.changed" || e.type === "servers.link") && void got.again()); }, () => undefined);
    onCleanup(() => ((gone = true), off?.()));
    act({
        [cmd("servers.sync")]: (p) => call((l) => syncServerOn(l, p.name, p.on).finally(refresh)),
        [cmd("servers.update")]: (p) => call((l) => updateServerOn(l, p.name, {
            computer: nameOn(key) ?? key, introduced: () => introduced(key), refresh,
        })),
        [cmd("servers.remove")]: (p) => call((l) => removeServerOn(l, p.name, p.rented, () => {
            introduced(key);
            refresh();
        })),
    });
    return () => {
        const list = got.get() ?? [];
        return {
            title: "Servers", sub: nameOn(key), loading: !got.get() && !got.error(), error: got.error(), refresh: undefined, empty: undefined,
            sections: [
                { rows: list.map((s): PageRow => ({
                    k: "row", id: s.name, icon: "server.rack", label: s.name, detail: s.sync?.state === "error" ? `Sync failed: ${s.sync.error}` : s.destination, value: s.behind ? "Update" : (s.cost ?? (s.syncOn && s.sync?.state !== "error" ? "Synced" : undefined)), ...(s.behind ? { do: [cmd("servers.update"), { name: s.name }], sure: { title: `Update Cavvy on ${s.name}?`, yes: "Update" } } : {}), tone: s.sync?.state === "error" ? "warning" : undefined,
                    more: [
                        { label: s.syncOn ? "Stop syncing" : `Sync with ${nameOn(key)}`, do: [cmd("servers.sync"), { name: s.name, on: !s.syncOn }] },
                        { label: "Remove", tone: "danger" as const, do: [cmd("servers.remove"), { name: s.name, rented: s.rented }] },
                    ],
                })) },
                Boolean(got.get()) && { rows: [{ k: "row", id: "add", icon: "plus", label: "Add a server", go: ["add-server", { key }] }] },
            ],
        };
    };
});

/** The ways to add one. A server is set up by a computer: it has the SSH keys, and the Cavvy that's put there. */
page("add-machine", () => () => {
    const from = machineRows().filter((m) => !m.via);
    return {
        title: "Add a machine",
        sections: [
            { title: "Computer", rows: [{ k: "row", id: "scan", icon: "qrcode.viewfinder", label: "Scan its code", do: ["go", { page: "pair" }] }] },
            { title: "Server", foot: from.length ? undefined : "Add a Mac first: it sets servers up.", rows: from.map((m): PageRow => ({ k: "row", id: m.key, icon: "server.rack", label: from.length > 1 ? `Through ${m.name}` : "Connect over SSH", detail: from.length > 1 ? undefined : `Through ${m.name}`, value: m.note, off: !m.up, go: ["add-server", { key: m.key, from: "machine" }] })) },
        ],
    };
});

page<{ key: string; from?: "machine" }>("add-server", ({ key, from }) => {
    void learnHome(key).catch(() => undefined);
    const form = createServerForm(() => linkFor(key), () => introduced(key), "phone", reportError);
    // Keep the actions while typing, then retire them with the question.
    // Trust always refers to the actual keys in that step, never a later offer.
    const actions = createMemo(() => {
        const s = form.step();
        const cmd = commands();
        if (s.at === "form") act({
            [cmd("add-server.type")]: (p) => void (p.field === "name" ? form.setName : p.field === "to" ? form.setDestination : form.setIdentity)(p.text),
            [cmd("add-server.go")]: () => form.add(),
        });
        if (s.at === "trust" || s.at === "failed") act({ [cmd("add-server.back")]: form.back });
        if (s.at === "trust") act({ [cmd("add-server.trust")]: () => form.add(s.unknown) });
        if (s.at === "sync") act({ [cmd("add-server.sync")]: (p) => form.sync(p.yes === true) });
        if (s.at === "done") act({ [cmd("add-server.done")]: () => ({ close: from ? 2 : 1 }) });
        if (s.at === "failed") act({
            [cmd("add-server.fix")]: (p) => {
                const line = p.password ? s.problem.password : s.problem.fix;
                if (!line) return;
                form.back();
                return typeOn(key, line);
            },
        });
        return cmd;
    });
    const field = (id: string, label: string, value: string, placeholder: string): PageRow => ({ k: "field", id, label, value, placeholder, mono: true, draft: true, do: [actions()("add-server.type"), { field: id }] });
    return () => {
        const s = form.step();
        const cmd = actions();
        const here = nameOn(key);
        switch (s.at) {
            case "form":
                return {
                    title: "Add a server", sub: here,
                    sections: [{ foot: `${here} connects to it with its own SSH keys.`, rows: [field("name", "Name", form.name(), "build-box"), field("to", "Address", form.destination(), "user@host"), field("file", "SSH key file", form.identity(), "Optional")] }],
                    buttons: [{ k: "button", id: "add", label: "Add", tone: "accent", off: !form.ready(), do: [cmd("add-server.go")] }],
                };
            case "working":
                return { title: `Adding ${form.name().trim()}`, sub: here, sections: [{ rows: [{ k: "wait", id: "w", label: s.percent === undefined ? s.text : `${s.text} ${s.percent}%` }] }] };
            case "trust":
                return {
                    title: `Trust ${s.unknown.host}?`, sub: here,
                    sections: [{ foot: `${here} hasn't seen its key before.`, rows: s.unknown.fingerprints.map((f): PageRow => ({ k: "code", id: f, ...hostKey(f) })) }],
                    buttons: [{ k: "button", id: "no", label: "Cancel", do: [cmd("add-server.back")] }, { k: "button", id: "yes", label: "Trust", tone: "accent", do: [cmd("add-server.trust")] }],
                };
            case "sync":
                return {
                    title: `Sync ${s.added.name}?`, sub: here,
                    sections: [{ rows: [{ k: "note", id: "n", label: `With ${here}: settings, skills, plugins and API keys. Not sign-ins.` }] }],
                    buttons: [{ k: "button", id: "no", label: "Not now", do: [cmd("add-server.sync"), { yes: false }] }, { k: "button", id: "yes", label: "Sync", tone: "accent", do: [cmd("add-server.sync"), { yes: true }] }],
                };
            case "done": {
                const said = [s.note, s.copied].filter(Boolean).join(" ");
                return { title: `${s.name} is ready`, sub: here, sections: [{ rows: [Boolean(said) && { k: "note", id: "said", label: said }, ...s.lines.map((l): PageRow => ({ k: "note", id: l, label: l }))] }], buttons: [{ k: "button", id: "done", label: "Done", tone: "accent", do: [cmd("add-server.done")] }] };
            }
            case "failed":
                return {
                    title: `Couldn't add ${form.name().trim() || "the server"}`, sub: here,
                    sections: [{ rows: [{ k: "note", id: "m", label: s.problem.message, tone: "danger" }, Boolean(s.problem.detail) && { k: "code", id: "d", label: "Details", value: s.problem.detail }, Boolean(s.problem.fix) && { k: "code", id: "f", label: "Run this", value: s.problem.fix }] }],
                    buttons: [
                        // Typed for them there: it asks for the key's passphrase, or takes an old key away.
                        Boolean(s.problem.fix) && { k: "button", id: "fix", label: `Open a terminal on ${here}`, do: [cmd("add-server.fix")] },
                        Boolean(s.problem.password) && { k: "button", id: "key", label: "Use its password", do: [cmd("add-server.fix"), { password: true }] },
                        { k: "button", id: "back", label: "Back", tone: "accent", do: [cmd("add-server.back")] },
                    ],
                };
        }
    };
});
