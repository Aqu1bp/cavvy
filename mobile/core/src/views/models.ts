// The models a session (or the next one) can use, whose account runs them and how near its limit it is: the window's
// picker's lists and rules (gui/src/components/ModelPicker.tsx), as groups.

import { planLimitKey, type AccountInfo } from "@shared/protocol";
import { modelName, refLabel } from "../../../../gui/src/components/ModelPicker";
import { cliOf, offeredAccounts, sendsAccountPick, sessionAccount } from "../../../../gui/src/lib/account-pick";
import { now } from "../../../../gui/src/lib/clock";
import { limitBadge, limitFor, limitName, meterOf, nearLimit, resolvedOn } from "@words/limits";
import { setAccount } from "../../../../gui/src/state/actions";
import { app } from "../../../../gui/src/state/app";
import { handleFor } from "../../../../gui/src/state/handles";
import { homeSettings, limitsFor, modelsFor, providersFor, servedFor } from "../../../../gui/src/state/machines";
import { refreshModelsFor } from "../../../../gui/src/state/events";
import { reportError, toast } from "../../../../gui/src/state/toasts";
import { prefs } from "../../../../gui/src/state/prefs";
import { comparePicks, setComparePicks } from "../../../../gui/src/state/ui";
import { act } from "../act";
import { view } from "../view";
import { modelView } from "./session";

const MAX_COMPARE = 4;

const accountsOf = (session: string | undefined, provider: string) => {
    const cli = providersFor(session).find((p) => p.id === cliOf(provider))?.agentCli;
    if (!cli) return undefined;
    const selected = session ? (sessionAccount(handleFor(session)?.view.state.accounts, provider) ?? "default") : (cli.defaultAccount ?? "default");
    const all: (Partial<AccountInfo> & { id: string; name: string })[] = cli.accounts ?? [{ id: "default", name: "Default" }];
    return { selected, all, offered: offeredAccounts(all, selected), missing: !all.some((a) => a.id === selected), several: cli.multiAccount !== false };
};

view<{ id?: string }>("models", (p) => {
    if (!modelsFor(p.id).length) queueMicrotask(() => void refreshModelsFor(p.id).catch(reportError));
    return () => {
        const state = handleFor(p.id)?.view.state;
        const listed = modelsFor(p.id);
        const saved = p.id ? undefined : homeSettings().model;
        const current = state?.model?.ref ?? saved;
        const limits = limitsFor(p.id);
        const favorites = prefs.favoriteModels;
        const groups = listed
            .map((g) => ({ ...g, models: g.models.filter((m) => !m.deprecated || m.ref === current) }))
            .filter((g) => g.models.length || g.status === "error")
            .map((g) => {
                const acc = accountsOf(p.id, g.provider);
                const meter = acc && meterOf(limits[planLimitKey(g.provider, acc.selected)], now());
                return {
                    provider: g.provider, name: g.providerName, error: g.status === "error" ? (g.error ?? "Its models couldn't be listed.") : undefined,
                    accounts: acc && acc.several && (acc.offered.length > 1 || acc.missing) ? acc.offered.map((a) => {
                        const near = nearLimit(meterOf(limits[planLimitKey(cliOf(g.provider), a.id)], now()));
                        return { id: a.id, name: a.name, email: a.email, on: a.id === acc.selected || undefined, limit: near && { text: limitBadge(near, true), reached: near.reached || undefined, resets: near.resets } };
                    }) : undefined,
                    missing: acc?.missing || undefined,
                    models: g.models.map((m) => {
                        const stop = acc && limitFor(meter, { id: m.id, resolved: resolvedOn(m, acc.selected, servedFor(p.id)) });
                        return { ref: m.ref, name: modelName(m), fav: favorites.includes(m.ref) || undefined, on: m.ref === current || undefined, limit: stop?.window?.scope && !stop.credits ? `${limitName(stop.window)} limit reached` : undefined };
                    }),
                };
            });
        const picks = p.id ? undefined : comparePicks();
        const used = modelView(p.id, state, saved, p.id ? app.settings.effort : homeSettings().effort);
        return {
            now: used, effort: used.effort, fast: (p.id ? state?.fastMode : homeSettings().fastMode) || undefined,
            busy: (state?.busy && !state.activity?.idle) || undefined, loading: !listed.length || undefined, groups, favorites,
            // Picking several at once is for a new session.
            picks, picked: picks?.map((r) => refLabel(r, listed).name),
        };
    };
});

act({
    "models.account"(p) {
        const acc = accountsOf(p.id, p.provider);
        const needed = Boolean(p.id && handleFor(p.id)?.view.state.accountNeeded === cliOf(p.provider));
        if (acc && sendsAccountPick(p.account, acc.selected, { missing: acc.missing, needed })) return setAccount(p.provider, p.account, p.id);
    },
    "models.several"(p) {
        const ref = homeSettings().model;
        setComparePicks(p.on ? (ref ? [ref] : []) : undefined);
    },
    "models.pick"(p) {
        const now = comparePicks() ?? [];
        if (now.includes(p.ref)) return void setComparePicks(now.filter((r) => r !== p.ref));
        if (now.length >= MAX_COMPARE) return toast(`Up to ${MAX_COMPARE} models at once`, "warn");
        setComparePicks([...now, p.ref]);
    },
    "models.refresh": (p) => refreshModelsFor(p.id, true),
});
