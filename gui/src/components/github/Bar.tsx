// The screen's top bar, as tall as the title bar it covers: the way back, what's shown, its tabs, and what to do with it.
import { Show, type JSX } from "solid-js";
import { ArrowLeft, X } from "lucide-solid";
import { setSettingsTab } from "../../state/ui";

export function Bar(p: { title: JSX.Element; back?: () => void; middle?: JSX.Element; children?: JSX.Element }) {
    return (
        <header class="main-head gh-bar">
            {/* No sidebar: the way back to the session is here, past the window's buttons. */}
            <button class="icon-btn gh-bar-home" title="Back to sessions" aria-label="Back to sessions" onClick={() => (p.back ?? (() => setSettingsTab(undefined)))()}><ArrowLeft size={16} /></button>
            <Show when={p.back}><button class="icon-btn gh-bar-back" title="Back (Esc)" aria-label="Back to the list" onClick={() => p.back!()}><ArrowLeft size={16} /></button></Show>
            <div class="gh-bar-title">{p.title}</div>
            <div class="gh-bar-mid">{p.middle}</div>
            <div class="gh-bar-end">{p.children}<button class="icon-btn" title="Close" aria-label="Close" onClick={() => setSettingsTab(undefined)}><X size={16} /></button></div>
        </header>
    );
}
