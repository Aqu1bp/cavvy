/** One immediate try when an established connection drops. A peer that keeps accepting and
 * hanging up must still go through the usual backoff, even though each open resets it. */
export function quickRetry() {
    let next = -Infinity;
    return () => {
        const now = performance.now();
        if (now < next) return false;
        next = now + 10_000;
        return true;
    };
}
