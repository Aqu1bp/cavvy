// A computer's servers: the list its Cavvy keeps, and adding one, as the window does it (gui/src/components/Servers.tsx).
// The computer connects to them with its own SSH keys; what it adds, this phone is introduced to.

import { createSignal, onCleanup } from "solid-js";
import type { AddResult, ServerProblem, ServerSummary, UnknownHost, UpdateResult } from "@shared/protocol";
import { checkLines } from "../../../../gui/src/lib/server-check";
import { saySync } from "../../../../gui/src/state/servers";
import { linkFor, reportError, toast } from "../../../../gui/src/state/app";
import { act } from "../act";
import { askAgain, machineOfKey } from "../hub";
import { asked, page, type PageRow } from "../page";
import { machineRows, nameOn } from "./sessions";
import { learnHome, typeOn } from "./terminal";

const introduced = (key: string) => {
    const m = machineOfKey(key);
    if (m) void askAgain(m).catch(() => undefined);
};
/** As a shell takes it: whole, whatever is in it. A home folder's ~ still means that. */
const quoted = (s: string) => (/^[\w@%+=:,./~-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const words = (p: ServerProblem) => [p.message, p.detail, p.fix].filter(Boolean).join(" ");

page<{ key: string }>("servers", ({ key }) => {
    const got = asked<ServerSummary[]>(async () => (await (await linkFor(key)).call("servers.list", {})).servers);
    const call = async <T,>(f: (link: Awaited<ReturnType<typeof linkFor>>) => Promise<T>) => {
        try {
            return await f(await linkFor(key));
        } catch (e) {
            reportError(e);
        } finally {
            void got.again();
        }
    };
    let off: (() => void) | undefined;
    let gone = false;
    void linkFor(key).then((l) => { if (!gone) off = l.onEvent((e) => (e.type === "servers.changed" || e.type === "servers.link") && void got.again()); }, () => undefined);
    onCleanup(() => ((gone = true), off?.()));
    const update = (name: string, o: { stop?: boolean; trust?: string[] } = {}): Promise<unknown> =>
        call(async (l) => {
            toast(`Updating ${name}…`, "info");
            const r: UpdateResult = await l.call("servers.update", { name, ...o });
            if (r.status === "updated") introduced(key), toast(r.note ?? `Updated ${name}`, "success");
            else if (r.status === "busy") toast(`${r.working + r.waiting} ${r.working + r.waiting === 1 ? "session" : "sessions"} on ${name} would stop`, "warn", { label: "Update anyway", run: () => void update(name, { ...o, stop: true }) }, 30_000);
            else if (r.status === "unknown-host") toast(`${nameOn(key)} hasn't seen ${name}'s key before: ${r.unknown.fingerprints.join(", ")}`, "warn", { label: "Trust", run: () => void update(name, { ...o, trust: r.unknown.fingerprints }) }, 60_000);
            else toast(words(r.problem), "error");
        });
    act({
        "servers.sync": (p) =>
            call(async (l) => {
                await l.call("servers.setSync", { name: p.name, on: p.on });
                saySync(p.name, p.on, (await l.call("servers.sync", { name: p.name })).results[0]);
            }),
        "servers.update": (p) => update(p.name),
        "servers.remove": (p) =>
            call(async (l) => {
                await l.call("servers.remove", { name: p.name });
                introduced(key);
                toast(p.rented ? `Removed ${p.name}. Its server still runs.` : `Removed ${p.name}`, "info", { label: "Undo", run: () => call(async (x) => (await x.call("servers.restore", { name: p.name }), introduced(key))).then(() => undefined) });
            }),
    });
    return () => {
        const list = got.get() ?? [];
        return {
            title: "Servers", sub: nameOn(key), loading: !got.get() && !got.error(), error: got.error(), refresh: undefined, empty: undefined,
            sections: [
                { rows: list.map((s): PageRow => ({
                    k: "row", id: s.name, icon: "server.rack", label: s.name, detail: s.sync?.state === "error" ? `Sync failed: ${s.sync.error}` : s.destination, value: s.behind ? "Update" : (s.cost ?? (s.syncOn && s.sync?.state !== "error" ? "Synced" : undefined)), ...(s.behind ? { do: ["servers.update", { name: s.name }], sure: { title: `Update Cavvy on ${s.name}?`, yes: "Update" } } : {}), tone: s.sync?.state === "error" ? "warning" : undefined,
                    more: [
                        { label: s.syncOn ? "Stop syncing" : `Sync with ${nameOn(key)}`, do: ["servers.sync", { name: s.name, on: !s.syncOn }] },
                        { label: "Remove", tone: "danger" as const, do: ["servers.remove", { name: s.name, rented: s.rented }] },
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
            { title: "Server", foot: from.length ? undefined : "Add a Mac first: it sets servers up.", rows: from.map((m): PageRow => ({ k: "row", id: m.key, icon: "server.rack", label: from.length > 1 ? `Through ${m.name}` : "Connect over SSH", detail: from.length > 1 ? undefined : `Through ${m.name}`, value: m.note, off: !m.up, go: ["add-server", { key: m.key }] })) },
        ],
    };
});

type Step =
    | { at: "form" }
    | { at: "working"; text: string; pct?: number }
    | { at: "trust"; unknown: UnknownHost }
    | { at: "sync"; added: Extract<AddResult, { status: "added" }> }
    | { at: "done"; name: string; said: string; lines: string[] }
    | { at: "failed"; problem: ServerProblem };

page<{ key: string }>("add-server", ({ key }) => {
    const [name, setName] = createSignal("");
    const [to, setTo] = createSignal("");
    const [file, setFile] = createSignal("");
    const [step, setStep] = createSignal<Step>({ at: "form" });
    void learnHome(key).catch(() => undefined);
    let off: (() => void) | undefined;
    let gone = false;
    void linkFor(key).then((l) => { if (!gone) off = l.onEvent((e) => { if (e.type === "servers.progress" && e.name === name().trim() && step().at === "working") setStep({ at: "working", text: e.text, pct: e.percent }); }); }, () => undefined);
    onCleanup(() => ((gone = true), off?.()));
    const finish = async (r: Extract<AddResult, { status: "added" }>, copied?: string) => {
        introduced(key);
        const lines = await linkFor(key).then((l) => l.call("servers.check", { name: r.name })).then((c) => checkLines(r.name, c), () => []);
        // Signed in from its own page here.
        setStep({ at: "done", name: r.name, said: [r.note, copied, r.left && `Left on ${nameOn(key)}, as they could hold a key: ${r.left}.`].filter(Boolean).join(" "), lines: lines.map((x) => x.replace(": Settings → Providers.", ".")) });
    };
    const failed = (e: unknown) => setStep({ at: "failed", problem: { message: (e as Error).message } });
    act({
        "add-server.type": (p) => void (p.field === "name" ? setName : p.field === "to" ? setTo : setFile)(p.text),
        "add-server.back": () => void setStep({ at: "form" }),
        async "add-server.go"(p) {
            if (!name().trim() || !to().trim()) return;
            setStep({ at: "working", text: "Connecting…" });
            try {
                const r = await (await linkFor(key)).call("servers.add", { name: name().trim(), destination: to().trim(), ...(file().trim() ? { identityFile: file().trim() } : {}), ...(p.trust ? { trust: p.trust } : {}) });
                setStep(r.status === "unknown-host" ? { at: "trust", unknown: r.unknown } : r.status === "failed" ? { at: "failed", problem: r.problem } : { at: "sync", added: r });
            } catch (e) {
                failed(e);
            }
        },
        /** Its password is asked for once, by ssh itself, in a terminal there: the key goes on the server. */
        "add-server.key": () => {
            const line = `ssh-copy-id ${file().trim() ? `-i ${quoted(file().trim())} ` : ""}${quoted(to().trim())}`;
            setStep({ at: "form" });
            return typeOn(key, line);
        },
        "add-server.fix": (p) => (setStep({ at: "form" }), typeOn(key, p.line)),
        async "add-server.sync"(p) {
            const s = step();
            if (s.at !== "sync") return;
            const added = { ...s.added, left: undefined };
            setStep({ at: "working", text: p.yes ? "Syncing…" : "Finishing…" });
            try {
                const l = await linkFor(key);
                await l.call("servers.setSync", { name: added.name, on: p.yes });
                const r = p.yes ? (await l.call("servers.sync", { name: added.name })).results[0] : undefined;
                await finish(added, r && !r.ok ? r.error : undefined);
            } catch (e) {
                await finish(added, (e as Error).message);
            }
        },
    });
    const field = (id: string, label: string, value: string, placeholder: string): PageRow => ({ k: "field", id, label, value, placeholder, mono: true, draft: true, do: ["add-server.type", { field: id }] });
    return () => {
        const s = step();
        const here = nameOn(key);
        switch (s.at) {
            case "form":
                return {
                    title: "Add a server", sub: here,
                    sections: [{ foot: `${here} connects to it with its own SSH keys.`, rows: [field("name", "Name", name(), "build-box"), field("to", "Address", to(), "user@host"), field("file", "SSH key file", file(), "Optional")] }],
                    buttons: [{ k: "button", id: "add", label: "Add", tone: "accent", off: !name().trim() || !to().trim(), do: ["add-server.go"] }],
                };
            case "working":
                return { title: `Adding ${name().trim()}`, sub: here, sections: [{ rows: [{ k: "wait", id: "w", label: s.pct === undefined ? s.text : `${s.text} ${s.pct}%` }] }] };
            case "trust":
                return {
                    title: `Trust ${s.unknown.host}?`, sub: here,
                    sections: [{ foot: `${here} hasn't seen its key before.`, rows: s.unknown.fingerprints.map((f): PageRow => { const m = /^(\S+) \((\S+)\)$/.exec(f); return { k: "code", id: f, label: m?.[2] ?? "Key", value: m?.[1] ?? f }; }) }],
                    buttons: [{ k: "button", id: "no", label: "Cancel", do: ["add-server.back"] }, { k: "button", id: "yes", label: "Trust", tone: "accent", do: ["add-server.go", { trust: s.unknown.fingerprints }] }],
                };
            case "sync":
                return {
                    title: `Sync ${s.added.name}?`, sub: here,
                    sections: [{ rows: [{ k: "note", id: "n", label: `With ${here}: settings, skills, plugins and API keys. Not sign-ins.` }] }],
                    buttons: [{ k: "button", id: "no", label: "Not now", do: ["add-server.sync", { yes: false }] }, { k: "button", id: "yes", label: "Sync", tone: "accent", do: ["add-server.sync", { yes: true }] }],
                };
            case "done":
                return { title: `${s.name} is ready`, sub: here, sections: [{ rows: [Boolean(s.said) && { k: "note", id: "said", label: s.said }, ...s.lines.map((l): PageRow => ({ k: "note", id: l, label: l }))] }], buttons: [{ k: "button", id: "done", label: "Done", tone: "accent", closes: true }] };
            case "failed":
                return {
                    title: `Couldn't add ${name().trim() || "the server"}`, sub: here,
                    sections: [{ rows: [{ k: "note", id: "m", label: s.problem.message, tone: "danger" }, Boolean(s.problem.detail) && { k: "code", id: "d", label: "Details", value: s.problem.detail }, Boolean(s.problem.fix) && { k: "code", id: "f", label: "Run this", value: s.problem.fix }] }],
                    buttons: [
                        // Typed for them there: it asks for the key's passphrase, or takes an old key away.
                        Boolean(s.problem.fix) && { k: "button", id: "fix", label: `Open a terminal on ${here}`, do: ["add-server.fix", { line: s.problem.fix }] },
                        s.problem.password && { k: "button", id: "key", label: "Use its password", do: ["add-server.key"] },
                        { k: "button", id: "back", label: "Back", tone: "accent", do: ["add-server.back"] },
                    ],
                };
        }
    };
});
