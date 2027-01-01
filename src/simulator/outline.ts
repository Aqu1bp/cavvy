// The simulator's screen as text: its accessibility tree (read by the helper) as an indented outline, with a ref
// like [e12] on each element the agent can tap, which stands for where it's pressed: its center, as a rule. Text read
// from the picture that the tree doesn't have (a web page's: its elements live in another process the tree doesn't reach) follows,
// as `seen` lines with refs of their own. The picture also says whether the tree is the screen's: one read as the
// screen changes, or before it has (the front app changes a second or more after the picture does), has text the
// picture hasn't got.

/** An element as the helper describes it: frame in the screen's points (x, y, width, height). */
export interface AxNode {
    role?: string;
    subrole?: string;
    label?: string;
    title?: string;
    value?: string;
    identifier?: string;
    placeholder?: string;
    frame?: number[];
    /** Where iOS presses it, when that's told (helper.swift). */
    press?: number[];
    disabled?: boolean;
    selected?: boolean;
    /** A field's selection: where it starts and how long it is (0: a caret). */
    selection?: number[];
    children?: AxNode[];
}

/** A line of text Vision read from the screen's picture, with its frame in points. */
export interface SeenLine {
    text: string;
    confidence: number;
    frame: number[];
}

export interface RefTarget {
    x: number;
    y: number;
    /** Its middle, when it's pressed elsewhere: a swipe goes across the whole of it. */
    middle?: { x: number; y: number };
    frame: [number, number, number, number];
    name: string;
    /** What it is, as one would say it: `button "Save"`. */
    what: string;
    /** A password field: what's typed in it isn't said back. */
    secure?: boolean;
    /** What it is in the tree, to find it there again (a `seen` line has none). */
    element?: { role?: string; label: string };
}

export interface Outline {
    text: string;
    refs: Map<string, RefTarget>;
    /** The labels and values of the elements shown: the text on the screen (the picture's, also joined up, for a phrase that wraps). */
    texts: string[];
    /** The last ref's number: the next outline's go on from it, so a ref is never another element's later. */
    lastRef: number;
    /** Of the tree's elements whose label is text to see (a row's, a heading's), how many the picture shows where they are. */
    agreement: { checked: number; matched: number };
}

/** The outline stops at about this many characters (as the browser's does), and says so. */
export const MAX_OUTLINE = 24_000;

/** Lines read less surely than this are mostly misreadings. */
const SEEN_CONFIDENCE = 0.5;
/** A line is the tree's own when this share of its words are in the elements it overlaps. */
const SEEN_KNOWN = 0.6;
/** The tree isn't the screen's when it has at least this many elements to check and the picture shows under this share of them. */
const AGREE_MIN = 4;
const AGREE_SHARE = 0.4;
/** A line this much inside a single line's element (at most this many lines tall) is that element's text, however it was read. */
const SEEN_INSIDE = 0.7;
const SEEN_LINE_HEIGHTS = 3;
/** A ref's text nearly the same is the same with at most this many others changed: another counter beside it. */
const REF_OTHERS_CHANGED = 1;
/** A button or field this far down the screen (a share of its height) is on a bar. */
const BAR_FROM = 0.85;
const BAR_FIELD_INSET = 16;

const ROLES: Record<string, string> = {
    AXApplication: "app",
    AXButton: "button",
    AXStaticText: "text",
    AXTextField: "textfield",
    AXSecureTextField: "securefield",
    AXTextArea: "textarea",
    AXSearchField: "searchfield",
    AXImage: "image",
    AXLink: "link",
    AXCell: "cell",
    AXCheckBox: "switch",
    AXSwitch: "switch",
    AXSlider: "slider",
    AXPopUpButton: "popup",
    AXMenuButton: "menu",
    AXTabGroup: "tabs",
    AXRadioButton: "tab",
    AXHeading: "heading",
    AXGroup: "group",
    AXScrollArea: "scroll",
    AXTable: "list",
    AXList: "list",
    AXOutline: "list",
    AXToolbar: "toolbar",
    AXProgressIndicator: "progress",
    AXIncrementor: "stepper",
    AXKeyboard: "keyboard",
    AXKey: "key",
};

/** Roles that do nothing when tapped and say nothing: their children are shown in their place. */
const STRUCTURAL = new Set(["group", "scroll", "list", "toolbar", "AXUnknown", "unknown"]);
/** Fields, whose value is what was typed: shown whole, so it can be checked. */
const EDITABLE = new Set(["textfield", "securefield", "textarea", "searchfield"]);
/** Roles whose label is usually the text they show (a button's may be an icon's name: only a wide one counts). */
const CHECKED = new Set(["text", "heading", "link", "cell", "switch", "button", "tab"]);

function roleOf(n: AxNode): string {
    const r = n.role ?? "";
    if (r === "AXButton" && /tab/i.test(n.subrole ?? "")) return "tab";
    if (n.subrole === "AXSecureTextField") return "securefield";
    return ROLES[r] ?? (r.replace(/^AX/, "").toLowerCase() || "element");
}

const clean = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

function quoted(s: string, n = 120): string {
    return JSON.stringify(s.length > n ? `${s.slice(0, n)}…` : s);
}

/**
 * The tree as an outline. `screen` is the screen's size in points: an element wholly outside it is left out, as
 * nobody could tap it, and one partly outside says so. Refs number the elements from after `firstRef`, in the order shown.
 */
export function outline(root: AxNode, screen: { width: number; height: number }, seen: SeenLine[] = [], firstRef = 0): Outline {
    const refs = new Map<string, RefTarget>();
    const lines: string[] = [];
    const texts: string[] = [];
    /** The text of each element on the screen, where it is: what the picture's lines are checked against. */
    const shown: { frame: [number, number, number, number]; words: Set<string>; button: boolean; control: boolean }[] = [];
    /** Elements showing their label as text, which the picture should have too. */
    const checks: { frame: number[]; words: string[] }[] = [];
    let size = 0;
    let cut = false;
    let seq = firstRef;
    let sheet = false;
    const add = (line: string): boolean => {
        if (size + line.length + 1 > MAX_OUTLINE) {
            cut = true;
            return false;
        }
        lines.push(line);
        size += line.length + 1;
        return true;
    };

    const visit = (n: AxNode, depth: number) => {
        if (cut) return;
        const f = n.frame && n.frame.length === 4 ? (n.frame.map((v) => Math.round(v * 10) / 10) as [number, number, number, number]) : undefined;
        const outside = f && (f[2] <= 0 || f[3] <= 0 || f[0] >= screen.width || f[1] >= screen.height || f[0] + f[2] <= 0 || f[1] + f[3] <= 0);
        const role = roleOf(n);
        const label = clean(n.label) || clean(n.title);
        const value = clean(n.value);
        const id = clean(n.identifier);
        const kids = n.children ?? [];
        // An element nobody sees takes its children with it, unless it's a container whose own frame says nothing.
        if (outside && !STRUCTURAL.has(role) && role !== "app") return;
        const placeholder = clean(n.placeholder);
        if (f && !outside && (label || value || placeholder) && role !== "app") shown.push({ frame: f, words: new Set(wordsOf(`${label} ${value} ${placeholder}`)), button: role === "button", control: role === "button" || EDITABLE.has(role) });
        if (f && !outside && label && CHECKED.has(role) && f[0] >= 0 && f[1] >= 0 && f[0] + f[2] <= screen.width && f[1] + f[3] <= screen.height && f[2] >= 40 && f[2] >= f[3] * 2.5) {
            const words = wordsOf(label).filter((w) => w.length > 1);
            if (words.some((w) => w.length > 2)) checks.push({ frame: f, words });
        }
        // A web page's alert or menu: all the tree has of it is an empty sheet over the screen.
        if (n.role === "AXSheet" && !kids.length) sheet = true;
        const silent = STRUCTURAL.has(role) && !label && !value;
        let next = depth;
        if (!silent && role !== "app") {
            let line = `${"  ".repeat(depth)}- ${role}`;
            if (label) line += ` ${quoted(label)}`;
            // An empty field's value is its placeholder.
            if (value && value !== label && value !== placeholder) line += ` value=${quoted(value, EDITABLE.has(role) ? 2000 : 80)}`;
            if (placeholder && placeholder !== label) line += ` placeholder=${quoted(placeholder, 80)}`;
            if (id && id !== label && !/^[0-9A-F-]{36}$/i.test(id)) line += ` id=${quoted(id, 60)}`;
            if (n.disabled) line += " (disabled)";
            if (n.selected) line += " (selected)";
            if (f) {
                const partly = f[0] < 0 || f[1] < 0 || f[0] + f[2] > screen.width || f[1] + f[3] > screen.height;
                // Where iOS presses it, or the center of what's on screen, so a tap lands on the element.
                const x0 = Math.max(f[0], 0);
                const y0 = Math.max(f[1], 0);
                const x1 = Math.min(f[0] + f[2], screen.width);
                const y1 = Math.min(f[1] + f[3], screen.height);
                const ref = `e${++seq}`;
                // A button over the whole screen is what's around something (a menu's "Dismiss"): its center may be the thing.
                const around = role === "button" && x1 - x0 >= screen.width * 0.9 && y1 - y0 >= screen.height * 0.9;
                const [px = -1, py = -1] = n.press ?? [];
                // Clear of its edges: an element may have moved a little by the time it's tapped (refNow).
                const press = px >= x0 + 5 && px <= x1 - 5 && py >= y0 + 5 && py <= y1 - 5;
                const middle = { x: around ? x0 + 10 : Math.round(((x0 + x1) / 2) * 10) / 10, y: around ? statusBar(screen) + 10 : Math.round(((y0 + y1) / 2) * 10) / 10 };
                refs.set(ref, {
                    ...(press && !around ? { x: px, y: py, middle } : middle),
                    frame: f,
                    name: label || value || role,
                    what: label || placeholder ? `${role} ${quoted(label || placeholder, 60)}` : role,
                    ...(role === "securefield" ? { secure: true } : {}),
                    element: { role: n.role, label },
                });
                line += ` [${ref}]`;
                if (partly) line += " (partly off screen)";
            }
            if (!add(line)) return;
            // A container off screen shows for its children; its own text isn't on the screen. An empty field shows its placeholder.
            if (!outside) texts.push(...[label, value || placeholder].filter(Boolean));
            next = depth + 1;
        }
        for (const k of kids) visit(k, next);
    };
    visit(root, 0);
    const box = dialogBox(shown, screen);
    const inPicture = seenLines(seen, shown, screen);
    // What a dialog dims isn't there to read or tap.
    const picture = box ? inPicture.filter((l) => inside(l.frame, box) >= SEEN_INSIDE) : inPicture;
    for (const l of picture) {
        if (cut) break;
        const ref = `e${++seq}`;
        if (!add(`- seen ${quoted(l.text)} [${ref}]`)) break;
        const [x, y, w, h] = l.frame;
        refs.set(ref, { x: Math.round((x + w / 2) * 10) / 10, y: Math.round((y + h / 2) * 10) / 10, frame: l.frame, name: l.text, what: quoted(l.text, 60) });
        texts.push(l.text);
    }
    // A phrase that wraps is on two lines.
    if (picture.length > 1) texts.push(picture.map((l) => l.text).join(" "));
    const read = seen.map((l) => ({ frame: l.frame, words: new Set(wordsOf(l.text)) }));
    const matched = checks.filter((c) => {
        const near = read.filter((l) => l.frame.length === 4 && overlaps(l.frame, [c.frame[0]! - 6, c.frame[1]! - 6, c.frame[2]! + 12, c.frame[3]! + 12]));
        return c.words.filter((w) => near.some((l) => l.words.has(w))).length >= c.words.length / 2;
    }).length;
    const app = clean(root.label) || clean(root.title);
    const head = app ? `Screen: ${app}` : "Screen";
    if (picture.length < inPicture.length) lines.push("(Text outside this dialog isn't listed: a screenshot shows it.)");
    else if (sheet && picture.length) lines.push("(A dialog or menu is open: text listed here may be behind it, out of reach. A screenshot shows which.)");
    const body = lines.length ? lines.join("\n") : "(nothing on the screen can be read; take a screenshot)";
    return { text: `${head}\n${body}${cut ? `\n… (the outline stops at ${MAX_OUTLINE.toLocaleString("en-US")} characters)` : ""}`, refs, texts, lastRef: seq, agreement: { checked: checks.length, matched } };
}

/**
 * What a ref stood for reads now, if it's still where it was (undefined if not). The same kind of element with the
 * same label in the tree, or for a `seen` line, the same words in the picture there. Nearly the same (a label that
 * counts, "Resend in 997"; a line read a little differently) is the same when the rest of `screen`, the refs it was
 * read with, hasn't changed, and nothing like it has: on a list that moved, "Item 6" is where "Item 5" was.
 */
export function refNow(t: RefTarget, tree: AxNode, seen: SeenLine[], screen: Iterable<RefTarget> = []): string | undefined {
    const same = there(t, tree, seen, true);
    if (same !== undefined) return same;
    const near = there(t, tree, seen, false);
    if (near === undefined) return undefined;
    const changed = [...screen].filter((o) => o !== t && !o.element === !t.element && there(o, tree, seen, true) === undefined);
    const like = (o: RefTarget) => (t.element ? numberless(o.name) === numberless(t.name) : wordsLike(t.name, o.name, alike) >= SEEN_KNOWN);
    return changed.length <= REF_OTHERS_CHANGED && !changed.some(like) ? near : undefined;
}

/** What's at a ref's place now: its very text, or (not `exact`) nearly. */
function there(t: RefTarget, tree: AxNode, seen: SeenLine[], exact: boolean): string | undefined {
    if (!t.element) {
        // A number read differently is another number; another word may be the same one misread.
        const sameWord = (w: string, k: string) => (exact && (/\p{N}/u.test(w) || /\p{N}/u.test(k)) ? w === k : alike(w, k));
        return seen.find((l) => l.frame.length === 4 && overlaps(l.frame, t.frame) && wordsLike(t.name, l.text, sameWord) >= (exact ? 1 : SEEN_KNOWN))?.text;
    }
    const { role, label } = t.element;
    const find = (n: AxNode): string | undefined => {
        const f = n.frame;
        const now = clean(n.label) || clean(n.title);
        if (n.role === role && f?.length === 4) {
            if (exact ? now === label && f.every((v, i) => Math.abs(v - t.frame[i]!) <= 2) : /\p{L}/u.test(now) && numberless(now) === numberless(label) && t.x >= f[0]! && t.x <= f[0]! + f[2]! && t.y >= f[1]! && t.y <= f[1]! + f[3]!) return now;
        }
        for (const k of n.children ?? []) {
            const found = find(k);
            if (found !== undefined) return found;
        }
        return undefined;
    };
    return find(tree);
}

const numberless = (s: string) => s.replace(/\p{N}+/gu, "#");

/** The share of `a`'s words that `b` has. */
function wordsLike(a: string, b: string, same: (w: string, k: string) => boolean): number {
    const want = wordsOf(a);
    const has = wordsOf(b);
    return want.filter((w) => has.some((k) => same(w, k))).length / want.length;
}

/** Whether the picture shows what the tree says (undefined: too little to tell, an app whose text is icons or a web page). */
export function agrees(o: Outline): boolean | undefined {
    const { checked, matched } = o.agreement;
    if (checked < AGREE_MIN) return undefined;
    return matched / checked >= AGREE_SHARE;
}

/** Words, without case or accents (Vision reads "café" as "cafe" at times). */
const wordsOf = (s: string) =>
    s
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? [];

const overlaps = (a: number[], b: number[]) => a[0]! < b[0]! + b[2]! && b[0]! < a[0]! + a[2]! && a[1]! < b[1]! + b[3]! && b[1]! < a[1]! + a[3]!;

/**
 * The picture's lines the tree doesn't have, top to bottom: read surely, on the screen, and not mostly words of the
 * elements they overlap (a button's title, read again, with an icon beside it read as a letter). The status bar (the
 * clock, the battery, a link back to the app before), which no app's tree has, is left out, and so are icons read as
 * a letter or two, and what's under a bar at the bottom of the screen (blurred by its glass, read as "NUVV LO").
 */
function seenLines(seen: SeenLine[], shown: { frame: number[]; words: Set<string>; button: boolean; control: boolean }[], screen: { width: number; height: number }): { text: string; frame: [number, number, number, number] }[] {
    const out: { text: string; frame: [number, number, number, number] }[] = [];
    // A button's frame is its piece of glass; a field's (Safari's address, shrunk) is only the text on it.
    const bar = Math.min(screen.height, ...shown.filter((e) => e.control && e.frame[1]! >= screen.height * BAR_FROM).map((e) => e.frame[1]! - (e.button ? 0 : BAR_FIELD_INSET)));
    for (const l of seen) {
        const text = clean(l.text);
        const f = l.frame.map((v) => Math.round(v * 10) / 10) as [number, number, number, number];
        if (!text || f.length !== 4 || l.confidence < SEEN_CONFIDENCE) continue;
        if (f[0] >= screen.width || f[1] >= screen.height || f[0] + f[2] <= 0 || f[1] + f[3] <= 0) continue;
        if (f[1] + f[3] / 2 < statusBar(screen) || f[1] + f[3] / 2 >= bar) continue;
        if ((text.match(/[\p{L}\p{N}]/gu) ?? []).length < 2) continue;
        // An icon beside the text reads as a letter: only longer words count, unless there are none.
        const all = wordsOf(text);
        const words = all.some((w) => w.length > 1) ? all.filter((w) => w.length > 1) : all;
        if (!words.length) continue;
        const near = shown.filter((e) => overlaps(e.frame, f));
        const known = words.filter((w) => near.some((e) => [...e.words].some((k) => alike(w, k)))).length;
        if (known / words.length >= SEEN_KNOWN) continue;
        if (near.some((e) => e.frame[3]! <= f[3] * SEEN_LINE_HEIGHTS && inside(f, e.frame) >= SEEN_INSIDE)) continue;
        out.push({ text, frame: f });
    }
    // Reading order: in rows (a line whose top is within half a line of the row's first joins it), left to right.
    out.sort((a, b) => a.frame[1] - b.frame[1]);
    const rows: (typeof out)[] = [];
    for (const l of out) {
        const row = rows[rows.length - 1];
        if (row && l.frame[1] - row[0]!.frame[1] < row[0]!.frame[3] / 2) row.push(l);
        else rows.push([l]);
    }
    return rows.flatMap((row) => row.sort((a, b) => a.frame[0] - b.frame[0]));
}

/** How much of `a` is inside `b`, from 0 to 1. */
function inside(a: number[], b: number[]): number {
    const w = Math.min(a[0]! + a[2]!, b[0]! + b[2]!) - Math.max(a[0]!, b[0]!);
    const h = Math.min(a[1]! + a[3]!, b[1]! + b[3]!) - Math.max(a[1]!, b[1]!);
    return w <= 0 || h <= 0 ? 0 : (w * h) / (a[2]! * a[3]!);
}

/** The same word, or one read wrong: "stanuby" for "standby" (a short word has to be exact). */
function alike(a: string, b: string): boolean {
    if (a === b) return true;
    const most = Math.floor(Math.min(a.length, b.length) / 2.5);
    if (!most || Math.abs(a.length - b.length) > most) return false;
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const next: number[] = [i];
        for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
        row = next;
    }
    return row[b.length]! <= most;
}

/**
 * Where a dialog is, when the tree is one: an alert hides the rest of the screen from the tree, leaving a few elements
 * with a button in the middle of it. A web page's tree has its toolbars at the screen's edges.
 */
function dialogBox(shown: { frame: number[]; button: boolean }[], screen: { width: number; height: number }): number[] | undefined {
    if (!shown.some((e) => e.button)) return undefined;
    const left = Math.min(...shown.map((e) => e.frame[0]!));
    const top = Math.min(...shown.map((e) => e.frame[1]!));
    const right = Math.max(...shown.map((e) => e.frame[0]! + e.frame[2]!));
    const bottom = Math.max(...shown.map((e) => e.frame[1]! + e.frame[3]!));
    if (left < 24 || right > screen.width - 24 || top < screen.height * 0.2 || bottom > screen.height * 0.8) return undefined;
    return [left - 16, top - 16, right - left + 32, bottom - top + 32];
}

/** How far down the status bar reaches, in points: a tall iPhone's is beside its camera; an iPad's or a short iPhone's is a thin strip. */
const statusBar = (screen: { width: number; height: number }) => (screen.height / screen.width > 2 ? 60 : 24);
