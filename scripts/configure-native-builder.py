#!/usr/bin/python3
"""Enroll local Xcode and an APFS copy of public build inputs. Does not build or deploy Melo."""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import sys
import tempfile
p = argparse.ArgumentParser()
p.add_argument('--project',type=Path,required=True,help='Trusted prepared Melo checkout')
p.add_argument('--node',type=Path,default=shutil.which('node'))
p.add_argument('--original-iphone-app',type=Path,help='Previously installed signed iPhone bundle')
p.add_argument('--mac-identity',help='Mac signing identity, when the currently installed app uses one')
a = p.parse_args()
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src/development/release'))
from common import CONFIG, ROOT, copy_tree, filehash, output, plist, require, run, save, seal
from local_build import enroll
os.umask(0o077)
cfg = enroll(a.project,a.node)
if a.original_iphone_app:
    app = a.original_iphone_app.resolve(strict=True)
    output(['/usr/bin/codesign','--verify','--deep','--strict',app])
    with tempfile.TemporaryDirectory() as tmp:
        run(['/usr/bin/codesign','-d','--extract-certificates',app],cwd=tmp)
        fingerprint = hashlib.sha1((Path(tmp)/'codesign0').read_bytes()).hexdigest().upper()
    original = ROOT/'previous'/seal(app)/'Melo.app'
    original.parent.mkdir(parents=True,exist_ok=True)
    if not original.exists():
        with tempfile.TemporaryDirectory(dir=original.parent) as tmp:
            frozen = Path(tmp)/'Melo.app'
            copy_tree(app,frozen)
            require(seal(frozen) == seal(app),'原签名包未完整冻结')
            frozen.rename(original)
    cfg.update(iphoneOriginal=str(original),iphoneBundle=plist(app/'Info.plist')['CFBundleIdentifier'],iphoneIdentity=fingerprint)
if a.mac_identity:
    cfg['macIdentity'] = a.mac_identity
# A self-update cannot silently replace the publisher used for the next job.
source = Path(__file__).resolve().parents[1]/'src/development/release'
files = [p for p in source.iterdir() if p.is_file() and p.suffix in ('.py','.sb','.command')]
engine_hashes = {p.name:filehash(p) for p in files}
engine_id = hashlib.sha256(''.join(k+v for k,v in sorted(engine_hashes.items())).encode()).hexdigest()
engine = ROOT/'engines'/engine_id
engine.parent.mkdir(exist_ok=True)
if not engine.exists():
    with tempfile.TemporaryDirectory(dir=engine.parent) as tmp:
        stage = Path(tmp)/'engine'
        stage.mkdir()
        for file in files:
            shutil.copy2(file,stage/file.name)
        stage.rename(engine)
require(all(filehash(engine/k) == v for k,v in engine_hashes.items()),'独立发布助手校验失败')
cfg.update(engine=str(engine),engineHashes=engine_hashes)
save(CONFIG,cfg)
print('已登记本机 Xcode、固定依赖与原生发布配置。')
