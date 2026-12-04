// A machine's usage, as the desktop's Usage: Cost and Tokens over a range (the
// total and how it splits by source, a bar per day or hour, by account, by
// token type, by model), and Limits: each plan's windows, how full, and when
// they reset. A Mac's figures include its servers', as on the desktop.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { planLimitKey, type PlanLimits, type ProviderInfo, type UsageDays, type UsageSource, type UsageSummary } from "@shared/protocol";
import { plural, tokens } from "../../../../gui/src/lib/format";
import { meterOf, planTitle } from "../../../../gui/src/lib/limits";
import { scopedSummary } from "../../../../gui/src/lib/rail-plans";
import { axisTicks, byAccount, pct, periodName, processed, share, sourceOf, SOURCES, type AccountTotal } from "../../../../gui/src/lib/usage";
import { emptyText, liftsAt, rangeLabel, usd } from "../../../../gui/src/lib/usage-limits";
import { accountCountLabel, accountKind, accountName, accountPlanLine, amount, byProvider, costFigure, figure, limitRows, noCostToShow, showAccounts, SOURCE_NAMES as SHORT, unpricedModels, usageFootnote, type Metric } from "../../../../gui/src/lib/usage-view";
import type { Machine } from "../../state/machine";
import { usePlanLimits } from "../../settings/limits";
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

type Shown = Metric | "limits";

const RANGES: { value: string; label: string }[] = [1, 7, 30, 90].map((v) => ({ value: String(v), label: v === 1 ? "24h" : `${v}d` }));

/** The sources' colours, the desktop's (data colours, never the accent). */
const srcColor = (p: Palette, s: UsageSource) =>
    (p.scheme === "dark" ? { "claude-code": "#d95926", codex: "#3987e5", plans: p.fg3, api: "#199e70" } : { "claude-code": "#eb6834", codex: "#2a78d6", plans: p.fg3, api: "#1baf7a" })[s];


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
                        {mt!.partly.length ? <Row icon={<Hourglass size={18} color={p.warn} />} label={scopedSummary(mt!.partly, () => undefined) ?? ""} /> : null}
                        {limitRows(mt!.windows).flatMap((r, i) => [
                            ...(r.group
                                ? [
                                      <View key={`g${i}`} style={{ paddingHorizontal: 14, paddingTop: 14, paddingBottom: 2 }}>
                                          <T v="label" tone="fg3" numberOfLines={1} accessibilityRole="header">
                                              {r.group}
                                          </T>
                                      </View>,
                                  ]
                                : []),
                            <LimitRow key={`w${i}`} r={r} />,
                        ])}
                    </Group>
                );
            })}
        </>
    );
}

/** A limit window's row (lib/usage-view.ts limitRows): its name and how full, a bar, and when it resets. */
function LimitRow({ r }: { r: ReturnType<typeof limitRows>[number] }) {
    const p = usePalette();
    const color = r.tone === "danger" ? p.danger : r.tone === "warn" ? p.warn : p.accent;
    return (
        <View style={{ paddingHorizontal: 14, paddingVertical: 12, gap: 8 }} accessible accessibilityLabel={[r.label, r.percent, r.reset].filter(Boolean).join(", ")}>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 10 }}>
                <T v="row" weight="600" style={{ flex: 1 }} numberOfLines={2}>
                    {r.label}
                </T>
                {r.percent ? (
                    <T v="row" tone={r.tone === "normal" ? "fg2" : r.tone} numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
                        {r.percent}
                    </T>
                ) : null}
            </View>
            <Bar pct={r.bar} color={color} />
            {r.reset ? (
                <T v="sub" tone="fg3" numberOfLines={1}>
                    {r.reset}
                </T>
            ) : null}
        </View>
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
                <Dashboard m={m} data={data} metric={metric} providers={providers} />
            ) : (
                <Group note={emptyText(data)}>{!data.truncated && data.days < 90 ? <Row label="Show the last 90 days" tone="accentText" onPress={onLonger} chevron={false} /> : null}</Group>
            )}
        </View>
    );
}

function Dashboard({ m, data, metric: mt, providers }: { m: Machine; data: UsageSummary; metric: Metric; providers?: ProviderInfo[] }) {
    const p = usePalette();
    const total = amount(data.totals, mt);
    const sources = data.sources.filter((s) => processed(s) > 0 || s.cost > 0);
    const unpriced = unpricedModels(data.rows);
    const accounts = useMemo(() => byAccount(data.accounts), [data]);
    const count = (s: UsageSource) => accounts.filter((a) => a.source === s).length;
    // Cost, and nothing used has a price: no figure, split or chart to draw.
    if (noCostToShow(data.totals, mt)) return <Note>No cost to show.{unpriced.length ? ` No price is known for ${unpriced.join(", ")}.` : ""}</Note>;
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
                            label={SHORT[s.source]}
                            detail={`${mt === "tokens" ? `${costFigure(s)} at API prices` : `${tokens(processed(s))} tokens`}, ${plural(s.sessions, "session")}${!byProvider(s.source) && count(s.source) > 1 ? `, ${plural(count(s.source), "account")}` : ""}`}
                            value={`${figure(s, mt)} · ${pct(amount(s, mt), total)}`}
                        />
                    ))}
                </Group>
            ) : null}
            {showAccounts(accounts) ? <Accounts m={m} accounts={accounts} names={data.names} metric={mt} total={total} providers={providers} /> : null}
            <Chart data={data} metric={mt} />
            <Group title="By token type">
                {byType.map(([label, v]) => (
                    <Row key={label} label={label} value={`${mt === "tokens" ? tokens(v) : usd(v)} · ${pct(v, total)}`} />
                ))}
                <Row label="Saved by caching" value={costFigure({ cost: data.totals.cacheSavings, unknown: data.totals.unknown })} />
            </Group>
            <Group
                title="By model"
                note={usageFootnote(data).join("")}
            >
                {rows.map((r) => (
                    <Row
                        key={`${r.provider}:${r.model}`}
                        icon={<View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: srcColor(p, sourceOf(r.provider, r.plan)) }} />}
                        label={r.model}
                        detail={`${r.providerName}, ${r.plan ? "plan" : "API key"} · ${plural(r.sessions, "session")}`}
                        value={`${r.unknown && !r.cost && mt === "cost" ? "No price" : figure(r, mt)} · ${pct(amount(r, mt), total)}`}
                    />
                ))}
            </Group>
        </>
    );
}

/** What each account gave, a group per source (as the desktop's By account): its name, and its plan or what it is. */
function Accounts({ m, accounts, names, metric: mt, total, providers }: { m: Machine; accounts: AccountTotal[]; names?: Record<string, string>; metric: Metric; total: number; providers?: ProviderInfo[] }) {
    const now = useNow(60_000);
    const limits = usePlanLimits(m);
    const info = (a: AccountTotal) => providers?.find((x) => x.id === a.provider);
    const name = (a: AccountTotal) => accountName(a, names, info(a)?.agentCli?.accounts?.find((x) => x.id === a.accountId));
    const meta = (a: AccountTotal) => accountKind(a.source) ?? accountPlanLine(info(a), a.accountId, limits?.find((l) => l.provider === a.provider && l.accountId === a.accountId), now);
    const groups = SOURCES.map((s) => ({ s, list: accounts.filter((a) => a.source === s).sort((x, y) => amount(y, mt) - amount(x, mt)) })).filter((g) => g.list.length);
    return (
        <>
            <Heading>By account</Heading>
            {groups.map((g) => (
                <Group key={g.s} title={<Heading aside={accountCountLabel(g.s, g.list.length)}>{SHORT[g.s]}</Heading>}>
                    {g.list.map((a) => (
                        <Row
                            key={`${a.source}:${a.accountId}:${a.provider}`}
                            icon={<ProviderIcon id={byProvider(a.source) ? a.provider : a.source} name={byProvider(a.source) ? a.providerName : SHORT[a.source]} size={18} />}
                            label={name(a)}
                            detail={meta(a) || undefined}
                            value={`${figure(a, mt)} · ${pct(amount(a, mt), total)}`}
                        />
                    ))}
                </Group>
            ))}
        </>
    );
}

/** How wide an axis label may be. */
const AXIS_LABEL = 64;

/** The axis's labels with room between them on a phone: one too close to the last kept is left out (a week's days, every other). */
function spaced<T extends { i: number }>(ticks: T[], n: number, width: number): T[] {
    let last = -Infinity;
    return ticks.filter((t) => {
        const x = ((t.i + 0.5) / n) * width;
        if (x - last < AXIS_LABEL - 4) return false;
        last = x;
        return true;
    });
}

/** A stacked bar per day or hour. The line on top reads the one tapped, else the busiest. */
function Chart({ data, metric: mt }: { data: UsageSummary; metric: Metric }) {
    const p = usePalette();
    const [at, setAt] = useState<number>();
    const [width, setWidth] = useState(0);
    const series = data.series;
    const n = series.length;
    const hourly = data.interval === "hour";
    const tot = (i: number) => amount(series[i]!, mt);
    // The busiest fills the height; the line on top gives the scale.
    const top = Math.max(0, ...series.map((_, i) => tot(i))) || 1;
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
                {/* The periods the axis names (lib/usage.ts axisTicks), each under its bar. */}
                <View style={{ height: 16 }} onLayout={(e) => setWidth(e.nativeEvent.layout.width)} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
                    {width
                        ? spaced(axisTicks(series, hourly), n, width).map((t) => {
                              // Centred under its bar, kept inside the card at the ends.
                              const x = Math.max(0, Math.min(width - AXIS_LABEL, ((t.i + 0.5) / n) * width - AXIS_LABEL / 2));
                              const align = x === 0 ? "left" : x === width - AXIS_LABEL ? "right" : "center";
                              return (
                                  <T key={t.i} v="tiny" tone="fg4" numberOfLines={1} style={{ position: "absolute", width: AXIS_LABEL, left: x, textAlign: align }}>
                                      {t.label}
                                  </T>
                              );
                          })
                        : null}
                </View>
            </View>
        </Group>
    );
}
