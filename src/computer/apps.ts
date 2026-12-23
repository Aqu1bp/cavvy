// Which app a computer call means, and what's let through about it whatever the mode: the permission rules
// (src/permissions) go by the app, so a name is looked up before they're asked.

export interface AppIdentity {
    name: string;
    bundleId: string;
    /** Cavvy runs in it: the terminal or editor `cavvy` was started from. */
    host?: boolean;
}

/** Names looked up already, as the model wrote them: the rules read the app from here (they can't wait for a lookup). */
const known = new Map<string, AppIdentity>();
const key = (app: string) => app.trim().toLowerCase();

export function rememberApp(asked: string, app: AppIdentity) {
    known.set(key(asked), app);
}

/** The app each call was found to be for when it was checked: what the user allows, and what then runs. */
const calls = new WeakMap<object, AppIdentity>();
export const settleApp = (input: object, app: AppIdentity) => void calls.set(input, app);
export const settledApp = (input: object) => calls.get(input);

/** The app a call names, once it's been looked up. */
export function appOf(input: unknown): AppIdentity | undefined {
    const settled = typeof input === "object" && input ? calls.get(input) : undefined;
    if (settled) return settled;
    const app = (input as { app?: unknown } | undefined)?.app;
    return typeof app === "string" ? known.get(key(app)) : undefined;
}

/** macOS's own prompts, where a click gives a permission or a password. */
const SYSTEM_PROMPTS = new Set(["com.apple.SecurityAgent", "com.apple.UserNotificationCenter", "com.apple.accessibility.universalAccessAuthWarn", "com.apple.coreservices.uiagent", "com.apple.loginwindow", "com.apple.LocalAuthentication.UIAgent", "com.apple.LocalAuthenticationRemoteService"].map((s) => s.toLowerCase()));

/** Every password in them, one click from being shown: no answer to a card is meant to give that away. */
const PASSWORDS = /^(com\.apple\.(keychainaccess|passwords)$|com\.(1password|agilebits)\.|com\.bitwarden\.|com\.dashlane\.|com\.lastpass\.|com\.nordpass\.|com\.keepersecurity\.|com\.authy\.|in\.sinew\.enpass|org\.keepassx|com\.markmcguill\.strongbox|me\.proton\.pass)/i;
const PASSWORDS_NAMED = /^(keychain access|1password( \d+)?|bitwarden|keepassxc?|lastpass|dashlane|enpass|nordpass|keeper( password manager)?|strongbox|proton pass|authy( desktop)?)$|\bpasswords?\b/i;

/**
 * Why no agent uses this app, in any mode. Cavvy's own window is where the user allows what agents ask, of every
 * session: an agent that clicks there answers for them.
 */
export function neverUsed(app: AppIdentity): string | undefined {
    const id = app.bundleId.toLowerCase();
    if (id.startsWith("dev.cavvy.")) return "Agents can't use Cavvy's own window.";
    if (app.host) return `Agents can't use ${app.name}: Cavvy runs in it.`;
    if (SYSTEM_PROMPTS.has(id)) return "Agents can't answer macOS's own prompts. Ask the user to.";
    if (PASSWORDS.test(id) || PASSWORDS_NAMED.test(app.name)) return `Agents can't use password apps, ${app.name} included. Ask the user for what you need from it.`;
    return undefined;
}

const TERMINALS = /^(com\.apple\.terminal|com\.googlecode\.iterm2|dev\.warp\.|com\.mitchellh\.ghostty|net\.kovidgoyal\.kitty|(org|io)\.alacritty|com\.github\.wez\.wezterm|org\.tabby|co\.zeit\.hyper|com\.apple\.scripteditor2|com\.apple\.automator)/i;

/** Where typing runs commands: Cavvy's rules for shell commands wouldn't see them. */
export function isTerminal(app: AppIdentity): boolean {
    return TERMINALS.test(app.bundleId);
}

/** The Mac's own settings: asked about each time, with no "always". */
export function isPrivateApp(app: AppIdentity): boolean {
    return /^com\.apple\.(systempreferences|systemsettings)$/i.test(app.bundleId);
}
