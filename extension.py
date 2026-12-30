"""Packs extension/ into docs/passband-clean-microphone.zip for the website. With --check, only confirms that they match."""
import os, sys, zipfile
out = 'docs/passband-clean-microphone.zip'
files = {f: open('extension/' + f, 'rb').read() for f in sorted(os.listdir('extension'))}
if '--check' in sys.argv:
    with zipfile.ZipFile(out) as z: same = {n: z.read(n) for n in z.namelist()} == files
    sys.exit(None if same else out + ' is out of date: run python3 extension.py')
with zipfile.ZipFile(out, 'w') as z:
    for name, data in files.items():
        i = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0)); i.compress_type = zipfile.ZIP_DEFLATED; i.external_attr = 0o644 << 16; z.writestr(i, data)
