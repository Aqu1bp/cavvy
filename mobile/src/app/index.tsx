// Home: every machine's sessions (home/Home.tsx), or, before any machine is
// paired, the welcome that pairs the first.

import { configs } from "../state/registry";
import { useStore } from "../state/store";
import { Welcome } from "../sessions/Welcome";
import { Home } from "../home/Home";

export default function Index() {
    const known = useStore(configs, (c) => c.length);
    return known ? <Home /> : <Welcome />;
}
