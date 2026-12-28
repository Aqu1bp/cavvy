// Adding and renaming CLI accounts in Settings, on the machine the user chose.
import { batch, createSignal, onCleanup } from "solid-js";
import type { AccountInfo } from "@shared/protocol";
import { validNewAccountFolder } from "../../../src/providers/account-names";
import { nameError } from "../lib/accounts";
import { changeProvider, providerBusy, type KeyStore } from "./provider-keys";
import { reportError } from "./app";

type Problem = { field: "name" | "folder" | "form"; message: string };

export function accountForm(at: KeyStore, provider: string, login: (a: AccountInfo) => void, refreshError = reportError) {
    const [name, setName] = createSignal("");
    const [folder, setFolder] = createSignal("");
    const [problem, setProblem] = createSignal<Problem>();
    const [saving, setSaving] = createSignal(false);
    const busy = () => providerBusy(at, provider);
    let closed = false;
    onCleanup(() => { closed = true; });
    const reset = (initial = "") => batch(() => {
        setSaving(false);
        setProblem(undefined);
        setName(initial);
        setFolder("");
    });
    const edit = (field: "name" | "folder", text: string) => {
        if (closed || saving()) return;
        setProblem(undefined);
        (field === "name" ? setName : setFolder)(text);
    };
    const submit = async (id?: string) => {
        if (closed || busy() || saving()) return false;
        const label = name(), path = id ? "" : folder();
        const invalid = nameError(label);
        if (invalid) setProblem({ field: "name", message: invalid });
        else if (path && !validNewAccountFolder(path)) setProblem({ field: "folder", message: "Use an absolute folder with plain characters and no '..'." });
        else setProblem(undefined);
        if (problem()) return false;
        const saved = await changeProvider(at, provider, async () => {
            setSaving(true);
            let added: AccountInfo | undefined;
            try {
                if (id) await at.link.call("accounts.rename", { provider, id, name: label });
                else added = await at.link.call("accounts.add", { provider, id: crypto.randomUUID(), name: label, ...(path ? { folder: path } : {}) });
            } catch (e) {
                if (closed) return reportError(e);
                const message = e instanceof Error ? e.message : String(e);
                const field = /name/i.test(message) ? "name" : path && /folder|director|project|symlink/i.test(message) ? "folder" : "form";
                setProblem({ field, message });
                setSaving(false);
                return;
            }
            // Only the originating form may open a terminal. A refresh failure
            // must never offer to create the same account a second time.
            if (added && !closed) login(added);
            void at.changed().catch((e) => closed ? reportError(e) : refreshError(e));
            return true;
        });
        return !!saved && !closed;
    };
    return { name, folder, edit, problem, reset, submit, saving, busy };
}
