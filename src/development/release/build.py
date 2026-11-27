import datetime
import os
from pathlib import Path, PurePosixPath
import shutil
import tarfile
import tempfile
import plistlib
from common import ROOT, output, plist, read, require, run, save, seal

HERE = Path(__file__).resolve().parent


def extract(archive, root):
    # Accept regular app files and internal links only. Create links last.
    links, seen, total = [], set(), 0
    with tarfile.open(archive, 'r|gz') as stream:
        for item in stream:
            rel = PurePosixPath(item.name)
            require(rel.parts and rel.parts[0] == 'Melo.app' and '..' not in rel.parts
                    and str(rel).casefold() not in seen and len(seen) < 400000, '无效的构建包路径')
            seen.add(str(rel).casefold())
            dest = root/rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            if item.isdir():
                dest.mkdir(exist_ok=True)
            elif item.issym():
                link = (dest.parent/item.linkname).resolve()
                require(not Path(item.linkname).is_absolute() and root/'Melo.app' in link.parents, '包内链接指向了外部')
                links.append((dest,item.linkname))
            else:
                total += item.size
                require(item.isfile() and 0 <= item.size <= 2**31 and total <= 12*2**30, '构建包类型或大小异常')
                if item.size > 4*2**20 or len(seen) % 512 == 0:
                    require(shutil.disk_usage(root).free > item.size + 2*2**30, '解包空间不足')
                with dest.open('xb') as file:
                    shutil.copyfileobj(stream.extractfile(item), file)
                dest.chmod(item.mode & 0o755)
    for dest, target in links:
        dest.symlink_to(target)
    for dest, _ in links:
        require(root/'Melo.app' in dest.resolve(strict=True).parents, '构建包包含无效链接')


def phone_identity(app, udid):
    output(['/usr/bin/codesign','--verify','--strict','--deep',app])
    ent = plistlib.loads(output(['/usr/bin/codesign','-d','--entitlements',':-',app]))
    profile = plistlib.loads(output(['/usr/bin/security','cms','-D','-i',app/'embedded.mobileprovision']))
    bundle = plist(app/'Info.plist')['CFBundleIdentifier']
    team = ent['com.apple.developer.team-identifier']
    groups = ent['keychain-access-groups']
    require(ent['application-identifier'].endswith('.'+bundle) and groups and team in profile['TeamIdentifier']
            and profile['ExpirationDate'] > datetime.datetime.utcnow()
            and udid.lower() in [x.lower() for x in profile['ProvisionedDevices']], '原开发签名、设备或有效期不匹配')
    return bundle, ent, profile


def next_build(*versions):
    parts = [[int(i) for i in s.split('.')] for s in versions]
    require(all(1 <= len(v) <= 3 and 0 < v[0] < 10000 and all(0 <= n < 100 for n in v[1:]) for v in parts),
            '原 iPhone 构建号超出可递增范围')
    value = 1 + max(sum(n * (100 ** (2-i)) for i,n in enumerate(v)) for v in parts)
    require(value < 100000000,'构建号已达上限')
    return '%d.%d.%d' % (value//10000,value//100%100,value%100)


def sandbox_run(args, env, cwd, inp, out, timeout=5400):
    import resource, signal, subprocess
    def limits():
        resource.setrlimit(resource.RLIMIT_FSIZE,(8*2**30,8*2**30))
    with subprocess.Popen(args,env=env,cwd=cwd,stdin=inp,stdout=out,start_new_session=True,preexec_fn=limits) as child:
        try:
            require(child.wait(timeout=timeout) == 0,'隔离构建失败，详见 helper.log')
        finally:
            try:
                os.killpg(child.pid,signal.SIGKILL)
            except ProcessLookupError:
                pass


def prepare(folder, req, cfg, stage):
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        tmp = Path(tmp)
        git = ['/usr/bin/git','--git-dir='+req['gitDir']]
        rev = req['head']
        require(output(git+['rev-parse',rev+'^{tree}']).decode().strip() == req['tree'], '候选版本已变化')
        source = tmp/'src.tar'
        run(git+['archive','--format=tar','--output='+str(source),rev], timeout=600)
        archive = tmp/'artifact.tgz'
        stage('building')
        # Unique iOS build for device-side reconciliation. Apple compares up to three numeric components.
        build = '1'
        if req['target'] == 'iphone':
            from phone import installed
            prior = installed(req['device'], cfg['iphoneBundle'])
            counter = ROOT/'phones'/(req['device']+'-build.json')
            build = next_build(prior['bundleVersion'],read(counter) if counter.exists() else '1')
            save(counter,build)
        from local_build import command
        scratch = tmp/'workspace'
        scratch.mkdir()
        script = HERE/'builder.py'
        args, env = command(scratch,cfg['seed'],cfg['developer'],['/usr/bin/python3','-I',str(script),
                            req['target'],rev,build],script)
        with source.open('rb') as inp, archive.open('xb') as out:
            sandbox_run(args, env, scratch, inp, out)
        require(0 < archive.stat().st_size <= 8*2**30, '构建产物过大或为空')
        extract(archive,tmp)
        stage('signing')
        app = tmp/'Melo.app'
        if req['target'] == 'mac':
            old = Path(req['macApp'])
            output(['/usr/bin/codesign','--verify','--strict','--deep',old], timeout=300)
            package = app/'Contents/Info.plist'
            info = plist(package)
            require(info['CFBundleIdentifier'] == 'com.melo.desktop' and info.get('MeloReleaseRevision') == rev
                    and (app/'Contents/Resources/runtime/src/server.js').is_file(), 'Mac 产物与候选不匹配')
            # Trusted controller requests a narrow preflight on the packaged runtime, still in Seatbelt.
            # No boot of the daily app, user profile or access to the original account is needed here.
            runtime = app/'Contents/Resources/runtime'
            import subprocess
            data = "const fs=require('node:fs');require('./build/Release/dirfd_ops.node');require.resolve('three');if(!fs.statSync('desktop-ui/index.html').size)process.exit(1)"
            args, env = command(scratch,cfg['seed'],cfg['developer'],[str(runtime/'node'),'-e',data],script,artifact=app)
            # Grant read-only access to extracted app bytes. WORK stays the disposable scratch directory.
            sandbox_run(args,env,runtime,subprocess.DEVNULL,subprocess.DEVNULL,timeout=120)
            info['MeloDataHome'] = req['home']
            package.write_bytes(plistlib.dumps(info))
            run(['/usr/bin/codesign','--force','--sign',cfg.get('macIdentity','-'),app], timeout=300)
            import subprocess
            describe = lambda path: subprocess.check_output(['/usr/bin/codesign','-dv','--verbose=4',path],stderr=subprocess.STDOUT).splitlines()
            old_team = [row for row in describe(old) if row.startswith(b'TeamIdentifier=')]
            require(old_team and old_team == [row for row in describe(app) if row.startswith(b'TeamIdentifier=')], 'Mac 签名团队变化')
        else:
            # Use only entitlements and profile of the enrolled, known-good signed app.
            from phone import baseline
            original = baseline(cfg,req['device'])
            bundle, ent, profile = phone_identity(original,req['device'])
            info = plist(app/'Info.plist')
            require(bundle == cfg['iphoneBundle'] == info['CFBundleIdentifier'] and info['CFBundleVersion'] == build,
                    '手机构建版本或 Bundle ID 不符')
            require(not any(app.rglob('*.appex')) and not any(app.rglob('*.framework')) and not any(app.rglob('*.dylib')),
                    '发现单独签名的组件，需扩展签名清单')
            shutil.copy2(original/'embedded.mobileprovision', app/'embedded.mobileprovision')
            entfile = tmp/'entitlements.plist'
            entfile.write_bytes(plistlib.dumps(ent))
            run(['/usr/bin/codesign','--force','--sign',cfg['iphoneIdentity'],'--entitlements',entfile,app], timeout=300)
            require(phone_identity(app,req['device'])[:2] == (bundle,ent),'签名能力或钥匙串访问组发生变化')
        output(['/usr/bin/codesign','--verify','--strict','--deep',app], timeout=300)
        digest = seal(app)
        shelf = folder/'artifacts'/digest
        shelf.mkdir(parents=True,exist_ok=True)
        if not (shelf/'Melo.app').exists():
            app.rename(shelf/'Melo.app')
        require(seal(shelf/'Melo.app') == digest,'构建产物遭到修改')
        return digest
