// Recently deleted: the sessions in each machine's trash (kept a week), newest
// first, each with Restore; restored, it offers Open. Deleting doesn't ask
// first (its toast has Undo); this is the way back once that toast has gone.

import { useEffect, useState } from "react";
import type { TrashedSessionSummary } from "@shared/protocol";
import { ago } from "../../../../gui/src/lib/format";
import { keyOf, machines, say } from "../../state/app";
import { useStore } from "../../state/store";
import { goToSession } from "../../sessions/SessionRow";
import { agoText, errorText, useOpenIds } from "../../settings/data";
import { Group, Note, Page, Quiet, Row, Verb } from "../../settings/kit";
import { markShown } from "../../ui/perf";

type Trashed = TrashedSessionSummary & { machineId: string };

export default function Deleted() {
    const ms = useStore(machines);
    const [rows, setRows] = useState<Trashed[]>();
    const [silent, setSilent] = useState<string[]>([]);
    const [busy, setBusy] = useState<string>();
    const [restored, setRestored] = useState<ReadonlySet<string>>(new Set());
    useEffect(() => markShown("recently deleted"), []);
    const openIds = useOpenIds();
    useEffect(() => {
        const open = ms.filter((e) => e.machine.open);
        let live = true;
        // Each machine its own: the phone reaches the servers itself, so a Mac isn't asked for theirs.
        void Promise.allSettled(open.map((e) => e.machine.call("sessions.trash", {}).then((r) => (Array.isArray(r) ? r : r.rows).map((s) => ({ ...s, machineId: e.machine.id }))))).then((all) => {
            if (!live) return;
            setRows(all.flatMap((r) => (r.status === "fulfilled" ? r.value : [])).sort((a, b) => b.deletedAt - a.deletedAt));
            setSilent([...ms.filter((e) => !e.machine.open).map((e) => e.machine.name), ...open.filter((_, i) => all[i]!.status === "rejected").map((e) => e.machine.name)]);
        });
        return () => void (live = false);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [openIds]);
    const many = ms.length > 1;
    const key = (r: Trashed) => keyOf(r.machineId, r.id);
    const restore = async (r: Trashed) => {
        const m = ms.find((e) => e.machine.id === r.machineId)?.machine;
        if (!m || busy) return;
        setBusy(key(r));
        try {
            await m.call("session.restore", { id: r.id });
            setRestored((s) => new Set([...s, key(r)]));
        } catch (e) {
            say(errorText(e) || "Couldn't restore", "error");
        } finally {
            setBusy(undefined);
        }
    };
    return (
        <Page title="Recently deleted">
            {!ms.length ? <Note>No machine connected</Note> : !rows ? <Quiet /> : null}
            {rows && !rows.length ? <Note>{silent.length === ms.length ? "No machine connected" : "Nothing deleted in the past week."}</Note> : null}
            {rows?.length ? (
                <Group note="Deleted sessions are kept for 7 days.">
                    {rows.map((r) => {
                        const back = restored.has(key(r));
                        const where = [many ? ms.find((e) => e.machine.id === r.machineId)?.machine.name : undefined, r.projectName].filter(Boolean).join(" · ");
                        return (
                            <Row
                                key={key(r)}
                                label={r.title || "Untitled"}
                                detail={[where, back ? "Restored" : `Deleted ${agoText(ago(r.deletedAt))}`].filter(Boolean).join(" · ")}
                                busy={busy === key(r)}
                                right={busy === key(r) ? undefined : <Verb label={back ? "Open" : "Restore"} />}
                                disabled={!!busy && busy !== key(r)}
                                onPress={() => {
                                    if (!back) return void restore(r);
                                    goToSession(key(r));
                                }}
                            />
                        );
                    })}
                </Group>
            ) : null}
            {silent.length && rows && silent.length < ms.length ? <Note>Not shown: {silent.join(", ")}.</Note> : null}
        </Page>
    );
}
