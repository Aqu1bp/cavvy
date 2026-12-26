// Usage across the machines, and where each plan stands (gui/src/components/UsageView.tsx).

import { batch, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { planLimitKey, type PlanLimits, type UsageDays, type UsageSummary, type UsageTotals } from "@shared/protocol";
import { fromWireLimits } from "@shared/timeline";
import { creditLabel } from "@shared/plan-credits";
import { machineSummary, withMachines } from "@shared/usage-machines";
import { amount, byProvider, costFigure, figure, SHORT } from "../../../../gui/src/components/UsageView";
import { now } from "../../../../gui/src/lib/clock";
import { plural, promptTime, tokens } from "../../../../gui/src/lib/format";
import { meterOf, planTitle, resetsBrief, windowTone } from "../../../../gui/src/lib/limits";
import { scopedSummary, windowRow } from "../../../../gui/src/lib/rail-plans";
import { axisTicks, byAccount, pct, periodName, processed, SOURCES } from "../../../../gui/src/lib/usage";
import { emptyText, liftsAt, usd } from "../../../../gui/src/lib/usage-limits";
import { app, rpc } from "../../../../gui/src/state/app";
import { act } from "../act";
import { askUsage, forgets, planChanges, type PlanChange } from "../hub";
import { readMachines } from "../usage";
import { view } from "../view";

function stored<T>(key: string, revive?: (k: string, v: unknown) => unknown): T | undefined {
    try {
        return JSON.parse(localStorage.getItem(key) ?? "null", revive) ?? undefined;
    } catch {
        return undefined;
    }
}

type Summary = UsageSummary & { machines?: { key: string; name: string; totals: UsageTotals }[] };
const KEPT = "cavvy.usage";
const kept = new Map<UsageDays, Summary>(stored<[UsageDays, Summary][]>(KEPT) ?? []);
// Like the desktop, keep the selected range when leaving Usage and coming back.
let lastRange: UsageDays = 7;
forgets.add((key) => {
    kept.clear();
    localStorage.removeItem(KEPT);
    setSaid(({ [key]: _, ...v }) => v);
    savePlans();
});

const complete = (d: Summary) => !d.truncated && !d.uncounted?.length && !d.waiting?.length;
const asOf = (d: Summary) => promptTime(d.since + d.days * 86_400_000);
const totalText = (v: UsageTotals, m: "cost" | "tokens") => m === "tokens" ? `${tokens(processed(v), 3)} tokens` : costFigure(v);

view("usage", () => {
    const [days, setDays] = createSignal<UsageDays>(lastRange);
    const [metric, setMetric] = createSignal<"cost" | "tokens">("cost");
    const { rows, refresh, again, reset } = readMachines((key) => askUsage(key, "usage.summary", { days: days(), brief: true, alone: true }));

    // The machine's turn ended, including short turns that send no notification. Group a burst of finishes.
    const running = new Set<string>();
    const due = new Map<string, ReturnType<typeof setTimeout>>();
    const track = (key: string, s: { id: string; status: string }) => {
        const id = key + "\0" + s.id;
        if (s.status === "running" || s.status === "waiting") running.add(id);
        else if (running.delete(id) && !due.has(key)) {
            due.set(key, setTimeout(() => { due.delete(key); again(key); }, 500));
        }
    };
    for (const s of app.sessions) if (s.machine) track(s.machine, s);
    onCleanup(rpc.onEvent((e) => {
        if (e.type === "servers.overview") for (const s of e.machine.sessions) track(e.machine.name, s);
        if (e.type === "servers.session" && e.session) track(e.name, e.session);
    }));
    onCleanup(() => { for (const t of due.values()) clearTimeout(t); });

    const summary = createMemo(() => {
        const range = days();
        const all = rows();
        // withMachines adds in place. Take fresh, checked copies at every addition and keep the originals separate.
        const parts = all.flatMap(({ key, name, value }) => {
            const summary = machineSummary(value, range);
            return summary ? [{ key, name, summary }] : [];
        });
        const waiting = all.filter((m) => m.pending).map((m) => m.name);
        const missing = [...new Set(all.flatMap((m) => !m.pending && !parts.some((p) => p.key === m.key) ? [m.name, ...m.unavailable] : m.unavailable))];
        const previous = kept.get(range);
        const last = !all.length || previous?.machines?.some((m) => !all.some((a) => a.key === m.key)) ? undefined : previous;
        const first = parts[0];
        // A refresh of the same set shouldn't briefly drop every machine but the first to answer.
        if (!first || (waiting.length && !missing.length && last?.machines?.length === all.length && complete(last))) {
            return { data: last, waiting, missing, cached: true } as const;
        }
        const machines = parts.map(({ key, name, summary: { totals } }) => ({ key, name, totals: { ...totals, costByType: { ...totals.costByType } } }));
        const data: Summary = { ...withMachines(first.summary, parts.slice(1)), machines, uncounted: missing, waiting };
        delete data.who;
        // Keep a complete reading through an outage. Old rolling windows are for comparison only, never added to a new one.
        const prior = last && complete(last) && !complete(data) ? last : undefined;
        if (!prior && !waiting.length) {
            kept.set(range, data);
            localStorage.setItem(KEPT, JSON.stringify([...kept]));
        }
        return { data, waiting, missing, prior, cached: false } as const;
    });
    act({
        "usage.days": (p) => {
            if (days() === p.days) return;
            lastRange = p.days;
            batch(() => { setDays(lastRange); reset(); });
        },
        "usage.metric": (p) => void setMetric(p.metric),
        "usage.refresh": refresh,
    });
    return () => {
        const { data: d, waiting, missing, prior, cached } = summary();
        const m = metric();
        const base = {
            days: days(), metric: m, busy: waiting.length > 0 || undefined,
            updating: waiting.length ? `${cached ? "Updating" : "Waiting for"} ${waiting.join(", ")}…` : undefined,
            error: !rows().length ? "Connect a machine first." : missing.length ? `${cached ? "Couldn’t update" : "Missing usage from"} ${missing.join(", ")}.` : undefined,
            retry: missing.length > 0 || undefined,
            previous: prior && `Last complete total · ${totalText(prior.totals, m)} · ${asOf(prior)}`,
            asOf: cached && d ? `As of ${asOf(d)}` : undefined,
            partial: d?.truncated || (cached && d?.uncounted?.length ? `Excludes ${d.uncounted.join(", ")}.` : undefined),
        };
        if (!d) return base;
        if (!d.rows.length) return { ...base, empty: complete(d) ? emptyText(d) : "No usage reported yet" };
        const total = amount(d.totals, m);
        const unpriced = [...new Set(d.rows.filter((r) => r.unknown && !r.unlisted).map((r) => r.model))];
        const noPrice = m === "cost" && unpriced.length ? ` No price is known for ${unpriced.join(", ")}.` : "";
        if (m === "cost" && d.totals.cost === 0 && d.totals.unknown) return { ...base, empty: `No cost to show.${noPrice}` };
        const hourly = d.interval === "hour";
        const f = (v: number) => (m === "tokens" ? tokens(v) : usd(v));
        const types: [string, number][] = m === "tokens"
            ? [["Cache reads", d.totals.cacheReadTokens], ["Cache writes", d.totals.cacheWriteTokens], ["Uncached input", d.totals.inputTokens], ["Output", d.totals.outputTokens]]
            : [["Cache reads", d.totals.costByType.cacheRead], ["Cache writes", d.totals.costByType.cacheWrite], ["Uncached input", d.totals.costByType.input], ["Output", d.totals.costByType.output]];
        if (m === "cost" && d.totals.costByType.unallocated) types.push(["Unallocated", d.totals.costByType.unallocated]);
        const split = (v: Parameters<typeof figure>[0]) => ({ value: figure(v, m), pct: pct(amount(v, m), total) });
        const detail = (v: Parameters<typeof figure>[0] & { sessions: number }) =>
            `${plural(v.sessions, "session")} · ${m === "cost" ? `${tokens(processed(v))} tokens` : costFigure(v)}`;
        const bars = d.series.map((b) => ({
            at: periodName(b.at, hourly), v: amount(b, m),
            total: amount(b, m) ? f(amount(b, m)) : processed(b) ? b.unknown ? "No known cost" : f(0) : "No usage",
            parts: SOURCES.filter((s) => b.sources[s] && amount(b.sources[s], m) > 0).map((s) => ({ id: s, v: amount(b.sources[s], m) })),
        }));
        return {
            ...base,
            total: totalText(d.totals, m),
            subtotal: !complete(d) || undefined,
            line: [d.machines?.length === 1 && d.machines[0]!.name, plural(d.sessions, "session"), m === "cost" && "At API prices"].filter(Boolean).join(" · ") + (noPrice && "." + noPrice),
            machines: d.machines?.map((s) => ({ id: s.key, name: s.name, ...split(s.totals) })),
            sources: d.sources.filter((s) => processed(s) > 0 || s.cost > 0).map((s) => ({ id: s.source, name: SHORT[s.source], ...split(s), detail: detail(s) })),
            bars, period: hourly ? "Hour" : "Day",
            busiest: bars.reduce((best, b, i) => b.v > bars[best]!.v ? i : best, 0),
            periods: d.series.flatMap((b, i) => b.sessions || processed(b) ? [{ name: bars[i]!.at, ...split(b), detail: detail(b) }] : []).reverse(),
            ticks: axisTicks(d.series, hourly),
            types: types.map(([name, v]) => ({ name, value: f(v), pct: pct(v, total) })),
            saved: costFigure({ cost: d.totals.cacheSavings, unknown: d.totals.unknown }),
            models: d.rows.slice().sort((a, b) => amount(b, m) - amount(a, m)).map((r) => ({ name: r.model, provider: r.provider, detail: `${r.providerName}${r.plan ? "" : " API"} · ${detail(r)}`, ...split(r) })),
            accounts: byAccount(d.accounts).sort((a, b) => amount(b, m) - amount(a, m)).map((a) => ({
                name: byProvider(a.source) ? a.providerName : d.names?.[`${a.source}:${a.accountId}`] ?? (a.accountId === "default" ? "Default" : a.accountId),
                provider: a.provider, detail: SHORT[a.source], ...split(a),
            })),
            notes: [m === "cost" && d.totals.estimated && "~ marks an estimated price.", d.approxDated && `Times are approximate for ${plural(d.approxDated, "older record")}.`, d.approxPriced && `${plural(d.approxPriced, "record")} may be unpriced.`].filter(Boolean),
        };
    };
});

/** Only the plan's title and identity are needed from the provider list. */
interface PlanProvider {
    id: string;
    name: string;
    agentCli?: { accounts?: { id: string; name: string; email?: string; plan?: string }[] };
}
interface Said { limits: PlanLimits[]; providers: PlanProvider[] }
const SAID = "cavvy.limits";
// Keep balances in memory only. Ignore any a previous version saved.
const noBalance = (key: string, value: unknown) => key === "creditBalance" ? undefined : value;
const [said, setSaid] = createSignal<Record<string, Said>>(stored(SAID, noBalance) ?? {});
function savePlans() {
    localStorage.setItem(SAID, JSON.stringify(said(), noBalance));
}
function remember(key: string, patch: Partial<Said>) {
    setSaid((s) => ({ ...s, [key]: { limits: [], providers: [], ...s[key], ...patch } }));
    savePlans();
}
const idOf = (l: PlanLimits) => planLimitKey(l.provider, l.accountId);
function newer(list: PlanLimits[], report: PlanLimits) {
    const index = list.findIndex((l) => idOf(l) === idOf(report));
    if (index === -1) return [...list, report];
    if (list[index]!.at > report.at) return list;
    return list.map((l, i) => i === index ? report : l);
}

view("limits", () => {
    const listening = new Map<string, (e: PlanChange) => void>();
    const changed = (key: string, e: PlanChange) => listening.get(key)?.(e);
    planChanges.add(changed);
    onCleanup(() => { planChanges.delete(changed); listening.clear(); });

    const { rows, refresh, again } = readMachines(async (key, force, current) => {
        // Several accounts can change names while their checks run. One more list covers all of them.
        let listing = false, requested = false;
        const names = async () => {
            if (listing) { requested = true; return; }
            listing = true;
            try {
                do {
                    requested = false;
                    const list = await askUsage(key, "providers.list", {});
                    if (!current()) return;
                    const providers = list.filter((p) => p.agentCli).map(({ id, name, agentCli }) => ({
                        id, name, agentCli: { accounts: agentCli?.accounts?.map(({ id, name, email, plan }) => ({ id, name, email, plan })) },
                    }));
                    remember(key, { providers });
                } while (requested);
            } finally { listing = false; }
        };

        // Each report is broadcast as it comes in. Even a deletion can arrive before the initial list.
        let early: PlanLimits[] | undefined = [];
        listening.set(key, (e) => {
            if (!current()) return;
            if (e.type === "models.changed") return void names().catch(() => undefined);
            const l = fromWireLimits(e.limits);
            if (early) early = newer(early, l);
            remember(key, { limits: newer(said()[key]?.limits ?? [], l) });
        });
        const initial = askUsage(key, "limits.get", {}).then((list) => {
            if (!current()) return;
            // The list is authoritative about which accounts still exist. An older report for one isn't.
            const existing = said()[key]?.limits ?? [];
            const limits = list.map(fromWireLimits).map((l) => existing.find((v) => idOf(v) === idOf(l) && v.at > l.at) ?? l);
            remember(key, { limits: early!.reduce(newer, limits) });
        }).finally(() => { early = undefined; });
        const results = await Promise.allSettled([initial, names(), askUsage(key, "limits.refresh", force ? { force } : {})]);
        return results.every((r) => r.status === "fulfilled");
    });
    act({ "limits.refresh": refresh });

    // Use the existing clock while open. Check once as a window rolls over, even if the plan was just read.
    const reports = createMemo(() => rows().map((source) => {
        const saved = said()[source.key];
        // Earlier builds kept the wire representation, including nulls.
        return { source, limits: saved?.limits.map(fromWireLimits) ?? [], providers: saved?.providers ?? [] };
    }));
    let through = Date.now();
    const [clock, tick] = createSignal(through);
    createEffect(() => {
        const at = now();
        if (at <= through) return;
        const before = through;
        through = at;
        const passed = (t?: number) => t !== undefined && t > before && t <= at;
        const due = reports().filter(({ limits }) => limits.some((l) => passed(l.resetsAt) || l.windows.some((w) => passed(w.resetsAt))));
        if (due.length || Math.floor(at / 60_000) !== Math.floor(before / 60_000)) tick(at);
        for (const { source } of due) again(source.key);
    });
    return () => {
        clock();
        const at = Date.now();
        const seen = new Map<string, { on: string[]; at: number; row: object }>();
        const has = rows();
        for (const { source, limits, providers } of reports()) {
            for (const l of limits) {
                const m = meterOf(l, at);
                if (!m) continue;
                const provider = providers.find((p) => p.id === l.provider);
                const who = provider?.agentCli?.accounts?.find((a) => a.id === (l.accountId ?? "default"))?.email;
                const key = who ? `${l.provider}:${who.toLowerCase()}` : `${source.key}:${idOf(l)}`;
                const had = seen.get(key);
                if (had && had.at >= l.at) {
                    had.on.push(source.name);
                    continue;
                }
                let group: string | undefined;
                const windows = m.windows.filter((w) => !w.reset);
                const expired = m.windows.filter((w) => w.reset).map((w) => w.label);
                const fallback = l.provider === "claude-code" || l.provider === "codex" ? SHORT[l.provider] : l.provider;
                seen.set(key, {
                    on: [...(had?.on ?? []), source.name], at: l.at,
                    row: {
                        provider: l.provider, title: planTitle(provider, l.accountId, fallback).title, who,
                        reached: m.reached ? `Limit reached${liftsAt(m) ? ` · resets ${liftsAt(m)}` : ""}` : undefined,
                        credits: m.usingCredits || undefined, partly: m.partly.length ? scopedSummary(m.partly, () => undefined) : undefined,
                        asOf: m.asOf ?? `as of ${promptTime(m.reportedAt, at)}`, balance: creditLabel(l),
                        expired: expired.length ? `${windows.length ? expired.join(", ") + " · " : ""}No reading since reset` : undefined,
                        windows: windows.map((w) => {
                            const r = windowRow(w);
                            const head = r.group && r.group !== group ? r.group : undefined;
                            group = r.group;
                            return {
                                group: head, label: r.label, share: w.reached ? 100 : w.pct === undefined ? undefined : Math.max(0, Math.min(100, w.pct)),
                                pct: w.pct !== undefined ? `${w.pct}%` : w.reached ? "Full" : "—", tone: windowTone(w),
                                resets: w.resets ? `Resets ${resetsBrief(w.resets)}` : undefined,
                            };
                        }),
                    },
                });
            }
        }
        const updating = has.filter((r) => r.pending).map((r) => r.name);
        const missed = [...new Set(has.flatMap((r) => !r.pending && !r.value ? [r.name, ...r.unavailable] : r.unavailable))];
        return {
            busy: updating.length > 0 || undefined, updating: updating.length ? `Updating ${updating.join(", ")}…` : undefined,
            error: !has.length ? "Connect a machine first." : missed.length ? `Couldn’t update limits on ${missed.join(", ")}.` : undefined,
            retry: missed.length > 0 || undefined,
            loaded: seen.size > 0 || !updating.length,
            plans: [...seen].map(([id, p]) => ({ id, on: has.length > 1 ? p.on.join(", ") : undefined, ...p.row })),
        };
    };
});
