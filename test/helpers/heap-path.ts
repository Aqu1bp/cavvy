// Diagnosis only (scratch branch): what holds each object of a class, from a root down.
import { generateHeapSnapshotForDebugging } from "bun:jsc";
export function paths(className: string): string[] {
    const s = generateHeapSnapshotForDebugging() as any;
    const name = new Map<number, string>(), targets: number[] = [];
    for (let i = 0; i < s.nodes.length; i += 7) {
        const c = s.nodeClassNames[s.nodes[i + 2]] ?? "", label = s.labels[s.nodes[i + 4]] ?? "";
        name.set(s.nodes[i], label && label !== c ? `${c}<${label}>` : c);
        if (c === className) targets.push(s.nodes[i]);
    }
    const out = new Map<number, [number, string][]>();
    for (let i = 0; i < s.edges.length; i += 4) {
        const t = s.edgeTypes[s.edges[i + 2]], d = s.edges[i + 3];
        const l = t === "Property" || t === "Variable" ? "." + s.edgeNames[d] : t === "Index" ? `[${d}]` : "";
        (out.get(s.edges[i]) ?? out.set(s.edges[i], []).get(s.edges[i])!).push([s.edges[i + 1], l]);
    }
    const from = new Map<number, [number, string]>(), queue: number[] = [];
    for (let i = 0; i < s.roots.length; i += 3) {
        const n = s.roots[i];
        if (n === 0 || from.has(n)) continue;
        from.set(n, [-1, `ROOT ${s.labels[s.roots[i + 1]] ?? ""} ${s.labels[s.roots[i + 2]] ?? ""}`]);
        queue.push(n);
    }
    for (let q = 0; q < queue.length; q++) for (const [to, l] of out.get(queue[q]!) ?? []) if (!from.has(to)) { from.set(to, [queue[q]!, l]); queue.push(to); }
    return targets.map(t => {
        const steps: string[] = [];
        for (let n = t; n !== -1 && steps.length < 40;) { const f = from.get(n); if (!f) { steps.unshift("(not reached)"); break; } steps.unshift(`${f[1]} ${name.get(n)}`); n = f[0]; }
        return steps.join(" -> ");
    });
}
