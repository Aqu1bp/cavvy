// The models a session (or the next one) can use, whose account runs them and how near its limit it is: the window's
// picker's lists and rules (gui/src/components/ModelPicker.tsx), as groups.

import { planLimitKey } from "@shared/protocol";
import { createMemo } from "solid-js";
import { defaultRef, favoriteModels, modelName, modelSearch, pickerGroups } from "../../../../gui/src/lib/model-catalog";
import { pickerAccounts, sendsAccountPick } from "../../../../gui/src/lib/account-pick";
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

const accountsOf = (id?: string) => pickerAccounts(providersFor(id), id ? handleFor(id)?.view.state ?? {} : undefined);

function picker(id?: string) {
    const state = handleFor(id)?.view.state;
    const listed = modelsFor(id);
    const saved = id ? undefined : defaultRef(homeSettings(), listed);
    const current = state?.model?.ref ?? saved;
    return { state, saved, current, loading: !listed.length, groups: pickerGroups(listed, current) };
}

view<{ id?: string }>("models", (p, id) => {
    // Positions belong to one list in one open picker. A whole group (for
    // example when the provider matches) crosses the bridge as a single flag.
    const ask = `models.find:${id}`;
    let revision = 0;
    const book = createMemo(() => {
        const available = picker(p.id);
        return { ...available, version: `${id}:${++revision}`, search: modelSearch(available.groups) };
    });
    act({ [ask]: ({ text, version }) => {
        const current = book();
        if (!text || version !== current.version) return;
        const groups = current.search(text).map(({ g, rows }) => rows.length === g.models.length || rows);
        return { text, version, groups };
    } });
    if (!modelsFor(p.id).length) queueMicrotask(() => void refreshModelsFor(p.id).catch(reportError));
    // Toggling one pick only changes the selection. Keep the catalogue and account meters.
    const catalog = createMemo(() => {
        const { state, saved, current, loading, groups: available, version } = book();
        const limits = limitsFor(p.id);
        const favorites = favoriteModels(available, prefs.favoriteModels).map((m) => m.ref);
        const accounts = accountsOf(p.id);
        const groups = available.map((g) => {
            const acc = accounts(g.provider);
            const meter = acc && meterOf(limits[planLimitKey(g.provider, acc.selected)], now());
            return {
                provider: g.provider, name: g.providerName, error: g.status === "error" ? (g.error ?? "Its models couldn't be listed.") : undefined,
                accounts: acc?.several && acc.show ? acc.offered.map((a) => {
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
            ask, version, now: used, effort: used.effort, fast: (p.id ? state?.fastMode : homeSettings().fastMode) || undefined,
            busy: (state?.busy && !state.activity?.idle) || undefined, loading: loading || undefined, groups, favorites,
        };
    });
    return () => {
        const picks = p.id ? undefined : comparison.picks();
        return { ...catalog(), canCompare: (!p.id && homeComparison().available) || undefined, picks, missing: picks && comparison.missing() };
    };
});

act({
    "models.account"(p) {
        const acc = accountsOf(p.id)(p.provider);
        if (acc && sendsAccountPick(p.account, acc.selected, acc)) return setAccount(p.id ? p.provider : acc.info.id, p.account, p.id);
    },
    "models.several"(p) {
        if (!p.on || homeComparison().available) comparison.enable(p.on, defaultRef(homeSettings(), modelsFor(undefined)));
    },
    "models.pick": (p) => comparison.toggle(p.ref),
    "models.refresh": (p) => refreshModelsFor(p.id, true),
});
