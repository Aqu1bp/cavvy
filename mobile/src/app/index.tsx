// Home: Sessions, Machines and Settings as tabs (home/TabsHome.tsx), or, before
// any machine is paired, the welcome that pairs the first.

import { configs } from "../state/registry";
import { useStore } from "../state/store";
import { Welcome } from "../sessions/Welcome";
import { TabsHome } from "../home/TabsHome";

export default function Home() {
    const known = useStore(configs, (c) => c.length);
    return known ? <TabsHome /> : <Welcome />;
}
