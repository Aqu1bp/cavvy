// Adding a server through the computer that will manage it. The two apps
// supply that computer's connection and introduce new machines differently.
import { batch, createSignal, onCleanup } from "solid-js";
import type { AddResult, ServerProblem, UnknownHost } from "@shared/protocol";
import type { Rpc } from "./rpc";
import { checkLines } from "./server-check";

export type AddStep =
    | { at: "form" }
    | { at: "working"; text: string; percent?: number }
    | { at: "trust"; unknown: UnknownHost }
    | { at: "sync"; added: Extract<AddResult, { status: "added" }> }
    | { at: "done"; name: string; note?: string; copied?: string; lines: string[] }
    | { at: "failed"; problem: ServerProblem };

export function hostKey(fingerprint: string) {
    const m = /^(\S+) \((\S+)\)$/.exec(fingerprint);
    return { label: m?.[2] ?? "Key", value: m?.[1] ?? fingerprint };
}

export function createServerForm(connect: () => Rpc | Promise<Rpc>, introduced: () => void, client: "desktop" | "phone", report: (e: unknown) => void) {
    const [name, setName] = createSignal("");
    const [destination, setDestination] = createSignal("");
    const [identity, setIdentity] = createSignal("");
    const [step, setStep] = createSignal<AddStep>({ at: "form" });
    const ready = () => step().at === "form" && !!name().trim() && !!destination().trim();
    // A queued keystroke must not change the destination of a trust prompt.
    const edit = (put: (value: string) => void) => (value: string) => {
        if (step().at === "form") put(value);
    };
    let closed = false;
    let off: (() => void) | undefined;
    let connection: Rpc | undefined;

    const back = () => {
        if (step().at !== "trust" && step().at !== "failed") return;
        connection = undefined;
        setStep({ at: "form" });
    };
    const reset = () => {
        if (step().at === "working") return false;
        // Escape or Back can leave the sync question unanswered. The
        // server was already added, but nobody has asked us to sync it.
        if (step().at === "sync") introduced();
        connection = undefined;
        batch(() => {
            setName("");
            setDestination("");
            setIdentity("");
            setStep({ at: "form" });
        });
        return true;
    };
    onCleanup(() => {
        closed = true;
        off?.();
        if (step().at === "sync") introduced();
    });

    const add = async (offer?: UnknownHost) => {
        const s = step();
        if (closed || (offer ? s.at !== "trust" || s.unknown !== offer : !ready())) return;
        const draft = {
            name: name().trim(), destination: destination().trim(),
            ...(identity().trim() ? { identityFile: identity().trim() } : {}),
            ...(offer ? { trust: offer.fingerprints } : {}),
        };
        setStep({ at: "working", text: "Connecting…" });
        try {
            const link = await connect();
            if (closed) return;
            if (offer && link !== connection) throw new Error("The connection changed. Try again.");
            connection = link;
            off = link.onEvent((e) => {
                if (e.type === "servers.progress" && e.name === draft.name) setStep({ at: "working", text: e.text, percent: e.percent });
            });
            const r = await link.call("servers.add", draft);
            if (closed) {
                if (r.status === "added") introduced();
                else if (r.status === "failed") report(new Error(r.problem.message));
                return;
            }
            if (r.status === "unknown-host") setStep({ at: "trust", unknown: r.unknown });
            else if (r.status === "failed") setStep({ at: "failed", problem: r.problem });
            else setStep({ at: "sync", added: r });
        } catch (e) {
            if (closed) report(e);
            else setStep({ at: "failed", problem: { message: (e as Error).message } });
        } finally {
            off?.();
            off = undefined;
        }
    };

    const sync = async (yes: boolean) => {
        const s = step();
        if (closed || s.at !== "sync" || !connection) return;
        const link = connection;
        const { name, note } = s.added;
        setStep({ at: "working", text: yes ? "Syncing…" : "Finishing…" });
        let copied: string | undefined;
        try {
            await link.call("servers.setSync", { name, on: yes });
            if (yes) {
                const r = (await link.call("servers.sync", { name })).results[0];
                if (!r?.ok) copied = r?.error ?? `Couldn't sync ${name}`;
            }
        } catch (e) {
            copied = (e as Error).message;
        }
        introduced();
        if (closed) {
            if (copied) report(new Error(copied));
            return;
        }
        let lines: string[] = [];
        try {
            lines = checkLines(name, await link.call("servers.check", { name }), client);
        } catch {
            // The server is already added even if its tools can't be checked.
        }
        if (!closed) setStep({ at: "done", name, note, copied, lines });
        else if (copied) report(new Error(copied));
    };

    return {
        step, name, destination, identity, ready, add, sync, back, reset,
        setName: edit(setName), setDestination: edit(setDestination), setIdentity: edit(setIdentity),
    };
}
