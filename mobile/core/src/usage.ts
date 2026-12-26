// Each open Usage view asks once per machine and watches for those that join later. A request belongs to one
// connection and one time range, so a late reply can't bring back a forgotten machine or yesterday's range.

import { createSignal, onCleanup } from "solid-js";
import { cutOff, machineList, onMachines, overviewOf, waitingAt, wake } from "./hub";

interface Reading<T> {
    key: string;
    name: string;
    unavailable: string[];
    pending: boolean;
    value?: T;
}

interface Request<T> {
    done?: Promise<void>;
    value?: T;
    again?: boolean;
}

function sources() {
    return machineList().filter((m) => !m.removed).map(({ id, key, name, old }) => {
        const state = overviewOf(key);
        const available = !old && !cutOff(key);
        // A Mac can name a server it hasn't reached to introduce the phone yet. The desktop counts it too.
        const unavailable = waitingAt(id).map((w) => w.name);
        return { key, name, unavailable, up: available && state === "connected", connecting: available && (!state || state === "connecting") };
    });
}

export function readMachines<T>(read: (key: string, force: boolean, current: () => boolean) => Promise<T>) {
    const requests = new Map<string, Request<T>>();
    const [rows, setRows] = createSignal<Reading<T>[]>([]);
    let machines = sources();

    function publish() {
        setRows(machines.map(({ key, name, unavailable, connecting }) => {
            const r = requests.get(key);
            return { key, name, unavailable, pending: connecting || !!r?.done, value: r?.value };
        }));
    }

    function start(key: string, force: boolean) {
        const pending = requests.get(key)?.done;
        if (pending) return pending;
        const r: Request<T> = {};
        requests.set(key, r);
        const current = () => requests.get(key) === r;
        r.done = read(key, force, current).then((v) => { r.value = v; }, () => {}).finally(() => {
            if (!current()) return;
            r.done = undefined;
            publish();
            if (r.again) again(key);
        });
        return r.done;
    }

    /** A turn finished while reading. Read again once, however many finished together. */
    function again(key: string) {
        const r = requests.get(key);
        if (!r || document.hidden) return;
        if (r.done) r.again = true;
        else {
            void start(key, false);
            publish();
        }
    }

    function sync(all = false, force = false) {
        if (document.hidden) return Promise.resolve();
        for (const k of requests.keys()) if (!machines.some((m) => m.key === k && m.up)) requests.delete(k);
        const jobs = [];
        for (const m of machines) {
            if (m.up && (all || !requests.has(m.key))) jobs.push(start(m.key, force));
        }
        publish();
        return Promise.all(jobs).then(() => undefined);
    }

    void sync();
    onCleanup(onMachines(() => {
        const next = sources();
        if (JSON.stringify(next) === JSON.stringify(machines)) return;
        machines = next;
        void sync();
    }));
    const back = () => {
        // A request iOS interrupted can still look pending until its timeout. Start fresh on return.
        if (document.hidden) requests.clear();
        else void sync();
    };
    document.addEventListener("visibilitychange", back);
    onCleanup(() => {
        requests.clear();
        machines = [];
        setRows([]);
        document.removeEventListener("visibilitychange", back);
    });
    return {
        rows, again,
        reset: () => { requests.clear(); void sync(); },
        refresh: () => {
            if (machines.some((m) => !m.up || m.unavailable.length)) wake();
            return sync(true, true);
        },
    };
}
