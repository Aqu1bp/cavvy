import type { ParamsOf, ProjectSearchResult } from "@shared/protocol";
import type { Rpc } from "../lib/rpc";
import { inProject } from "./file-panel";

/** What a search in the project came to, in a line. */
export function foundLine(r: ProjectSearchResult | undefined): string | undefined {
    if (!r) return undefined;
    const skipped = r.skippedLarge ? ` · ${r.skippedLarge.toLocaleString()} large ${r.skippedLarge === 1 ? "file" : "files"} skipped` : "";
    if (!r.matches) return (r.timedOut || r.truncated ? "Stopped early: narrow the search" : "No results") + skipped;
    const n = `${r.matches.toLocaleString()}${r.truncated ? "+" : ""} ${r.matches === 1 ? "result" : "results"} in ${r.files.length.toLocaleString()} ${r.files.length === 1 ? "file" : "files"}`;
    return (r.timedOut ? `${n} · timed out` : n) + skipped;
}

type Link = Pick<Rpc, "call">;
type Answer = (result?: ProjectSearchResult, error?: string) => void;
// The server runs one scan per connection. Closing an older view must never abort a newer view's scan.
const scanning = new WeakMap<Link, object>();

/** Keep the previous answer while typing. The next fs.search stops the old scan on that connection. */
export function createProjectSearch(delay: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let version = 0;
    let running: { link: Link } | undefined;
    function cancel() {
        clearTimeout(timer);
        version++;
        const job = running;
        running = undefined;
        if (job && scanning.get(job.link) === job) {
            scanning.delete(job.link);
            void job.link.call("fs.searchCancel", {}).catch(() => undefined);
        }
    }

    function search(link: Link, params: ParamsOf<"fs.search">, show: Answer) {
        if (running && running.link !== link) cancel();
        clearTimeout(timer);
        const mine = ++version;
        timer = setTimeout(async () => {
            const job = running = { link };
            scanning.set(link, job);
            const current = () => mine === version && scanning.get(link) === job;
            let result: ProjectSearchResult | undefined;
            let error: string | undefined;
            try {
                result = await inProject(link, params.cwd!, params.sessionId, () => link.call("fs.search", params), current);
            } catch (e) {
                error = e instanceof Error ? e.message : String(e);
            }
            const superseded = scanning.get(link) !== job;
            if (!superseded) scanning.delete(link);
            if (running === job) running = undefined;
            if (mine !== version) return;
            if (superseded || result?.cancelled) show(undefined, "Search cancelled");
            else show(result, error);
        }, delay);
    }
    return { search, cancel };
}
