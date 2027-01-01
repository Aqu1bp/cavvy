// Setup, the quick paste box and a provider's own row all write through the
// machine that showed the form. The server decides whose key it is.
import { createSignal, onCleanup } from "solid-js";
import type { ProviderInfo } from "@shared/protocol";
import type { Rpc } from "../lib/rpc";
import { resetToast } from "../lib/reset-toast";
import { reportError, toast } from "./app";

export interface KeyStore {
    server?: string;
    link: Pick<Rpc, "call">;
    changed(): Promise<void>;
}

// A refresh can replace the row before it finishes. Keep the guard across
// remounts, independently for each machine and provider.
const [changing, setChanging] = createSignal<ReadonlySet<string>>(new Set());
// In a server window, "" targets the user's computer and undefined the server.
const slot = (at: Pick<KeyStore, "server">, provider = "") => `${at.server ?? "\0"}\0${provider}`;
export const providerBusy = (at: Pick<KeyStore, "server">, provider?: string) => changing().has(slot(at, provider));

export async function changeProvider<T>(at: KeyStore, provider: string | undefined, run: () => Promise<T>) {
    const id = slot(at, provider);
    if (changing().has(id)) return;
    setChanging((ids) => new Set(ids).add(id));
    try {
        return await run();
    } finally {
        setChanging((ids) => {
            const left = new Set(ids);
            left.delete(id);
            return left;
        });
    }
}

export function providerKey(at: KeyStore, o: {
    provider?: () => ProviderInfo | undefined;
    saved?: () => void;
    failed?: (e: unknown) => void;
    quiet?: boolean;
} = {}) {
    const [value, setValue] = createSignal("");
    let closed = false, revision = 0;
    onCleanup(() => { closed = true; setValue(""); });
    const edit = (text: string) => {
        if (closed) return;
        revision++;
        setValue(text);
    };
    const save = async () => {
        if (closed) return;
        const key = value().trim();
        if (!key) return;
        const p = o.provider?.();
        if (o.provider && (!p?.requiresKey || p.source?.startsWith("$"))) return;
        const id = p?.id, name = p?.name, mine = revision;
        const current = () => !closed && mine === revision;
        await changeProvider(at, id, async () => {
            let saved;
            try {
                saved = await at.link.call("providers.setKey", id ? { provider: id, key } : { key });
            } catch (e) {
                if (current() && o.failed) o.failed(e);
                else reportError(e);
                return;
            }
            if (!o.quiet) toast(name ? `Saved the ${name} key ${saved.masked}` : `Saved a ${saved.provider} key ${saved.masked}`, "success");
            if (saved.warning) toast(saved.warning, "warn");
            // A late edit still belongs to the user, including a second paste
            // of the same text. A failure to reload doesn't undo the save.
            if (current()) {
                edit("");
                o.saved?.();
            }
            await at.changed().catch(reportError);
        });
    };
    return { value, edit, save, busy: () => providerBusy(at, o.provider?.()?.id) };
}

export async function removeProvider(at: KeyStore, p: ProviderInfo) {
    const { id, name, agentCli } = p;
    if (!p.configured || (!agentCli && (!p.requiresKey || p.source?.startsWith("$")))) return;
    const signedIn = !agentCli?.accounts || agentCli.accounts.some((a) => a.signedIn);
    await changeProvider(at, id, async () => {
        const result = await at.link.call("providers.removeKey", { provider: id });
        await at.changed();
        toast(agentCli ? `Turned off ${name}${signedIn ? "; it stays signed in" : ""}` : `Removed the ${name} key`);
        resetToast(result?.reset);
    });
}
