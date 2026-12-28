// A machine's accounts and keys (gui/src/components/Accounts.tsx, Settings.tsx ProviderRow, CliEnv.tsx), over its
// connection. A sign-in runs in a terminal there, as from the Mac.

import { createEffect, createSignal, on, onCleanup } from "solid-js";
import type { AccountInfo, AgentInstanceInfo, ProviderInfo } from "@shared/protocol";
import { planLimitKey } from "@shared/protocol";
import { readPlanLimits } from "../../../../gui/src/lib/limits";
import { providerCredits } from "@shared/plan-credits";
import { accountProblem, accountStatus, instanceMeta, isDefaultAccount, mainAccount, nameError, planLabel } from "../../../../gui/src/lib/accounts";
import { createEnvEditor, instanceFields, valueHint, type EnvEditorState } from "../../../../gui/src/lib/cli-env";
import { now } from "../../../../gui/src/lib/clock";
import { plural } from "../../../../gui/src/lib/format";
import { providerBusy, providerKey, removeProvider, type KeyStore } from "../../../../gui/src/state/provider-keys";
import { removedToast, resetToast, shortName } from "../../../../gui/src/lib/reset-toast";
import { linkFor, machineReady, reportError, toast } from "../../../../gui/src/state/app";
import { serverTouched } from "../../../../gui/src/state/servers";
import { act } from "../act";
import { asked, page, type PageRow } from "../page";
import { openExternal } from "../platform";
import { nameOn } from "./sessions";
import { learnHome, loginOn } from "./terminal";

const said = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Said again when something elsewhere changed what a machine has (a key saved on a page over this one). */
export const [touched, setTouched] = createSignal(0);
const call = async <M extends Parameters<Awaited<ReturnType<typeof linkFor>>["call"]>[0]>(key: string, method: M, params: unknown): Promise<any> => (await linkFor(key)).call(method, params as never);
async function changed(key: string) {
    setTouched((n) => n + 1);
    await machineReady(key, await linkFor(key));
}
function keyStore(key: string): KeyStore {
    return { server: key, link: { call: (method, params) => call(key, method, params) }, changed: () => changed(key) };
}

// Each form owns its actions until the page closes. A late save cannot reach
// a different provider or another machine's copy of the same setup.
let form = 0;
function formActions() {
    const seq = ++form;
    return (name: string) => `${name}:${seq}`;
}

page<{ key: string }>("providers", ({ key }) => {
    void learnHome(key);
    const list = asked<ProviderInfo[]>(() => call(key, "providers.list", {}));
    const action = formActions();
    const { value: paste, edit, save, busy: adding } = providerKey(keyStore(key));
    const [ack, setAck] = createSignal(0);
    createEffect(on([touched, serverTouched], () => void list.again(), { defer: true }));
    act({
        [action("keys.paste")]: (p) => { edit(p.text); setAck(p.edit ?? 0); },
        [action("keys.add")]: save,
    });
    const line = (p: ProviderInfo): PageRow => {
        const cli = p.agentCli;
        const a = cli?.accounts ?? [];
        const one = a.length === 1 ? a[0] : undefined;
        const main = mainAccount(p);
        const bad = one && p.configured ? accountProblem(one) : undefined;
        const detail = cli
            ? cli.installed === false ? (cli.installing ? "Installing…" : cli.installError ? "Couldn't install" : "Not installed") : !p.configured ? "Not set up" : a.length > 1 ? plural(a.length, "account") : (bad ?? (one?.free ? "Free models" : (one?.email ?? (one?.signedIn ? "Signed in" : undefined))))
            : (p.masked ?? (!p.configured ? "Not set up" : p.local ? "Running" : "Connected"));
        return { k: "row", id: p.id, provider: p.id, label: p.name, detail, value: cli ? (p.configured ? planLabel(main?.plan) : undefined) : p.source && p.source !== "local" ? p.source : undefined, tone: bad ? "danger" : undefined, go: ["provider", { key, id: p.id }] };
    };
    return () => {
        const all = list.get() ?? [];
        const models = all.filter((p) => !p.search);
        const where = nameOn(key) ?? "that machine";
        return {
            title: "Providers", sub: where, loading: !list.get() && !list.error(), error: list.error(), refresh: undefined,
            sections: !list.get() ? [] : [
                { title: "Subscriptions", rows: models.filter((p) => p.agentCli).map(line) },
                { title: "API keys", foot: `Kept on ${where}.`, rows: [...models.filter((p) => !p.agentCli && !p.local && p.configured).map(line), { k: "field", id: "paste", value: paste(), ack: ack(), off: adding(), placeholder: "Paste a key from any provider", secret: true, draft: true, do: [action("keys.paste")] }, Boolean(paste().trim()) && { k: "button", id: "add", label: "Add", busy: adding(), off: adding(), do: [action("keys.add")] }] },
                { title: `On ${where}`, rows: models.filter((p) => !p.agentCli && p.local).map(line) },
                { title: "More providers", rows: models.filter((p) => !p.agentCli && !p.local && !p.configured).map(line) },
                { title: "Web search", rows: all.filter((p) => p.search).map(line) },
            ],
        };
    };
});

page<{ key: string; id: string }>("provider", ({ key, id }) => {
    const list = asked<ProviderInfo[]>(() => call(key, "providers.list", {}));
    const limits = asked(() => linkFor(key).then(readPlanLimits));
    createEffect(on([touched, serverTouched], () => void list.again(), { defer: true }));
    const it = () => list.get()?.find((p) => p.id === id);
    const [busy, setBusy] = createSignal<string>();
    const [error, setError] = createSignal<string>();
    const at = keyStore(key);
    const action = formActions();
    const [ack, setAck] = createSignal(0);
    const secret = providerKey(at, { provider: it, failed: (e) => setError(said(e)) });
    let closed = false;
    onCleanup(() => { closed = true; });
    const work = async (what: string, f: () => Promise<unknown>) => {
        if (busy()) return;
        setBusy(what);
        setError(undefined);
        try {
            return await f();
        } catch (e) {
            if (closed) reportError(e);
            else setError(said(e));
        } finally {
            setBusy(undefined);
        }
    };
    const again = async () => {
        await call(key, "accounts.list", { provider: id, refresh: true });
        await list.again();
    };
    let checked = false;
    createEffect(() => {
        const p = it();
        if (checked || !p?.agentCli || p.agentCli.installed === false || !(p.configured || (p.agentCli.accounts?.length ?? 0) > 1)) return;
        checked = true;
        void again().catch((e) => setError(said(e)));
    });
    const signIn = (account: string, name: string) => loginOn(key, { provider: id, accountId: account, name: [it()!.name, account === "default" ? undefined : name].filter(Boolean).join(" · ") });
    act({
        [action("provider.signin")](p) {
            signIn(p.account, it()!.agentCli!.accounts!.find((x) => x.id === p.account)!.name);
        },
        [action("provider.install")]: () => loginOn(key, { provider: id, accountId: "default", install: true, name: `Install · ${it()!.name}` }),
        [action("provider.connect")]: () => work("connect", async () => {
            const r = await call(key, "providers.connectCli", { provider: id }).catch((e) => {
                // Signed in first: that turns it on.
                if ((e as { code?: string }).code !== "not_signed_in") throw e;
                signIn("default", "Default");
            });
            if (!r) return;
            toast(`Using your ${it()?.agentCli?.plan ?? it()?.name}`, "success");
            if (r.warning) toast(r.warning, "warn");
            await changed(key);
        }),
        [action("provider.refresh")]: () => work("refresh", again),
        [action("provider.key")]: (p) => { secret.edit(p.text); setAck(p.edit ?? 0); setError(undefined); },
        [action("provider.saveKey")]: () => work("key", secret.save),
        [action("provider.off")]: () => work("off", async () => {
            const p = it();
            if (p) await removeProvider(at, p);
        }),
        [action("provider.site")]: () => openExternal(it()!.keyUrl!),
        [action("account.default")]: (p) => work("account", async () => (await call(key, "accounts.setDefault", { provider: id, id: p.account }), changed(key))),
        [action("account.remove")]: (p) => work("account", async () => (await call(key, "accounts.remove", { provider: id, id: p.account, confirmedFolder: p.folder }), changed(key))),
        [action("instance.remove")]: (p) => work("instance", async () => {
            const r = await call(key, "providers.removeInstance", { id: p.instance });
            removedToast(p.name, r?.reset);
            await changed(key);
        }),
    });
    const account = (p: ProviderInfo, a: AccountInfo): PageRow => {
        const status = accountStatus(a);
        const plan = limits.get()?.find((l) => planLimitKey(l.provider, l.accountId) === planLimitKey(id, a.id));
        const main = isDefaultAccount(p, a);
        return {
            k: "row", id: a.id, label: a.name, detail: [a.email, planLabel(a.plan), plan?.creditBalance && providerCredits(a, plan, now())].filter(Boolean).join(" · ") || (a.free ? "Free models" : undefined), value: status ?? (main && (p.agentCli?.accounts?.length ?? 0) > 1 ? "Default" : undefined), tone: a.invalid || a.signedIn === false ? "danger" : undefined,
            do: a.signedIn === false && !a.invalid ? [action("provider.signin"), { account: a.id }] : undefined,
            more: [
                { label: a.signedIn ? "Sign in again" : "Sign in", do: [action("provider.signin"), { account: a.id }] },
                ...(main ? [] : [{ label: "Use for new sessions", do: [action("account.default"), { account: a.id }] as [string, Record<string, unknown>] }]),
                ...(a.id === "default" ? [] : [
                    { label: "Rename…", do: ["go", { page: "account", key, provider: id, id: a.id, name: a.name }] as [string, Record<string, unknown>] },
                    { label: "Remove…", tone: "danger" as const, do: [action("account.remove"), { account: a.id, folder: a.folder }] as [string, Record<string, unknown>], sure: { title: `Remove ${a.name}?`, text: a.managed && !a.invalid ? `Deletes the folder ${a.folder}. Its sign-in isn't revoked.` : "Its folder stays.", yes: "Remove" } },
                ]),
            ],
        };
    };
    return () => {
        const p = it();
        if (!p) return { title: "", loading: !list.error() && !list.get(), error: list.error(), sections: [], empty: "Not here any more." };
        const cli = p.agentCli;
        const wrong = error() && { k: "note" as const, id: "error", label: error(), tone: "danger" as const };
        if (!cli)
            return {
                title: p.name, sub: nameOn(key),
                sections: [
                    { foot: p.masked && p.source?.startsWith("$") ? `From ${p.source}` : undefined, rows: [Boolean(p.masked) && { k: "row", id: "key", label: "Key", value: p.masked, mono: "value" }, !p.masked && !p.requiresKey && { k: "note", id: "state", label: p.configured ? (p.local ? "Running" : "Connected") : p.id === "vertex" ? "Run cavvy auth add vertex in a terminal" : "Set up in the terminal" }, wrong] },
                    p.requiresKey && !p.source?.startsWith("$") && { rows: [{ k: "field", id: "new", label: p.configured ? "New key" : "Key", value: secret.value(), ack: ack(), off: secret.busy(), placeholder: "Paste the key", secret: true, draft: true, do: [action("provider.key")] }, { k: "button", id: "save", label: "Save", busy: busy() === "key", off: !secret.value().trim() || busy() !== undefined || secret.busy(), do: [action("provider.saveKey")] }, Boolean(p.keyUrl) && !p.configured && { k: "button", id: "site", label: "Get a key", do: [action("provider.site")] }] },
                    p.requiresKey && p.configured && !p.source?.startsWith("$") && { rows: [{ k: "button", id: "off", label: "Remove key", tone: "danger", off: providerBusy(at, id), do: [action("provider.off")], sure: { title: `Remove the ${p.name} key?`, text: "Sessions on its models stop until you add one again.", yes: "Remove" } }] },
                ],
            };
        const installed = cli.installed !== false;
        return {
            title: p.name, sub: nameOn(key),
            sections: [
                !installed && { foot: cli.installError, rows: [{ k: "note", id: "state", label: cli.installing ? "Installing…" : "Not installed" }, !cli.installing && (cli.installable ? { k: "button", id: "install", label: "Install", do: [action("provider.install")] } : p.keyUrl ? { k: "button", id: "site", label: "Install", do: [action("provider.site")] } : undefined)] },
                installed && !p.configured && { rows: [{ k: "button", id: "connect", label: `Use my ${cli.plan}`, busy: busy() === "connect", off: busy() !== undefined, do: [action("provider.connect")] }, wrong] },
                installed && Boolean(cli.accounts?.length) && {
                    title: "Accounts", foot: cli.accounts!.some((a) => a.sharing) ? `Some of your ${p.name} setup isn't shared with every account.` : undefined,
                    rows: [...cli.accounts!.map((a) => account(p, a)), cli.multiAccount !== false && { k: "row", id: "add", icon: "plus", label: "Add account…", go: ["account", { key, provider: id }] }, p.configured && wrong],
                },
                installed && Boolean(cli.instances?.length) && { title: "Other setups", rows: cli.instances!.map((i): PageRow => ({ k: "row", id: i.id, label: i.name, detail: instanceMeta(i), go: ["instance", { key, provider: id, instance: i }], more: [{ label: "Remove…", tone: "danger", do: [action("instance.remove"), { instance: i.id, name: i.name }], sure: { title: `Remove ${i.name}?`, text: "Sessions using it will need another model.", yes: "Remove" } }] })) },
                installed && { rows: [p.configured && { k: "row", id: "env", label: "Environment variables", value: cli.env?.length ? String(cli.env.length) : undefined, go: ["cli-env", { key, provider: id }] }, { k: "row", id: "another", label: `Add another ${p.name}…`, go: ["instance", { key, provider: id }] }, { k: "button", id: "refresh", label: "Refresh status", busy: busy() === "refresh", off: busy() !== undefined, do: [action("provider.refresh")] }, p.configured && { k: "button", id: "off", label: "Turn off", tone: "danger", do: [action("provider.off")], sure: { title: `Turn off ${p.name}?`, text: "Its models leave the picker. Your sign-in stays.", yes: "Turn off" } }] },
            ],
        };
    };
});

/** An account added or renamed. */
page<{ key: string; provider: string; id?: string; name?: string }>("account", ({ key, provider, id, name: was }) => {
    const [name, setName] = createSignal(was ?? "");
    const [folder, setFolder] = createSignal("");
    const [error, setError] = createSignal<string>();
    const [busy, setBusy] = createSignal(false);
    act({
        "account.name": (p) => void setName(p.text),
        "account.folder": (p) => void setFolder(p.text),
        async "account.save"() {
            const invalid = nameError(name());
            if (invalid) return void setError(invalid);
            setBusy(true);
            setError(undefined);
            try {
                if (id) await call(key, "accounts.rename", { provider, id, name: name() });
                else {
                    const a: AccountInfo = await call(key, "accounts.add", { provider, id: crypto.randomUUID(), name: name(), ...(folder().trim() ? { folder: folder().trim() } : {}) });
                    loginOn(key, { provider, accountId: a.id, name: a.name });
                }
                void changed(key).catch(reportError);
                return { close: 1 };
            } catch (e) {
                setError(said(e));
            } finally {
                setBusy(false);
            }
        },
    });
    return () => ({
        title: id ? "Rename account" : "Add account",
        sections: [
            { rows: [{ k: "field", id: "name", label: "Name", value: name(), placeholder: "Work", draft: true, do: ["account.name"] }, error() && { k: "note", id: "error", label: error(), tone: "danger" }] },
            !id && { foot: "An existing folder is used as it is, without Default's settings and history.", rows: [{ k: "field", id: "folder", label: "Folder", value: folder(), placeholder: "Optional", mono: true, draft: true, do: ["account.folder"] }] },
        ],
        buttons: [{ k: "button", id: "save", label: id ? "Rename" : "Create and sign in", busy: busy(), off: busy() || !name().trim(), do: ["account.save"] }],
    });
});

function variableForm(key: string, env: EnvEditorState) {
    const [error, setError] = createSignal<string>();
    const [busy, setBusy] = createSignal(false);
    let closed = false;
    onCleanup(() => { closed = true; });
    const action = formActions();
    const save = async (write: () => Promise<void>) => {
        if (closed || busy() || env.blocked()) return;
        setBusy(true);
        setError(undefined);
        try {
            await write();
            void changed(key).catch(reportError);
            if (!closed) return { close: 1 };
        } catch (e) {
            if (closed) reportError(e);
            else setError(said(e));
        } finally {
            setBusy(false);
        }
    };
    act({
        [action("env.name")]: (p) => { if (!busy()) env.rename(p.row, p.text); },
        [action("env.value")]: (p) => { if (!busy()) env.value(p.row, p.text); },
        [action("env.secret")]: (p) => { if (!busy()) env.secret(p.row, p.on); },
        [action("env.remove")]: (p) => { if (!busy()) env.remove(p.row); },
        [action("env.add")]: () => { if (!busy()) env.add(); },
    });
    const vars = () => {
        const bad = env.problems();
        const off = busy() || undefined;
        return [
            ...env.rows().map((r, i) => ({
                title: i ? undefined : "Variables",
                foot: bad.get(r.key),
                rows: [
                    { k: "field", id: `${r.key}n`, label: "Name", value: r.name, placeholder: "NAME", mono: true, draft: true, off, do: [action("env.name"), { row: r.key }] },
                    { k: "field", id: `${r.key}v`, label: "Value", value: r.value, placeholder: valueHint(r), mono: true, secret: r.secret, draft: true, off, do: [action("env.value"), { row: r.key }] },
                    { k: "toggle", id: `${r.key}s`, label: "Keep secret", on: r.secret, off, do: [action("env.secret"), { row: r.key }] },
                    { k: "button", id: `${r.key}x`, label: "Remove", tone: "danger", off, do: [action("env.remove"), { row: r.key }] },
                ] as PageRow[],
            })),
            { rows: [{ k: "row", id: "add", icon: "plus", label: "Add variable", off, do: [action("env.add")] }] as PageRow[] },
        ];
    };
    return { action, save, busy, error, vars };
}

page<{ key: string; provider: string }>("cli-env", ({ key, provider }) => {
    const env = createEnvEditor();
    const { action, save, busy, error, vars } = variableForm(key, env);
    const list = asked(async () => {
        const all: ProviderInfo[] = await call(key, "providers.list", {});
        const p = all.find((p) => p.id === provider);
        if (!p?.agentCli) throw new Error("Provider unavailable");
        env.reset(p.agentCli.env);
        return p;
    });
    const blocked = () => busy() || !list.get() || env.blocked();
    act({
        [action("env.save")]: () => !list.get() ? undefined : save(async () => {
            await call(key, "providers.setEnv", { provider, vars: env.vars() });
            toast("Saved. Applies from the next message.", "success");
        }),
    });
    return () => ({
        title: "Environment", sub: list.get()?.name, loading: !list.get() && !list.error(), error: list.error(),
        sections: [...(list.get() ? vars() : []), error() && { rows: [{ k: "note", id: "error", label: error(), tone: "danger" }] }],
        buttons: [{ k: "button", id: "save", label: "Save", busy: busy(), off: blocked(), do: [action("env.save")] }],
    });
});

/** A named setup of a CLI: its name, program, arguments, variables and models. */
page<{ key: string; provider: string; instance?: AgentInstanceInfo }>("instance", ({ key, provider, instance: i }) => {
    const [f, setF] = createSignal({ name: i?.name ?? "", path: i?.path ?? "", args: (i?.args ?? []).join("\n"), models: (i?.models ?? []).join("\n") });
    const env = createEnvEditor(i?.env);
    const { action, save, busy, error, vars } = variableForm(key, env);
    const blocked = () => busy() || !f().name.trim() || env.blocked();
    act({
        [action("instance.set")]: (p) => { if (!busy()) setF((v) => ({ ...v, [p.name]: p.text })); },
        [action("instance.save")]: () => !f().name.trim() ? undefined : save(async () => {
            const fields = instanceFields(f(), env);
            const r = i ? await call(key, "providers.updateInstance", { id: i.id, ...fields }) : (await call(key, "providers.addInstance", { base: provider, ...fields }), undefined);
            toast(i ? "Saved. Applies from the next message." : `Added ${shortName(fields.name)}`, "success");
            if (r) resetToast(r.reset);
        }),
    });
    return () => ({
        title: i ? i.name : "Another setup",
        sections: [
            { rows: [{ k: "field", id: "name", label: "Name", value: f().name, placeholder: "OpenRouter", draft: true, off: busy() || undefined, do: [action("instance.set"), { name: "name" }] }] },
            ...vars(),
            { title: "Models", rows: [{ k: "field", id: "models", value: f().models, placeholder: "More models, one per line", lines: 3, mono: true, draft: true, off: busy() || undefined, do: [action("instance.set"), { name: "models" }] }] },
            { title: "Program", rows: [{ k: "field", id: "path", label: "Path", value: f().path, placeholder: "From PATH", mono: true, draft: true, off: busy() || undefined, do: [action("instance.set"), { name: "path" }] }, { k: "field", id: "args", value: f().args, placeholder: "Arguments, one per line", lines: 2, mono: true, draft: true, off: busy() || undefined, do: [action("instance.set"), { name: "args" }] }] },
            error() && { rows: [{ k: "note", id: "error", label: error(), tone: "danger" }] },
        ],
        buttons: [{ k: "button", id: "save", label: i ? "Save" : "Add", busy: busy(), off: blocked(), do: [action("instance.save")] }],
    });
});
