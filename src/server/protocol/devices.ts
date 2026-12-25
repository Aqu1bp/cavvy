// The browser, the simulator and the Mac's apps, as their panes show them.

/** What a person did in the pane, in the page's CSS pixels. */
export type BrowserInput =
    /** `buttons`: MouseEvent.buttons (left 1, right 2, middle 4) held after the event. */
    | { kind: "mouse"; type: "move" | "down" | "up"; x: number; y: number; button?: "left" | "middle" | "right"; buttons?: number; clickCount?: number; modifiers?: number }
    | { kind: "wheel"; x: number; y: number; deltaX: number; deltaY: number; modifiers?: number }
    | { kind: "key"; type: "down" | "up"; key: string; code: string; modifiers?: number }
    /** Text as it is (a paste, an input method's result), not keys. */
    | { kind: "text"; text: string };

/** Who drove a tab last: the agent, the person watching, or neither yet. Neither keeps the other out. */
export type BrowserOwner = "agent" | "human" | "none";

export interface BrowserTabInfo {
    id: number;
    title: string;
    url: string;
    loading: boolean;
    owner: BrowserOwner;
    canGoBack: boolean;
    canGoForward: boolean;
    crashed: boolean;
    /** The browser's own id for the tab: the desktop app shows that view of it in the pane (browser/host.ts). */
    targetId?: string;
    /** Why there's nothing to show of the page at `url`, in a line: it didn't load, or it crashed. */
    failed?: string;
    /** The last download the person started in the tab, refused (all are), counted: another is a new `id`. */
    download?: { id: number; name: string };
    /** A confirm or prompt waiting for an answer. */
    dialog?: { type: string; message: string; defaultPrompt?: string };
    /** A dropdown the person clicked in the pane: its options, which the pane lists (browser.choose picks one). */
    choice?: { id: number; label: string; options: { label: string; disabled?: boolean }[]; selected: number };
}

/**
 * Where a session's browser stands. `idle`: nothing started yet (it starts with the first page).
 * `unavailable`: there's no browser to start, and `error` says how to fix that. `crashed`: it ended unexpectedly;
 * the next page starts a new one.
 */
export interface BrowserState {
    status: "idle" | "starting" | "ready" | "unavailable" | "crashed";
    error?: string;
    tabs: BrowserTabInfo[];
    active?: number;
    /** On a server: this session's pages are open on the user's Mac (for viewers other than the lending Mac). */
    onMac?: boolean;
}

/** What the pane's address bar and tab strip can ask for. */
export type BrowserCommand = "goto" | "back" | "forward" | "reload" | "new_tab" | "switch_tab" | "close_tab";

/** Computer use on this machine: whether it can be offered (the user's own Mac), and which of macOS's permissions its helper has. */
export interface ComputerAccessState {
    available: boolean;
    control?: boolean;
    screen?: boolean;
}

export interface SimulatorDevice {
    udid: string;
    name: string;
    /** "iOS 27.0" */
    runtime: string;
    state: "booted" | "booting" | "shutting_down" | "shutdown";
    kind: "iphone" | "ipad";
}

/**
 * Where a session's simulator stands. `unavailable`: there are no simulators here (`error` says why). `off`: the
 * session has no device running. `booting`: its device is starting. `ready`: it runs, and `screen` is its size in
 * device pixels. `error`: its device runs, but Cavvy can't show or use it (`error` says why).
 */
export interface SimulatorState {
    status: "unavailable" | "off" | "booting" | "ready" | "error";
    error?: string;
    /** The session's device (also when it's off: the one the pane offers to start). */
    device?: SimulatorDevice;
    /** The devices that can be started, booted first. */
    devices: SimulatorDevice[];
    screen?: { width: number; height: number; scale: number };
    /** When the agent last did something on it (ms since the epoch). */
    agentAt?: number;
    /** What another tool has taken of its input (Cavvy's goes nowhere), until it's taken back (take_control). */
    inputCut?: SimulatorInputKind[];
    /** Another tool has taken over its input, and what it took couldn't be read. */
    inputUncertain?: boolean;
}

/** A device's own inputs: its touch screen, its hardware keyboard and its buttons. */
export type SimulatorInputKind = "touch" | "keyboard" | "buttons";

/** What a person did in the Simulator pane. A touch is at a fraction of the screen (0…1 each way); a key by KeyboardEvent.code. */
export type SimulatorInput =
    /** `tap`: down and up in one, for a window whose messages may be held up on the way. */
    | { kind: "touch"; phase: "down" | "move" | "up" | "tap"; x: number; y: number }
    | { kind: "key"; code: string; down: boolean }
    | { kind: "button"; name: "home" | "lock" }
    /** Text as it is (a paste, an input method's result), not keys. */
    | { kind: "text"; text: string };

/** What the pane can ask of its device: from its menu, and taking its input back from another tool. */
export type SimulatorCommand = "select" | "boot" | "shutdown" | "take_control";

export interface DevicesMethods {
    /** The session's browser: where it stands, with its tabs. It starts with the first page, not with this. */
    "browser.state": { params: { id: string }; result: BrowserState };
    /**
     * The window shows the session's current tab, in a pane of this size (CSS pixels; `scale`: device pixels per CSS pixel):
     * the page takes that size, and frames come as browser.frame until browser.unwatch. Another call with a new size resizes. `adapt`: they're as heavy as its
     * connection takes, and may be WebP (src/browser/pace.ts); it says in its browser.ack how long a word there and back takes, in ms.
     */
    "browser.watch": { params: { id: string; width: number; height: number; scale: number; adapt?: boolean }; result: BrowserState };
    "browser.unwatch": { params: { id: string }; result: null };
    /** The window has received this frame; decoding independently retains only the latest waiting picture. */
    "browser.ack": { params: { id: string; frameId: string; trip?: number }; result: null };
    /** What the person did in the pane; the agent is told of it (a pointer only moving isn't). */
    "browser.input": { params: { id: string; tab?: number; input: BrowserInput }; result: null };
    /** The address bar and the tab strip: the person opening or leaving a page drives the tab. */
    "browser.command": { params: { id: string; command: BrowserCommand; url?: string; tab?: number }; result: BrowserState };
    /** The person answers a confirm or prompt the page is showing. */
    "browser.dialog": { params: { id: string; accept: boolean; text?: string; tab?: number }; result: null };
    /**
     * Picks the option at `index` of the dropdown the pane lists (BrowserTabInfo.choice); without one, closes the list.
     * `list` is that list's id: a pick made in a list that's been replaced since picks nothing.
     */
    "browser.choose": { params: { id: string; index?: number; tab?: number; list?: number }; result: null };
    /**
     * What the page has the focus on to type in, once the last input has reached it: a phone opens its keyboard for it. `kind`
     * is an input's type or inputmode, absent when there's nothing to type in. `reveal` scrolls it into view.
     */
    "browser.typing": { params: { id: string; tab?: number; reveal?: boolean }; result: { kind?: string } };
    /** The pane's find bar, in a page of the headless browser: `query` ("" clears what it marked); `step` 0 searches anew, 1 and -1 go to the next and previous match. `active` counts from 1 (0: none). */
    "browser.find": { params: { id: string; query: string; step?: number; tab?: number }; result: { matches: number; active: number } };
    /**
     * Whether computer use can be offered here, and with `look` (which starts its helper) what macOS allows it.
     * `computer.ask` has macOS ask for one, and opens its page in System Settings.
     */
    "computer.access": { params: { look?: boolean }; result: ComputerAccessState };
    "computer.ask": { params: { what: "control" | "screen" }; result: null };
    /** The session's simulator: its device, whether it runs, and the devices there are (looked up again). */
    "simulator.state": { params: { id: string }; result: SimulatorState };
    /**
     * The window shows the session's simulator: its pictures come as simulator.frame until simulator.unwatch. `side`: the longest
     * side the pane draws the screen at, in device pixels, so pictures aren't larger than shown (called again when it changes). `video`: from a window across a
     * network, which can show video: it gets that where the Mac can make it. Called again, it starts afresh.
     */
    "simulator.watch": { params: { id: string; side?: number; video?: boolean }; result: SimulatorState };
    "simulator.unwatch": { params: { id: string }; result: null };
    /** The window has received this picture. */
    "simulator.ack": { params: { id: string; frameId: string }; result: null };
    /** What the person did in the pane; the agent is told of it the next time it looks. */
    "simulator.input": { params: { id: string; input: SimulatorInput }; result: null };
    /** The device menu: use another device (`select`), start the session's (`boot`, a device given picks it first), or shut it down. */
    "simulator.command": { params: { id: string; command: SimulatorCommand; udid?: string }; result: SimulatorState };
}
