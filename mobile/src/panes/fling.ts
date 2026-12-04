// A flick carried on after the finger lifts, slowing as a list does: each frame gets the distance moved since the
// last. It ends by itself (slow enough, or after a few seconds), or when stopped: a frame is asked for only while it moves.

const DECAY_PER_MS = 0.998;
const MIN_SPEED = 40;
const MAX_MS = 2500;

export function fling(vx: number, vy: number, step: (dx: number, dy: number) => void): () => void {
    let frame = 0;
    let last = performance.now();
    const start = last;
    const tick = () => {
        const now = performance.now();
        const dt = Math.min(now - last, 64);
        last = now;
        const k = Math.pow(DECAY_PER_MS, dt);
        vx *= k;
        vy *= k;
        step((vx * dt) / 1000, (vy * dt) / 1000);
        if (Math.hypot(vx, vy) < MIN_SPEED || now - start > MAX_MS) {
            frame = 0;
            return;
        }
        frame = requestAnimationFrame(tick);
    };
    if (Math.hypot(vx, vy) >= MIN_SPEED * 4) frame = requestAnimationFrame(tick);
    return () => {
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
    };
}
