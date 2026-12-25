// The phone's core: what Swift calls, on `phone` (mobile/app/App/Core.swift).
//
//   phone.start()                          connects the window
//   phone.open(view, name, params)         keeps a view up to date: native.emit(view, json) each time it changes
//   phone.close(view)
//   phone.call(id, name, params)           does something: native.done(id, ok, json)
//   phone.fire / socket / answer / shown / online / tapped     what Swift was asked for, and what the phone says

import { answer, fire, online, shown, socketHeard } from "./shims";
import { tapped } from "./platform";
import { wake } from "./hub";
import { call } from "./actions";
import { closeView, openView } from "./view";
import "./views";
import { dayTurned } from "./views/sessions";
import { start } from "../../../gui/src/state/events";

const phone = {
    start,
    open: openView,
    close: closeView,
    call,
    fire,
    socket: socketHeard,
    answer,
    tapped: (id: string) => void tapped(id),
    /** Woken off the screen, to look. */
    wake,
    online() {
        online();
        wake();
    },
    shown(on: boolean) {
        shown(on);
        if (on) dayTurned(), wake();
    },
    dayTurned,
};
(globalThis as unknown as { phone: typeof phone }).phone = phone;
