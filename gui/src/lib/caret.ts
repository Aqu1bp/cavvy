// The caret blinks while someone's writing, and stays lit once they've stopped for a while: each blink has the whole
// window put on screen again (on a Mac with nothing else going on, 115 wakeups a second and 0.8% of a core, half of what
// Cavvy takes at rest; an Electron window with only a text box pays the same). A key, a click or the focus coming back
// starts it again.

/** Without a key or a click for this long, it stops blinking. */
export const REST_MS = 10_000;

let wait = REST_MS;
let last = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let still: HTMLElement | undefined;

function rest() {
    timer = undefined;
    const left = last + wait - performance.now();
    if (left > 0) timer = setTimeout(rest, left);
    // On the field alone: the property is inherited, so on the page it would have every element's style worked out again.
    else (still = document.activeElement?.closest<HTMLElement>("input, textarea, [contenteditable]") ?? undefined)?.style.setProperty("caret-animation", "manual");
}

function busy() {
    last = performance.now();
    still?.style.removeProperty("caret-animation");
    still = undefined;
    timer ??= setTimeout(rest, wait);
}

/** From the page's start. A key costs a note of the time: the timer set by the first one looks at it when it's due. */
export function restCaret(ms = REST_MS) {
    wait = ms;
    for (const type of ["keydown", "input", "pointerdown", "focusin"]) addEventListener(type, busy, { capture: true, passive: true });
}
