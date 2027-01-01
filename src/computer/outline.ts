// A window's accessibility tree as text the model reads: a line per element, indented by what it's in.

/** An element as the helper describes it (helper.swift, read). */
export interface OutlineNode {
    ref: string;
    role: string;
    sub?: string;
    depth: number;
    label?: string;
    value?: string;
    /** How long the value is, when it's cut. */
    length?: number;
    disabled?: boolean;
    focused?: boolean;
    selected?: boolean;
    expanded?: boolean;
    secure?: boolean;
    /** A password field with something in it. What, or how long it is, isn't said. */
    filled?: boolean;
    /** One that looks empty in a browser that keeps a password it filled in to itself, until the page is clicked. */
    unsure?: boolean;
    /** A page's button that opens a menu the page draws itself, and not a dropdown to select in. */
    opens?: boolean;
}

const ROLES: Record<string, string> = {
    AXStaticText: "text",
    AXTextField: "text field",
    AXTextArea: "text area",
    AXComboBox: "combo box",
    AXCheckBox: "checkbox",
    AXRadioButton: "radio button",
    AXPopUpButton: "dropdown",
    AXMenuButton: "menu button",
    AXMenuItem: "menu item",
    AXTabGroup: "tabs",
    AXDisclosureTriangle: "disclosure",
    AXIncrementor: "stepper",
    AXProgressIndicator: "progress",
    AXWebArea: "page",
};

/** AXSplitGroup → split group. */
const roleName = (n: Pick<OutlineNode, "role" | "sub" | "opens">): string => {
    if (n.opens) return "menu button";
    if (n.sub === "AXSearchField") return "search field";
    if (n.sub === "AXSecureTextField") return "password field";
    if (n.sub === "AXSwitch" || n.sub === "AXToggle") return "switch";
    if (n.sub === "AXTabButton") return "tab";
    return ROLES[n.role] ?? n.role.replace(/^AX/, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
};

/** What it's called where the user or the model is told of it: button "Save". */
export function nodeName(n: Pick<OutlineNode, "role" | "sub" | "label" | "opens">): string {
    const label = n.label?.replace(/\s+/g, " ").trim();
    return `${roleName(n)}${label ? ` ${JSON.stringify(label.length > 80 ? `${label.slice(0, 80)}…` : label)}` : ""}`;
}

/** The window's own buttons, besides Close, are the user's: they move their windows about. */
const WINDOW_BUTTONS = new Set(["AXMinimizeButton", "AXFullScreenButton", "AXZoomButton"]);
const OPENS = new Set(["AXDisclosureTriangle", "AXOutlineRow", "AXMenuButton"]);
const ON_OFF = new Set(["AXCheckBox", "AXRadioButton"]);

function line(n: OutlineNode): string {
    const quoted = (s: string) => JSON.stringify(s.replace(/\r\n?/g, "\n"));
    const name = n.sub === "AXCloseButton" ? 'button "Close window"' : `${roleName(n)}${n.label ? ` ${quoted(n.label)}` : ""}`;
    const state: string[] = [];
    let value = "";
    if (ON_OFF.has(n.role)) state.push(n.value === "1" ? "on" : n.value === "2" ? "mixed" : "off");
    else if (n.value !== undefined && n.value !== n.label) value = ` = ${quoted(n.value)}${n.length ? `… (${n.length} characters)` : ""}`;
    if (n.filled) state.push("filled in");
    if (n.unsure) state.push("looks empty: a password the browser saved shows once it's clicked");
    if (n.focused) state.push("focused");
    if (n.selected) state.push("selected");
    // Chromium says "not expanded" of everything: closed is said of what opens.
    if (n.expanded || (n.expanded === false && OPENS.has(n.sub ?? n.role))) state.push(n.expanded ? "open" : "closed");
    if (n.disabled) state.push("disabled");
    return `${"  ".repeat(n.depth)}- ${name}${value} [${n.ref}]${state.length ? ` (${state.join(", ")})` : ""}`;
}

/** Longest outline given at once. */
export const OUTLINE_MAX = 24_000;

export function outlineText(nodes: OutlineNode[]): { text: string; left: number } {
    const shown = nodes.filter((n) => !WINDOW_BUTTONS.has(n.sub ?? "") && !(n.role === "AXButton" && !n.label && !n.sub && !n.value));
    const lines: string[] = [];
    let size = 0;
    for (const n of shown) {
        const l = line(n);
        if (size + l.length > OUTLINE_MAX) break;
        lines.push(l);
        size += l.length + 1;
    }
    return { text: lines.join("\n"), left: shown.length - lines.length };
}
