"""Build the isolated background target, using the same SDK pipeline as the media-link fixture."""
import argparse
import os
from pathlib import Path
import re
import subprocess
import zipfile

parser = argparse.ArgumentParser()
parser.add_argument('--sdk', type=Path, required=True)
parser.add_argument('--output', type=Path, required=True)
args = parser.parse_args()
here = Path(__file__).resolve().parent
out = args.output.resolve(); out.mkdir(parents=True, exist_ok=True)
tools = sorted((args.sdk / 'build-tools').iterdir(), key=lambda p: tuple(int(v) for v in p.name.split('.') if v.isdigit()))[-1]
jar = max((args.sdk / 'platforms').glob('android-*/android.jar'), key=lambda p: tuple(int(v) for v in re.findall(r'\d+', p.parent.name)))
classes = out / 'classes'; classes.mkdir(exist_ok=True)
dex = out / 'dex'; dex.mkdir(exist_ok=True)
def run(*command):
    subprocess.run([str(part) for part in command], check=True, stdout=subprocess.DEVNULL)
def tool(name):
    suffix = ('.bat' if name in ('d8', 'apksigner') else '.exe') if os.name == 'nt' else ''
    return tools / (name + suffix)
run('javac', '-source', '8', '-target', '8', '-bootclasspath', jar, '-d', classes, here / 'BackgroundActivity.java')
run(tool('d8'), '--lib', jar, '--output', dex, *classes.rglob('*.class'))
unsigned = out / 'unsigned.apk'
run(tool('aapt2'), 'link', '-o', unsigned, '--manifest', here / 'AndroidManifest.xml', '-I', jar)
with zipfile.ZipFile(unsigned, 'a') as archive:
    archive.write(dex / 'classes.dex', 'classes.dex')
aligned = out / 'aligned.apk'
run(tool('zipalign'), '-f', '4', unsigned, aligned)
result = out / 'background-fixture.apk'
run(tool('apksigner'), 'sign', '--ks', Path.home() / '.android/debug.keystore', '--ks-key-alias', 'androiddebugkey', '--ks-pass', 'pass:android', '--key-pass', 'pass:android', '--out', result, aligned)
print(result)
