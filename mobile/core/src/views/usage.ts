// Usage across the machines, and where each plan stands (gui/src/components/UsageView.tsx).

import { createEffect, createMemo, createSignal, on, untrack } from "solid-js";
import { planLimitKey, type PlanLimits, type UsageDays, type UsageSummary } from "@shared/protocol";
import { creditLabel } from "../../../../src/backends/plan-credits";
import { amount, byProvider, costFigure, figure, SHORT } from "../../../../gui/src/components/UsageView";
import { now } from "../../../../gui/src/lib/clock";
import { plural, tokens } from "@words/format";
import { meterOf, planTitle, resetsBrief, windowTone } from "@words/limits";
import { scopedSummary, windowRow } from "../../../../gui/src/lib/rail-plans";
import { axisTicks, byAccount, pct, periodName, processed, share, SOURCES, sourceOf } from "../../../../gui/src/lib/usage";
import { emptyText, liftsAt, rangeLabel, usd } from "../../../../gui/src/lib/usage-limits";
import { linkFor } from "../../../../gui/src/state/machines";
import { rpc } from "../../../../gui/src/state/app";
import type { ProviderInfo } from "@shared/protocol";
import { act } from "../act";
import { forgets, machineList } from "../hub";
import { view } from "../view";
import { early, reachable } from "./sessions";

/** What was shown last, for the next time the app is opened. */
function stored<T>(key: string): T | undefined {
    try {
        return JSON.parse(localStorage.getItem(key) ?? "null") ?? undefined;
    } catch {
        return undefined;
    }
}
const KEPT = "cavvy.usage";
const kept = new Map<UsageDays, UsageSummary>(stored<[UsageDays, UsageSummary][]>(KEPT) ?? []);
/** Counts every machine's, one that's removed too: counted again. */
const [removed, setRemoved] = createSignal(0);
forgets.add((key) => {
    kept.clear();
    // Once it's off the list.
    queueMicrotask(() => setRemoved((n) => n + 1));
    localStorage.removeItem(KEPT);
    setSaid(({ [key]: _, ...v }) => v);
    localStorage.setItem(SAID, JSON.stringify(said()));
});
view("usage", () => {
    const [days, setDays] = createSignal<UsageDays>(7);
    const [metric, setMetric] = createSignal<"cost" | "tokens">("cost");
    const [data, setData] = createSignal(kept.get(7));
    const [error, setError] = createSignal<string>();
    const [busy, setBusy] = createSignal(false);
    let n = 0;
    /** The machines there to ask, and whether more are still being reached. */
    const there = createMemo(() => machineList().filter((m) => !m.removed && reachable(m.key)).map((m) => m.key).join("\n"));
    /** Those there couldn't say: the ones still being reached may. */
    let hoping = false;
    const load = async () => {
        const mine = ++n;
        const d = days();
        if (kept.has(d)) setData(kept.get(d));
        setBusy(true);
        setError(undefined);
        hoping = false;
        // Asked as the first one is reached.
        if (!untrack(there) && untrack(early)) return;
        try {
            const r = await rpc.call("usage.summary", { days: d, brief: true });
            if (mine !== n) return;
            kept.set(d, r);
            localStorage.setItem(KEPT, JSON.stringify([...kept]));
            setData(r);
        } catch (e) {
            if (mine === n && !(hoping = untrack(early))) setError((e as Error).message);
        } finally {
            if (mine === n && !hoping) setBusy(false);
        }
    };
    createEffect(on(removed, () => (setData(undefined), void load()), { defer: true }));
    createEffect(on([days, there, early], ([d, up, soon], was) => {
        // One that's gone takes nothing away; one that's come has its share to add.
        if (!was || d !== was[0] || up.split("\n").some((k) => k && !was[1].split("\n").includes(k)) || ((!up || hoping) && was[2] && !soon)) void load();
    }));
    act({ "usage.days": (p) => void setDays(p.days), "usage.metric": (p) => void setMetric(p.metric), "usage.refresh": load });
    return () => {
        const d = data();
        const m = metric();
        const base = { days: days(), metric: m, busy: busy() || (!d && early()) || undefined, error: early() ? undefined : error(), stale: (d && d.days !== days()) || undefined };
        if (!d) return base;
        if (!d.rows.length) return { ...base, empty: emptyText(d) };
        const total = amount(d.totals, m);
        const unpriced = [...new Set(d.rows.filter((r) => r.unknown && !r.unlisted).map((r) => r.model))];
        if (m === "cost" && d.totals.cost === 0 && d.totals.unknown) return { ...base, empty: "No cost to show" };
        const hourly = d.interval === "hour";
        const f = (v: number) => (m === "tokens" ? tokens(v) : usd(v));
        const types: [string, number][] = m === "tokens"
            ? [["Cache reads", d.totals.cacheReadTokens], ["Cache writes", d.totals.cacheWriteTokens], ["Input", d.totals.inputTokens], ["Output", d.totals.outputTokens]]
            : [["Cache reads", d.totals.costByType.cacheRead], ["Cache writes", d.totals.costByType.cacheWrite], ["Input", d.totals.costByType.input], ["Output", d.totals.costByType.output]];
        return {
            ...base,
            total: m === "tokens" ? `${tokens(processed(d.totals), 3)} tokens` : costFigure(d.totals),
            line: `${m === "tokens" ? "" : "At API prices. "}In the last ${rangeLabel(d.days)}, across ${plural(d.sessions, "session")}.${m === "cost" && unpriced.length ? ` No price is known for ${unpriced.join(", ")}.` : ""}`,
            sources: d.sources.filter((s) => processed(s) > 0 || s.cost > 0).map((s) => ({ id: s.source, name: SHORT[s.source], value: figure(s, m), pct: pct(amount(s, m), total), share: share(amount(s, m), total) })),
            bars: d.series.map((b) => ({ at: periodName(b.at, hourly), total: amount(b, m) ? f(amount(b, m)) : undefined, parts: SOURCES.filter((s) => b.sources[s] && amount(b.sources[s], m) > 0).map((s) => ({ id: s, v: amount(b.sources[s], m) })), v: amount(b, m) })),
            ticks: axisTicks(d.series, hourly),
            types: types.map(([name, v]) => ({ name, value: f(v), pct: pct(v, total), share: share(v, Math.max(...types.map((t) => t[1]))) })),
            saved: costFigure({ cost: d.totals.cacheSavings, unknown: d.totals.unknown }),
            models: d.rows.slice().sort((a, b) => amount(b, m) - amount(a, m)).map((r) => ({ name: r.model, source: sourceOf(r.provider, r.plan), value: figure(r, m), pct: pct(amount(r, m), total), sessions: r.sessions })),
            accounts: byAccount(d.accounts).filter((a) => !byProvider(a.source)).map((a) => ({ name: d.names?.[`${a.source}:${a.accountId}`] ?? (a.accountId === "default" ? "Default" : a.accountId), source: a.source, by: SHORT[a.source], value: figure(a, m), pct: pct(amount(a, m), total), share: share(amount(a, m), total) })),
            notes: [d.truncated && `Only part of this range is counted: ${d.truncated}`, d.uncounted?.length && `Not counted: ${d.uncounted.join(", ")}.`, d.totals.estimated && "~ marks an estimated price."].filter(Boolean),
        };
    };
});

/** What each machine last said of its plans: shown at once the next time, and while it's asked again. */
interface Said { limits: PlanLimits[]; providers: ProviderInfo[] }
const SAID = "cavvy.limits";
const [said, setSaid] = createSignal<Record<string, Said>>(stored(SAID) ?? {});

/** Each plan on each machine: how much of each window is used, and when it resets. One a machine shares with another is said once. */
view("limits", () => {
    const [busy, setBusy] = createSignal(0);
    /** Those that have answered, or can't. Each on its own: one that's slow or away holds up none of the rest. */
    const [heard, setHeard] = createSignal<Record<string, true>>({});
    /** Its figures as it has them, then again once its CLIs were asked: that starts each, and takes seconds. */
    const read = async (key: string, force = false) => {
        setBusy((n) => n + 1);
        try {
            const link = await linkFor(key);
            const get = async () => {
                const [limits, providers] = await Promise.all([link.call("limits.get", {}), link.call("providers.list", {})]);
                setSaid((v) => ({ ...v, [key]: { limits, providers } }));
                localStorage.setItem(SAID, JSON.stringify(said()));
            };
            await get();
            setHeard((v) => ({ ...v, [key]: true }));
            await link.call("limits.refresh", force ? { force } : {}).catch(() => undefined);
            await get();
        } catch {
            // Away: what it said last stays.
        } finally {
            setHeard((v) => ({ ...v, [key]: true }));
            setBusy((n) => n - 1);
        }
    };
    const all = (force?: boolean) => Promise.all(machineList().filter((m) => !m.removed).map((m) => read(m.key, force)));
    // Each as it's there: a server one brings is known only once that one has answered.
    const asked = new Set<string>();
    createEffect(() => {
        early();
        for (const k of asked) if (!machineList().some((m) => m.key === k && !m.removed)) asked.delete(k);
        for (const m of machineList()) if (!m.removed && !asked.has(m.key)) asked.add(m.key), void read(m.key);
    });
    act({ "limits.refresh": () => all(true) });
    const who = (l: PlanLimits, ps: ProviderInfo[]) => ps.find((p) => p.id === l.provider)?.agentCli?.accounts?.find((a) => a.id === l.accountId)?.email;
    return () => {
        const seen = new Map<string, { on: string[]; at: number; row: object }>();
        const has = machineList().filter((m) => !m.removed);
        for (const { l, providers, on } of has.flatMap((m) => (said()[m.key]?.limits ?? []).map((l) => ({ l, providers: said()[m.key]!.providers, on: m.name })))) {
            const m = meterOf(l, now());
            if (!m) continue;
            const key = who(l, providers) ? `${l.provider}:${who(l, providers)}` : `${on}:${planLimitKey(l.provider, l.accountId)}`;
            // The latest word on it, whoever has it: one that's away knows only what it was.
            const had = seen.get(key);
            if (had && had.at >= l.at) {
                had.on.push(on);
                continue;
            }
            let group: string | undefined;
            seen.set(key, {
                on: [...(had?.on ?? []), on], at: l.at,
                row: {
                    provider: l.provider, title: planTitle(providers.find((p) => p.id === l.provider), l.accountId, l.provider).title, who: who(l, providers), reached: m.reached ? `Limit reached${liftsAt(m) ? ` · resets ${liftsAt(m)}` : ""}` : undefined, credits: m.usingCredits || undefined, partly: m.partly.length ? scopedSummary(m.partly, () => undefined) : undefined, asOf: m.asOf, balance: creditLabel(l),
                    windows: m.windows.map((w) => {
                        const r = windowRow(w);
                        const head = r.group && r.group !== group ? r.group : undefined;
                        group = r.group;
                        return { group: head, label: r.label, share: w.reset ? 0 : w.reached ? 100 : Math.max(0, Math.min(100, w.pct ?? 0)), pct: w.reset ? "" : w.pct !== undefined ? `${w.pct}%` : w.reached ? "Full" : "—", tone: windowTone(w), resets: w.reset ? `Reset ${w.reset}` : w.resets ? `Resets ${resetsBrief(w.resets)}` : "" };
                    }),
                },
            });
        }
        return { busy: busy() > 0 || undefined, loaded: seen.size > 0 || has.every((m) => heard()[m.key]), plans: [...seen].map(([id, p]) => ({ id, on: machineList().length > 1 ? p.on.join(", ") : undefined, ...p.row })) };
    };
});
