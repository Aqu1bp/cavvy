// A machine's usage, as the desktop's Usage: Cost and Tokens over a range (the
// total and how it splits by source, a bar per day or hour, by account, by
// token type, by model), and Limits: each plan's windows, how full, and when
// they reset. A Mac's figures include its servers', as on the desktop.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { planLimitKey, type PlanLimits, type ProviderInfo, type UsageDays, type UsageSource, type UsageSummary, type UsageTotals } from "@shared/protocol";
import { plural, tokens } from "../../../../gui/src/lib/format";
import { meterOf, planTitle, windowTone } from "../../../../gui/src/lib/limits";
import { scopedSummary } from "../../../../gui/src/lib/rail-plans";
import { byAccount, niceTop, pct, periodName, processed, share, sourceOf, SOURCES } from "../../../../gui/src/lib/usage";
import { emptyText, liftsAt, rangeLabel, usd, windowCaption } from "../../../../gui/src/lib/usage-limits";
import type { Machine } from "../../state/machine";
import { wireLimits, withLimit } from "../../settings/plan-limits";
import { errorText, keep, keptValue, useAway, useMachine, useOpen, useProviders } from "../../settings/data";
import { Bar, Group, Heading, Note, Page, Quiet, Row, Tabs } from "../../settings/kit";
import { markShown } from "../../ui/perf";
import { ProviderIcon } from "../../ui/ProviderIcon";
import { Round } from "../../ui/Round";
import { T } from "../../ui/Text";
import { Tap } from "../../ui/Tap";
import { useNow } from "../../ui/useNow";
import { usePalette, type Palette } from "../../ui/theme";
import { Hourglass, RotateCcw } from "../../ui/icons";

type Shown = "cost" | "tokens" | "limits";
type Metric = "cost" | "tokens";

const RANGES: { value: string; label: string }[] = [1, 7, 30, 90].map((v) => ({ value: String(v), label: v === 1 ? "24h" : `${v}d` }));
const SHORT: Record<UsageSource, string> = { "claude-code": "Claude Code", codex: "Codex", plans: "Other plans", api: "API" };

/** The sources' colours, the desktop's (data colours, never the accent). */
const srcColor = (p: Palette, s: UsageSource) =>
    (p.scheme === "dark" ? { "claude-code": "#d95926", codex: "#3987e5", plans: p.fg3, api: "#199e70" } : { "claude-code": "#eb6834", codex: "#2a78d6", plans: p.fg3, api: "#1baf7a" })[s];

const amount = (r: Pick<UsageTotals, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "cost">, m: Metric) => (m === "tokens" ? processed(r) : r.cost);
/** "$X+" when part of it had no price, "—" when none did, "~$X" when part is at a guessed price. */
const costFigure = (r: { cost: number; unknown: boolean; estimated?: boolean }) => (r.unknown && !r.cost ? "—" : `${r.estimated ? "~" : ""}${usd(r.cost)}${r.unknown ? "+" : ""}`);
const figure = (r: Parameters<typeof amount>[0] & { unknown: boolean; estimated?: boolean }, m: Metric) => (m === "tokens" ? tokens(processed(r)) : costFigure(r));

export default function Usage() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const p = usePalette();
    const m = useMachine(id);
    const away = useAway(m);
    const [shown, setShown] = useState<Shown>("cost");
    const [days, setDays] = useState<UsageDays>(7);
    const [refresh, setRefresh] = useState(0);
    useEffect(() => markShown("usage"), []);
    if (!m)
        return (
            <Page title="Usage">
                <Note>Not connected</Note>
            </Page>
        );
    return (
        <Page
            title="Usage"
            sub={m.name}
            right={
                <Round size={44} accessibilityLabel={shown === "limits" ? "Refresh limits" : "Refresh usage"} disabled={!!away} onPress={() => setRefresh((n) => n + 1)}>
                    <RotateCcw size={19} color={p.fg} strokeWidth={2} />
                </Round>
            }
        >
            {away ? <Note>{away}</Note> : null}
            <Tabs
                value={shown}
                onChange={setShown}
                options={[
                    { value: "cost", label: "Cost" },
                    { value: "tokens", label: "Tokens" },
                    { value: "limits", label: "Limits" },
                ]}
            />
            {shown === "limits" ? (
                <Limits m={m} refresh={refresh} />
            ) : (
                <>
                    <Tabs value={String(days)} onChange={(v) => setDays(Number(v) as UsageDays)} options={RANGES} style={{ marginTop: -8 }} />
                    <Summary m={m} days={days} metric={shown} refresh={refresh} onLonger={() => setDays(90)} />
                </>
            )}
        </Page>
    );
}

// ---------------------------------------------------------------------------
// Limits

function Limits({ m, refresh }: { m: Machine; refresh: number }) {
    const p = usePalette();
    const open = useOpen(m);
    const now = useNow(60_000);
    const key = `${m.id}|limits`;
    const [plans, setPlans] = useState<PlanLimits[] | undefined>(() => keptValue(key));
    const [error, setError] = useState<string>();
    const providers = useProviders(m).data;
    const got = useCallback(
        (list: PlanLimits[]) => {
            const read = wireLimits(list);
            keep(key, read);
            setPlans(read);
        },
        [key],
    );
    // Refresh asks even for what was just reported, once; opening the page doesn't.
    const shownAt = useRef(refresh);
    // Where the plans stand now: the CLIs are asked (the machine skips what was just reported), then shown; newer reports come as they're made.
    useEffect(() => {
        let force = refresh !== shownAt.current;
        shownAt.current = refresh;
        const ask = () => {
            const asked = force ? { force } : {};
            force = false;
            return m
                .call("limits.refresh", asked)
                .catch(() => undefined)
                .then(() => m.call("limits.get", {}))
                .then(got, (e) => setError(errorText(e)));
        };
        const off = m.onOpen(() => {
            m.call("limits.get", {}).then(got, () => undefined);
            void ask();
        });
        const offEv = m.on((ev) => {
            if (ev.type !== "limits") return;
            setPlans((all) => {
                const next = withLimit(all, ev.limits);
                keep(key, next);
                return next;
            });
        });
        return () => {
            off();
            offEv();
        };
    }, [m, refresh, got, key]);
    if (!plans) return error ? <Note tone="danger">{error}</Note> : open ? <Quiet /> : null;
    const shown = plans.map((l) => ({ l, meter: meterOf(l, now) })).filter((x) => x.meter);
    if (!shown.length) return <Note>Plan limits show here after a turn on a plan.</Note>;
    const info = (id: string) => providers?.find((x) => x.id === id);
    return (
        <>
            {shown.map(({ l, meter: mt }) => {
                const title = planTitle(info(l.provider), l.accountId, l.provider).title;
                const lifts = liftsAt(mt!);
                return (
                    <Group
                        key={planLimitKey(l.provider, l.accountId)}
                        title={
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 20, paddingBottom: 4 }}>
                                <ProviderIcon id={l.provider} name={info(l.provider)?.name} size={15} />
                                <T v="sub" tone="fg3" numberOfLines={1} style={{ flexShrink: 1 }} accessibilityRole="header">
                                    {title}
                                    {mt!.asOf ? ` · ${mt!.asOf}` : ""}
                                </T>
                            </View>
                        }
                    >
                        {mt!.reached ? (
                            <Row
                                icon={<Hourglass size={18} color={mt!.usingCredits ? p.warn : p.danger} />}
                                label={`${mt!.usingCredits ? "Limit reached · using credits" : "Limit reached"}${lifts ? ` · resets ${lifts}` : ""}`}
                            />
                        ) : null}
                        {mt!.partly.length ? <Row icon={<Hourglass size={18} color={p.warn} />} label={scopedSummary(mt!.partly) ?? ""} /> : null}
                        {mt!.windows.map((w, i) => {
                            const tone = windowTone(w);
                            const color = tone === "danger" ? p.danger : tone === "warn" ? p.warn : p.accent;
                            const full = w.reached ? 100 : Math.max(0, Math.min(100, w.pct ?? 0));
                            return (
                                <View key={i} style={{ paddingHorizontal: 14, paddingVertical: 14, gap: 10 }} accessible accessibilityLabel={`${w.label}, ${windowCaption(w)}`}>
                                    <View style={{ flexDirection: "row", alignItems: "baseline", gap: 10 }}>
                                        <T v="row" weight="600" style={{ flex: 1 }} numberOfLines={1}>
                                            {w.label}
                                        </T>
                                        <T v="sub" tone={tone === "normal" ? "fg3" : tone} numberOfLines={1}>
                                            {windowCaption(w)}
                                        </T>
                                    </View>
                                    {w.pct !== undefined || w.reset || w.reached ? <Bar pct={w.reset ? 0 : full} color={color} /> : null}
                                </View>
                            );
                        })}
                    </Group>
                );
            })}
        </>
    );
}

// ---------------------------------------------------------------------------
// Cost and tokens

function Summary({ m, days, metric, refresh, onLonger }: { m: Machine; days: UsageDays; metric: Metric; refresh: number; onLonger: () => void }) {
    const key = `${m.id}|usage:${days}`;
    const open = useOpen(m);
    const [data, setData] = useState<UsageSummary | undefined>(() => keptValue(key));
    const [error, setError] = useState<string>();
    const [loading, setLoading] = useState(false);
    const [again, setAgain] = useState(0);
    const providers = useProviders(m).data;
    const seq = useRef(0);
    useEffect(() => {
        setData((d) => keptValue<UsageSummary>(key) ?? d);
        return m.onOpen(() => {
            const mine = ++seq.current;
            setLoading(true);
            setError(undefined);
            m.call("usage.summary", { days, first: true, brief: true }, 60_000)
                .then(async (r) => {
                    if (mine !== seq.current) return;
                    setData(r);
                    keep(key, r);
                    // This machine's own so far: its servers' are added when they've answered.
                    if (r.waiting?.length) {
                        const all = await m.call("usage.summary", { days, rest: true, brief: true }, 60_000).catch(() => ({ ...r, waiting: undefined, uncounted: [...(r.uncounted ?? []), ...r.waiting!] }));
                        if (mine !== seq.current) return;
                        setData(all);
                        keep(key, all);
                    }
                })
                .catch((e) => mine === seq.current && setError(errorText(e)))
                .finally(() => mine === seq.current && setLoading(false));
        });
    }, [m, days, refresh, key, again]);
    // Another range keeps the last one on screen, dimmed, until its own arrives.
    const stale = loading && data?.days !== days;
    if (error && !data)
        return (
            <Group note={error}>
                <Row label="Try again" tone="accentText" onPress={() => setAgain((n) => n + 1)} chevron={false} />
            </Group>
        );
    if (!data) return open ? <Quiet /> : null;
    return (
        <View style={{ opacity: stale ? 0.5 : 1 }}>
            {error ? <Note tone="danger">{error}</Note> : null}
            {data.truncated ? <Note>Only part of this range is counted: {data.truncated} A shorter range counts everything.</Note> : null}
            {data.waiting?.length && data.days === days ? <Note>Adding {data.waiting.join(", ")}…</Note> : null}
            {data.uncounted?.length ? <Note>Not counted: {data.uncounted.join(", ")}.</Note> : null}
            {data.rows.length ? (
                <Dashboard data={data} metric={metric} providers={providers} />
            ) : (
                <Group note={emptyText(data)}>{!data.truncated && data.days < 90 ? <Row label="Show the last 90 days" tone="accentText" onPress={onLonger} chevron={false} /> : null}</Group>
            )}
        </View>
    );
}

function Dashboard({ data, metric: mt, providers }: { data: UsageSummary; metric: Metric; providers?: ProviderInfo[] }) {
    const p = usePalette();
    const total = amount(data.totals, mt);
    const sources = data.sources.filter((s) => processed(s) > 0 || s.cost > 0);
    const unpriced = [...new Set(data.rows.filter((r) => r.unknown).map((r) => r.model))];
    const accounts = useMemo(() => byAccount(data.accounts), [data]);
    // Cost, and nothing used has a price: no figure, split or chart to draw.
    if (mt === "cost" && data.totals.cost === 0 && data.totals.unknown) return <Note>No cost to show: no price is known for {unpriced.join(", ")}.</Note>;
    const accountName = (a: (typeof accounts)[number]) =>
        a.source === "api"
            ? a.providerName
            : (data.names?.[`${a.source}:${a.accountId}`] ??
              providers?.find((x) => x.id === a.provider)?.agentCli?.accounts?.find((x) => x.id === a.accountId)?.name ??
              (a.accountId === "default" ? "Default" : a.accountId));
    const byType: [string, number][] =
        mt === "tokens"
            ? [
                  ["Cache reads", data.totals.cacheReadTokens],
                  ["Cache writes", data.totals.cacheWriteTokens],
                  ["Uncached input", data.totals.inputTokens],
                  ["Output", data.totals.outputTokens],
              ]
            : [
                  ["Cache reads", data.totals.costByType.cacheRead],
                  ["Cache writes", data.totals.costByType.cacheWrite],
                  ["Uncached input", data.totals.costByType.input],
                  ["Output", data.totals.costByType.output],
                  ...(data.totals.costByType.unallocated ? [["Unallocated", data.totals.costByType.unallocated] as [string, number]] : []),
              ];
    const rows = data.rows.slice().sort((a, b) => amount(b, mt) - amount(a, mt));
    const several = SOURCES.some((s) => s !== "api" && accounts.filter((a) => a.source === s).length > 1) || accounts.some((a) => a.source !== "api" && a.accountId.includes("@"));
    return (
        <>
            <View style={{ paddingHorizontal: 20, paddingBottom: 18, gap: 6 }}>
                <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
                    <T style={{ fontSize: 34, lineHeight: 40, fontWeight: "600", letterSpacing: -0.8, color: p.fg }}>{mt === "tokens" ? tokens(processed(data.totals), 3) : costFigure(data.totals)}</T>
                    <T v="sub" tone="fg3">
                        {mt === "tokens" ? "tokens" : "at API prices"}
                    </T>
                </View>
                <T v="sub" tone="fg3">
                    In the last {rangeLabel(data.days)}, across {plural(data.sessions, "session")}.
                    {mt === "cost" && unpriced.length ? ` No price is known for ${unpriced.join(", ")}, so ${unpriced.length === 1 ? "its" : "their"} usage isn't in the cost.` : ""}
                </T>
            </View>
            {sources.length ? (
                <Group>
                    <View style={{ flexDirection: "row", height: 8, marginHorizontal: 20, marginTop: 8, marginBottom: 12, borderRadius: 4, overflow: "hidden", gap: 2 }}>
                        {sources.map((s) => (
                            <View key={s.source} style={{ flexGrow: share(amount(s, mt), total), backgroundColor: srcColor(p, s.source) }} />
                        ))}
                    </View>
                    {sources.map((s) => (
                        <Row
                            key={s.source}
                            icon={<View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: srcColor(p, s.source) }} />}
                            label={s.label}
                            detail={`${mt === "tokens" ? `${costFigure(s)} at API prices` : `${tokens(processed(s))} tokens`}, ${plural(s.sessions, "session")}`}
                            value={`${figure(s, mt)} · ${pct(amount(s, mt), total)}`}
                        />
                    ))}
                </Group>
            ) : null}
            {several ? (
                <Group title="By account">
                    {accounts
                        .slice()
                        .sort((a, b) => amount(b, mt) - amount(a, mt))
                        .map((a) => (
                            <Row
                                key={`${a.source}:${a.accountId}:${a.provider}`}
                                icon={<ProviderIcon id={a.source === "api" ? a.provider : a.source} name={SHORT[a.source]} size={18} />}
                                label={accountName(a)}
                                detail={a.source === "api" ? "API key" : SHORT[a.source]}
                                value={`${figure(a, mt)} · ${pct(amount(a, mt), total)}`}
                            />
                        ))}
                </Group>
            ) : null}
            <Chart data={data} metric={mt} />
            <Group title="By token type">
                {byType.map(([label, v]) => (
                    <Row key={label} label={label} value={`${mt === "tokens" ? tokens(v) : usd(v)} · ${pct(v, total)}`} />
                ))}
                <Row label="Saved by caching" value={costFigure({ cost: data.totals.cacheSavings, unknown: data.totals.unknown })} />
            </Group>
            <Group
                title="By model"
                note={[
                    "Costs are at API list prices, not what a plan bills.",
                    data.totals.unknown ? "Costs leave out unpriced usage; the Tokens view includes it." : "",
                    data.totals.estimated ? "~ marks a newer model priced like the one before it." : "",
                    data.approxDated ? `Times are approximate for ${plural(data.approxDated, "older record")}.` : "",
                    data.approxPriced ? `${plural(data.approxPriced, "record")} may be unpriced.` : "",
                ]
                    .filter(Boolean)
                    .join(" ")}
            >
                {rows.map((r) => (
                    <Row
                        key={`${r.provider}:${r.model}`}
                        icon={<View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: srcColor(p, sourceOf(r.provider)) }} />}
                        label={r.model}
                        detail={`${r.providerName}, ${r.plan ? "plan" : "API key"} · ${plural(r.sessions, "session")}`}
                        value={`${r.unknown && !r.cost && mt === "cost" ? "No price" : figure(r, mt)} · ${pct(amount(r, mt), total)}`}
                    />
                ))}
            </Group>
        </>
    );
}

/** A stacked bar per day or hour. The line on top reads the one tapped, else the busiest. */
function Chart({ data, metric: mt }: { data: UsageSummary; metric: Metric }) {
    const p = usePalette();
    const [at, setAt] = useState<number>();
    const series = data.series;
    const n = series.length;
    const hourly = data.interval === "hour";
    const tot = (i: number) => amount(series[i]!, mt);
    const top = niceTop(Math.max(0, ...series.map((_, i) => tot(i))));
    const busiest = series.reduce((k, _, i) => (tot(i) > tot(k) ? i : k), 0);
    const shown = at ?? busiest;
    const b = series[shown];
    const f = (v: number) => (mt === "tokens" ? tokens(v) : usd(v));
    const unit = hourly ? "hour" : "day";
    const note = at === undefined ? `Busiest ${unit}` : shown === n - 1 ? "So far" : shown === 0 ? "Partial" : "";
    if (!n || !b) return null;
    const H = 120;
    return (
        <Group title={`${mt === "tokens" ? "Tokens" : "Cost"} per ${unit}, UTC`}>
            <View style={{ paddingHorizontal: 14, paddingTop: 14, paddingBottom: 14, gap: 12 }}>
                <View style={{ gap: 2 }} accessibilityLiveRegion="polite">
                    <T v="sub" tone="fg3">
                        {periodName(b.at, hourly)}
                        {note ? ` · ${note}` : ""}
                    </T>
                    <T v="row" weight="600">
                        {tot(shown) ? f(tot(shown)) : processed(b) > 0 ? (b.unknown ? "No known cost" : f(0)) : "No usage"}
                        {tot(shown) ? (
                            <T v="sub" tone="fg3">
                                {"  "}
                                {SOURCES.filter((s) => amount(b.sources[s], mt) > 0)
                                    .map((s) => `${SHORT[s]} ${f(amount(b.sources[s], mt))}`)
                                    .join(" · ")}
                            </T>
                        ) : null}
                    </T>
                </View>
                <View style={{ height: H, flexDirection: "row", alignItems: "flex-end", gap: n > 40 ? 1 : 2 }}>
                    {series.map((x, i) => {
                        const t = tot(i);
                        const h = t ? Math.max(2, (t / top) * H) : 2;
                        return (
                            <Tap
                                key={i}
                                accessibilityLabel={`${periodName(x.at, hourly)}: ${t ? f(t) : "no usage"}`}
                                onPress={() => setAt(at === i ? undefined : i)}
                                hitSlop={0}
                                style={{ flex: 1, height: H, justifyContent: "flex-end" }}
                            >
                                <View style={{ height: h, borderRadius: 2, overflow: "hidden", backgroundColor: t ? undefined : p.sheet2, opacity: at === undefined || at === i ? 1 : 0.45 }}>
                                    {t
                                        ? SOURCES.filter((s) => amount(x.sources[s], mt) > 0).map((s) => (
                                              <View key={s} style={{ flexGrow: share(amount(x.sources[s], mt), t), backgroundColor: srcColor(p, s) }} />
                                          ))
                                        : null}
                                </View>
                            </Tap>
                        );
                    })}
                </View>
                <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                    <T v="tiny" tone="fg4">
                        {periodName(series[0]!.at, hourly)}
                    </T>
                    <T v="tiny" tone="fg4">
                        {f(top)} top
                    </T>
                </View>
            </View>
        </Group>
    );
}
