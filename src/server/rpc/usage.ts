import type { UsageMethods } from "../protocol";
import { fields } from "./args";
import { listAccounts } from "../../providers/accounts";
import { AGENT_CLIS } from "../../backends/defs";
import { usageDays, usageSummary } from "../usage";
import { askMachines, USAGE_GRACE_MS, withMachines } from "../usage-machines";
import type { HandlersFor } from "./handler";

export const usage = {
    async "limits.get"(engine, client, p) {
        return [...engine.plans.limits.values()];
    },
    async "served.get"(engine, client, p) {
        return [...engine.plans.served.values()];
    },
    async "limits.refresh"(engine, client, p) {
        const plans = Array.isArray(p.plans) ? p.plans.slice(0, 20).flatMap((v: unknown) => {
            const x = fields(v);
            if (typeof x?.provider !== "string" || x.provider.length > 60) return [];
            if (x.accountId === undefined) return [{ provider: x.provider }];
            return typeof x.accountId === "string" && x.accountId.length <= 100 ? [{ provider: x.provider, accountId: x.accountId }] : [];
        }) : undefined;
        // A person asked (their usage opened, or its Refresh, which asks whatever was just said): the plan's name too.
        await engine.plans.refreshLimits(plans, { status: true, ...(p.force === true ? { olderThan: 0 } : {}) });
        return null;
    },
    async "usage.summary"(engine, client, p) {
        const days = usageDays(p.days);
        const brief = p.brief === true;
        const readOwn = () =>
            usageSummary(days, Date.now(), [...engine.plans.limits.values()], { brief }).then((own) => {
                const who: Record<string, string> = {};
                for (const [key, s] of engine.plans.accountStatus) if (s.email) who[key] = s.email;
                own.who = who;
                own.names = Object.fromEntries(AGENT_CLIS.flatMap((d) => (d.account ? listAccounts(d.id) : []).filter((a) => a.id !== "default").map((a) => [`${d.id}:${a.id}`, a.name])));
                return own;
            });
        // The user's own computer adds its servers' (a subscription is used on all of them); a server answers with its own.
        // `alone`: a phone asks each machine itself.
        // No servers reached from here yet (none, or no window has asked about them): this computer's alone.
        const links = engine.machines.serverLinks;
        if (engine.o.away || !links || p.alone === true) return readOwn();
        const names = links.list().map((s) => s.name);
        if (!names.length) return readOwn();
        const connected = links.connectedServers();
        // A window that shows this computer's own first (`first`) and asks for the rest (`rest`); any other
        // asker (an older window) waits for the whole of it, as before.
        if (p.first !== true && p.rest !== true) return withMachines(await readOwn(), await askMachines(days, { names, connected }));
        // Asked once for a summary, with this computer's own as read then: the rest is that same reading and
        // that same asking, waited for (without starting a second local scan).
        let kept = p.rest === true ? engine.usageAsks.get(client) : undefined;
        const again = kept?.days === days && kept.brief === brief;
        const started = Date.now();
        if (!kept || !again) engine.usageAsks.set(client, (kept = { days, brief, own: readOwn(), there: askMachines(days, { names, connected }) }));
        const own = await kept.own;
        // Wait up to USAGE_GRACE_MS from when the request started. Slower than that, this computer's own is
        // answered now, said to be waiting for those it asked, and the window asks for the rest.
        const waitMs = Math.max(0, USAGE_GRACE_MS - (Date.now() - started));
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        const there = await (again || p.rest === true
            ? kept.there
            : Promise.race([kept.there, new Promise<undefined>((r) => { graceTimer = setTimeout(() => r(undefined), waitMs); })]).finally(() => clearTimeout(graceTimer)));
        if (!there) return { ...own, waiting: names.filter((n) => connected.has(n)), ...(names.some((n) => !connected.has(n)) ? { uncounted: names.filter((n) => !connected.has(n)) } : {}) };
        if (engine.usageAsks.get(client) === kept) engine.usageAsks.delete(client);
        return withMachines(own, there);
    },
} satisfies HandlersFor<keyof UsageMethods>;
