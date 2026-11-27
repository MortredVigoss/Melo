import hashlib
import os
from pathlib import Path
import tempfile
from common import CONFIG, ROOT, filehash, output, read, require, run, save

HERE = Path(__file__).resolve().parent
SEEDS = ROOT/'toolchains'


def clone(source, target):
    require(source.exists() and not target.exists(), '本地构建资源缺失或目标已存在')
    # cp -c uses copy-on-write on APFS. Never hard-link writable build inputs to the installed product.
    run(['/bin/cp','-cR',source,target], timeout=1800)


def enroll(project, node):
    require(Path('/usr/bin/sandbox-exec').is_file(), '此 Mac 缺少系统沙箱')
    project,node = project.resolve(strict=True),node.resolve(strict=True)
    xcode = Path(output(['/usr/bin/xcode-select','-p']).decode().strip()).resolve()
    require((xcode/'usr/bin/xcodebuild').is_file(),'请在本机选择完整 Xcode')
    sources = {'node':node, 'include':node.parent.parent/'include',
               'npm':node.parent.parent/'lib/node_modules/npm',
               'modules':project/'node_modules','petModules':project/'desktop-pet/node_modules',
               'petAssets':(project/'desktop-pet/skins/winter/winter-animation').resolve().parent,
               'model':project/'assets/models/multilingual-e5-small'}
    for directory in (project,project/'desktop-pet'):
        expected = read(directory/'package-lock.json')['packages']
        installed = read(directory/'node_modules/.package-lock.json')['packages']
        require(bool(installed) and all(name in expected and all(data.get(k) == expected[name].get(k)
                    for k in ('version','integrity')) for name,data in installed.items()), '本机依赖与 lockfile 不匹配')
    locks = {name:filehash(project/name) for name in ('package-lock.json','desktop-pet/package-lock.json')}
    seed_id = hashlib.sha256(('|'.join(locks.values())+'|'+filehash(node)).encode()).hexdigest()
    SEEDS.mkdir(mode=0o700,parents=True,exist_ok=True)
    seed = SEEDS/seed_id
    if not seed.exists():
        with tempfile.TemporaryDirectory(dir=SEEDS) as tmp:
            dest = Path(tmp)/'seed'
            dest.mkdir()
            for name,src in sources.items():
                clone(src,dest/name)
            (dest/'bin').mkdir()
            (dest/'bin/node').symlink_to('../node')
            (dest/'bin/npm').symlink_to('../npm/bin/npm-cli.js')
            save(dest/'locks.json',locks)
            dest.rename(seed)
    cfg = read(CONFIG) if CONFIG.exists() else {}
    cfg.update(worker='local-sandbox',seed=str(seed),developer=str(xcode))
    return cfg


def command(work, seed, developer, args, builder, artifact=None):
    params = {'WORK':work,'SEED':seed,'XCODE':Path(developer).parent.parent,'BUILDER':builder,'ARTIFACT':artifact or work}
    private = Path(work)/'home'
    private.mkdir(mode=0o700,exist_ok=True)
    tmp = Path(work)/'tmp'
    tmp.mkdir(mode=0o700,exist_ok=True)
    argv = ['/usr/bin/sandbox-exec']
    for k,v in params.items():
        argv.extend(['-D',k+'='+str(Path(v).resolve())])
    argv.extend(['-f',str(HERE/'local.sb'),*args])
    env = dict(HOME=str(private),CFFIXED_USER_HOME=str(private),TMPDIR=str(tmp)+'/',
               PATH=str(Path(seed)/'bin')+':/usr/bin:/bin:/usr/sbin:/sbin', DEVELOPER_DIR=str(developer),
               MELO_BUILD_SEED=str(seed), LANG='en_US.UTF-8',CLANG_MODULE_CACHE_PATH=str(tmp/'modules'))
    return argv,env
