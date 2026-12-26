# Used after building and installing the same iPhone binary. Redirect only the synthetic server.
from pathlib import Path
from shutil import copyfile
root=Path(__file__).resolve().parent.parent
prev=root/'earlier'
for sub in ['node_modules','gui/node_modules']:
    (prev/sub).symlink_to(root/sub, target_is_directory=True)
server=prev/'src/server/server.ts'
s=server.read_text()
assert 'resumeWindow' not in s
for a,b in [('const name = machineName();','const name = async () => process.env.CAVVY_SIMULATOR_EMPTY === "yes" ? "Cabin" : "Demo";'),('port: () => port,','port: () => Number(process.env.CAVVY_SIMULATOR_PROXY) || port,')]:
    assert s.count(a)==1
    s=s.replace(a,b)
server.write_text(s)
copyfile(root/'scripts/gui-demo.ts',prev/'scripts/gui-demo.ts')
driver=root/'scripts/phone-return.ts'
s=driver.read_text()
assert 'from "./demo-server";' in s
driver.write_text(s.replace('from "./demo-server";','from "../earlier/scripts/demo-server";'))
