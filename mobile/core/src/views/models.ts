// The models a session (or the next one) can use, whose account runs them and how near its limit it is: the window's
// picker's lists and rules (gui/src/components/ModelPicker.tsx), as groups.

import { planLimitKey, type AccountInfo } from "@shared/protocol";
import { createMemo } from "solid-js";
import { defaultRef, modelName, pickerGroups } from "../../../../gui/src/lib/model-catalog";
import { offeredAccounts, sendsAccountPick } from "../../../../gui/src/lib/account-pick";
import { now } from "../../../../gui/src/lib/clock";
import { limitBadge, limitFor, limitName, meterOf, nearLimit, resolvedOn } from "../../../../gui/src/lib/limits";
import { setAccount } from "../../../../gui/src/state/actions";
import { app, handleFor, homeSettings, limitsFor, modelsFor, providersFor, refreshModelsFor, reportError, servedFor } from "../../../../gui/src/state/app";
import { prefs } from "../../../../gui/src/state/prefs";
import { comparison } from "../../../../gui/src/state/comparison";
import { homeComparison } from "./home";
import { act } from "../act";
import { view } from "../view";
import { modelView } from "./session";

const accountsOf = (session: string | undefined, provider: string) => {
    const cli = providersFor(session).find((p) => p.id === provider)?.agentCli;
    if (!cli) return undefined;
    const selected = session ? (handleFor(session)?.view.state.accounts?.[provider] ?? "default") : (cli.defaultAccount ?? "default");
    const all: (Partial<AccountInfo> & { id: string; name: string })[] = cli.accounts ?? [{ id: "default", name: "Default" }];
    return { selected, all, offered: offeredAccounts(all, selected), missing: !all.some((a) => a.id === selected), several: cli.multiAccount !== false };
};

view<{ id?: string }>("models", (p) => {
    if (!modelsFor(p.id).length) queueMicrotask(() => void refreshModelsFor(p.id).catch(reportError));
    // Toggling one pick only changes the selection. Keep the catalogue and account meters.
    const catalog = createMemo(() => {
        const state = handleFor(p.id)?.view.state;
        const listed = modelsFor(p.id);
        const saved = p.id ? undefined : defaultRef(homeSettings(), listed);
        const current = state?.model?.ref ?? saved;
        const limits = limitsFor(p.id);
        const favorites = prefs.favoriteModels;
        const groups = pickerGroups(listed, current).map((g) => {
            const acc = accountsOf(p.id, g.provider);
            const meter = acc && meterOf(limits[planLimitKey(g.provider, acc.selected)], now());
            return {
                provider: g.provider, name: g.providerName, error: g.status === "error" ? (g.error ?? "Its models couldn't be listed.") : undefined,
                accounts: acc && acc.several && (acc.offered.length > 1 || acc.missing) ? acc.offered.map((a) => {
                    const near = nearLimit(meterOf(limits[planLimitKey(g.provider, a.id)], now()));
                    return { id: a.id, name: a.name, email: a.email, on: a.id === acc.selected || undefined, limit: near && { text: limitBadge(near, true), reached: near.reached || undefined, resets: near.resets } };
                }) : undefined,
                missing: acc?.missing || undefined,
                models: g.models.map((m) => {
                    const stop = acc && limitFor(meter, { id: m.id, resolved: resolvedOn(m, acc.selected, servedFor(p.id)) });
                    return { ref: m.ref, name: modelName(m), fav: favorites.includes(m.ref) || undefined, on: m.ref === current || undefined, limit: stop?.window?.scope && !stop.credits ? `${limitName(stop.window)} limit reached` : undefined };
                }),
            };
        });
        const used = modelView(p.id, state, saved, p.id ? app.settings.effort : homeSettings().effort);
        return {
            now: used, effort: used.effort, fast: (p.id ? state?.fastMode : homeSettings().fastMode) || undefined,
            busy: (state?.busy && !state.activity?.idle) || undefined, loading: !listed.length || undefined, groups, favorites,
        };
    });
    return () => {
        const picks = p.id ? undefined : comparison.picks();
        return { ...catalog(), canCompare: (!p.id && homeComparison().available) || undefined, picks, missing: picks && comparison.missing() };
    };
});

act({
    "models.account"(p) {
        const acc = accountsOf(p.id, p.provider);
        const needed = Boolean(p.id && handleFor(p.id)?.view.state.accountNeeded === p.provider);
        if (acc && sendsAccountPick(p.account, acc.selected, { missing: acc.missing, needed })) return setAccount(p.provider, p.account, p.id);
    },
    "models.several"(p) {
        if (!p.on || homeComparison().available) comparison.enable(p.on, defaultRef(homeSettings(), modelsFor(undefined)));
    },
    "models.pick": (p) => comparison.toggle(p.ref),
    "models.refresh": (p) => refreshModelsFor(p.id, true),
});
