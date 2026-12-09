"""Package the shared extension source as an unpacked Chrome folder plus a store-ready zip. Standard library only."""
from pathlib import Path
import json
import shutil
import subprocess
import sys
import zipfile

root = Path(__file__).resolve().parents[1]
ext = root / 'extension'
subprocess.run([sys.executable, str(root / 'scripts/build-ui.py')], check=True)

manifest = json.loads((ext / 'manifest.json').read_text())
manifest.update(json.loads((root / 'chrome/manifest.overrides.json').read_text()))
version = manifest['version']

out = root / 'build/chrome/speedduck'
if out.exists():
    shutil.rmtree(out)
(out / 'icons').mkdir(parents=True)

# Only files the Chrome build actually loads: no template, raw CSS, 1024px or original artwork.
files = ['background.js', 'content.js', 'page.js', 'popup.js', 'popup.html', 'icons/duck.png']
files += [manifest['icons'][size] for size in manifest['icons']]
files += [manifest['action']['default_icon'][size] for size in manifest['action']['default_icon']]
for name in sorted(set(files)):
    shutil.copy2(ext / name, out / name)
(out / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')

archive = root / f'build/speedduck-chrome-{version}.zip'
archive.unlink(missing_ok=True)
with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED) as z:
    for path in sorted(out.rglob('*')):
        if path.is_file():
            z.write(path, path.relative_to(out))
print(f'Chrome build: {out.relative_to(root)} and {archive.relative_to(root)}')
