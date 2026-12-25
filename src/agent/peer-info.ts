/** How another session stands. */
export type PeerStatus = "working" | "waiting" | "idle" | "elsewhere";

export interface PeerSummary {
    id: string;
    /** The machine it's on, when that isn't this one (its id then names it: `<machine>/<id>`). */
    machine?: string;
    title: string;
    cwd: string;
    status: PeerStatus;
    /** provider:model. */
    model?: string;
    /** When it last worked (ms). */
    updatedAt: number;
}
