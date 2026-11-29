// A compare run's mark (the sidebar's group of one prompt's sessions): one prompt going out to several models.
// Drawn as the app's other icons are (a 24 grid, a 2px round stroke, the text's colour), with the prompt and the models as dots.

export function CompareIcon(p: { size?: number; class?: string }) {
    return (
        <svg class={p.class} width={p.size ?? 14} height={p.size ?? 14} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M5 12h12" />
            <path d="M5 12c6 0 5.5-7 12-7" />
            <path d="M5 12c6 0 5.5 7 12 7" />
            <circle cx="4.5" cy="12" r="2.5" fill="currentColor" stroke="none" />
            <circle cx="19.5" cy="5" r="2.5" fill="currentColor" stroke="none" />
            <circle cx="19.5" cy="12" r="2.5" fill="currentColor" stroke="none" />
            <circle cx="19.5" cy="19" r="2.5" fill="currentColor" stroke="none" />
        </svg>
    );
}
