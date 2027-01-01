// The bounds on suggested tasks (suggestions.ts), on their own: a window's code and the phone's read them too, without the rest.

export const SUGGEST_LIMITS = {
    title: 80,
    prompt: 4000,
    why: 200,
    /** Suggestions one turn may make. */
    perTurn: 3,
    /** Waiting for the user in one session. */
    pending: 20,
    /** Resolved ones sent with their prompt; older ones are sent without it. */
    withPrompt: 20,
    /** A claim this old whose start never said how it went (its window gone) may be claimed again: tasks.start finds the session a start made. */
    staleClaimMs: 60_000,
    /** Kept in memory (the file keeps them all). */
    kept: 100,
    /** What an agent is told of at once, of what's already suggested in its repository: the latest. */
    told: 20,
    /** How long a suggestion counts as already made for the other sessions in its repository. */
    knownMs: 30 * 24 * 3600_000,
    /** Remembered across all repositories. */
    known: 300,
};

/** The user can expand or combine agent prompts before starting a task. */
export const START_LIMITS = { title: SUGGEST_LIMITS.title, prompt: 100_000 };
