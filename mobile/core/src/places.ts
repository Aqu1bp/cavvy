// What a folder on a machine is called where it stands for a project. "No project" is a folder there too
// (docs/starting-sessions.md): which one is kept on the phone, so it's never called by its name before the machine answers.

import { basename } from "../../../gui/src/lib/format";
import { NO_PROJECT } from "../../../gui/src/lib/home-project";
import { homeInspected, homeKey, isNoProject, setHomeInspected } from "../../../gui/src/state/app";
import { forgets } from "./hub";

const KEY = "phone.none.";
forgets.add((on) => localStorage.removeItem(KEY + on));

/** As machine `on` said of `cwd`: whether it stands for "No project". */
export function keepNone(on: string, cwd: string, none: boolean) {
    if (none) localStorage.setItem(KEY + on, cwd);
    else if (localStorage.getItem(KEY + on) === cwd) localStorage.removeItem(KEY + on);
}
const wasNone = (on: string | undefined, cwd: string) => on !== undefined && localStorage.getItem(KEY + on) === cwd;
/** A new session is about to be in `cwd` there: known for what it is before it's been asked about. */
export function expectNone(on: string, cwd: string) {
    const key = homeKey(cwd, on);
    if (wasNone(on, cwd) && homeInspected()?.key !== key) setHomeInspected({ key, none: true });
}
/** What the project in `cwd` on machine `on` is called. */
export const placeName = (on: string | undefined, cwd: string) => (isNoProject(cwd) || wasNone(on, cwd) ? NO_PROJECT : basename(cwd));
