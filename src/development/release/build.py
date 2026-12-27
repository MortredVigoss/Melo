import contextlib
import re
import subprocess
import datetime
import os
from pathlib import Path, PurePosixPath
import shutil
import tarfile
import tempfile
import plistlib
from common import ROOT, filehash, lock, output, plist, read, require, run, save, seal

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


def read_profile(path):
    return plistlib.loads(output(['/usr/bin/security','cms','-D','-i', path]))


def utc_time(value):
    require(isinstance(value, datetime.datetime), '描述文件时间无效')
    if value.tzinfo is None:
        return value.replace(tzinfo=datetime.timezone.utc)
    return value.astimezone(datetime.timezone.utc)


def profile_identity(profile, bundle, ent, device):
    team = ent.get('com.apple.developer.team-identifier')
    ident = ent.get('application-identifier')
    # A target without a separate access-group entitlement uses its own
    # application identifier. Never synthesize a new group on re-signing.
    require(team and ident and ident.endswith('.'+bundle)
            and team in profile.get('TeamIdentifier', [])
            and profile.get('Entitlements',{}).get('application-identifier') == ident
            and device and device.lower() in [x.lower() for x in profile.get('ProvisionedDevices',[])],
            '描述文件与应用、团队或设备不匹配')
    if profile.get('LocalProvision'):
        require(ident == team+'.'+bundle and profile['Entitlements'].get('get-task-allow') is True,
                '个人团队开发权限不匹配')


def phone_identity(app, udid, *, previous=False):
    output(['/usr/bin/codesign','--verify','--strict','--deep',app])
    ent = plistlib.loads(output(['/usr/bin/codesign','-d','--entitlements',':-',app]))
    profile = read_profile(app/'embedded.mobileprovision')
    bundle = plist(app/'Info.plist')['CFBundleIdentifier']
    profile_identity(profile,bundle,ent,udid)
    with tempfile.TemporaryDirectory() as location:
        run(['/usr/bin/codesign','-d','--extract-certificates',app],cwd=location,
            stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
        require((Path(location)/'codesign0').read_bytes() in profile.get('DeveloperCertificates',[]),
                '实际签名证书不在描述文件允许列表中')
    # A previous release remains a source of identity even when it can no
    # longer be installed. A rollback must pass the ordinary validity check.
    if not previous:
        require(utc_time(profile.get('ExpirationDate')) > datetime.datetime.now(datetime.timezone.utc),
                '开发签名已过期')
    return bundle, ent, profile


MIN_REMAINING = datetime.timedelta(days=6, hours=23)


def require_renewal(new, previous, started, now=None):
    now = now or datetime.datetime.now(datetime.timezone.utc)
    expires = utc_time(new.get('ExpirationDate'))
    issued = utc_time(new.get('CreationDate'))
    require(issued <= now < expires, '构建未包含有效的开发描述文件')
    if previous.get('LocalProvision') or new.get('LocalProvision'):
        require(new.get('LocalProvision') is True and new.get('TimeToLive') == 7, '未获得个人团队七天描述文件')
        require(new.get('UUID') and str(new['UUID']).lower() != str(previous.get('UUID','')).lower()
                and issued >= utc_time(started) and (not previous or
                    (issued > utc_time(previous.get('CreationDate')) and expires > utc_time(previous.get('ExpirationDate')))),
                'Apple 未签发本次的新描述文件，已停止安装')
        require(expires-now >= MIN_REMAINING, '新描述文件剩余不足 6 天 23 小时，请重新准备，已停止安装')
    return {'issued': issued.isoformat(), 'expires': expires.isoformat()}


def check_signed_update(app, original, device, started):
    bundle, ent, prior = phone_identity(original, device, previous=True)
    new_bundle, new_ent, profile = phone_identity(app, device)
    require((new_bundle,new_ent)==(bundle,ent), '应用标识、团队、权限或钥匙串访问组变化')
    return require_renewal(profile,prior,started)


def profile_caches():
    library = Path.home()/'Library'
    return [library/'Developer/Xcode/UserData/Provisioning Profiles',
            library/'MobileDevice/Provisioning Profiles']


def same_personal_app(profile, bundle, team):
    return (profile.get('LocalProvision') is True and profile.get('TeamIdentifier') == [team]
            and profile.get('Entitlements',{}).get('application-identifier') == team+'.'+bundle)


@contextlib.contextmanager
def renew_profiles(bundle, team, *, caches=None, archive=None):
    """Temporarily put aside only target-specific local profiles; never revoke."""
    require(re.fullmatch(r'[A-Za-z0-9.-]+', bundle) and re.fullmatch(r'[A-Za-z0-9]+', team), '签名身份无效')
    caches = profile_caches() if caches is None else caches
    archive = ROOT/'profile-backups' if archive is None else archive
    archive.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(archive.resolve()==archive and not archive.stat().st_mode & 0o077, '续签备份目录权限不正确')
    with lock(archive/'renew.lock'):
        backup = Path(tempfile.mkdtemp(prefix='renew-',dir=archive))
        held = []
        try:
            for idx, folder in enumerate(caches):
                if not folder.exists():
                    continue
                require(folder.resolve()==folder, '描述文件目录是链接，已停止')
                for path in folder.glob('*.mobileprovision'):
                    if path.is_symlink() or not path.is_file():
                        continue
                    try:
                        matched = same_personal_app(read_profile(path),bundle,team)
                    except (subprocess.CalledProcessError, plistlib.InvalidFileException):
                        continue
                    if not matched:
                        continue
                    dest = backup/(str(idx)+'-'+path.name)
                    shutil.copy2(path,dest)
                    require(filehash(dest)==filehash(path), '原描述文件备份校验失败')
                    # Keep the verified copy even on success. The cache entry
                    # is moved, never unlinked or rewritten in place.
                    saved = backup/('held-'+dest.name)
                    held.append((path,saved,dest))
                    path.rename(saved)
            yield datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
        finally:
            # Restore every original. If Xcode created a different file at
            # this path, leave it alone and keep the prior copy in backup.
            failed = False
            for path,saved,dest in held:
                if saved.exists() and not os.path.lexists(path):
                    try:
                        os.link(saved,path)
                        require(filehash(path)==filehash(dest),'描述文件缓存恢复校验失败')
                    except (OSError,ValueError):
                        failed = True
            require(not failed, '原描述文件缓存恢复失败，备份已保留，停止安装')


def managed_build(project, derived, bundle, team, build=None, *, developer=None):
    """Use only a trusted, local project; never pass an RSI candidate here."""
    import sys
    require(sys.platform == 'darwin', '请在 Mac 上续签')
    args = ['/usr/bin/xcodebuild','-project',project,'-scheme','Melo','-configuration','Release',
            '-destination','generic/platform=iOS','-derivedDataPath',derived,'-allowProvisioningUpdates',
            'CODE_SIGN_STYLE=Automatic','DEVELOPMENT_TEAM='+team]
    if build is not None:
        args.append('CURRENT_PROJECT_VERSION='+str(build))
    env = {'HOME':str(Path.home()), 'PATH':'/usr/bin:/bin:/usr/sbin:/sbin','LANG':'en_US.UTF-8'}
    if developer:
        env['DEVELOPER_DIR'] = str(developer)
    with renew_profiles(bundle,team) as started:
        run(args+['build'], cwd=project.parent, env=env, timeout=1800)
    return started


def signing_project(root, bundle, team):
    """Create an inert, controller-owned iOS target for Xcode provisioning.
    No candidate paths, build phases, source, environment or dependencies.
    """
    require(re.fullmatch(r'[A-Za-z0-9.-]+',bundle) and re.fullmatch(r'[A-Za-z0-9]+',team),
            '签名身份无效')
    project = root/'Melo.xcodeproj'
    project.mkdir()
    (root/'main.c').write_text('int main(void) { return 0; }\n')
    objects = {}
    def obj(kind, **values):
        key = '%024X' % (len(objects)+1)
        objects[key] = dict(isa=kind, **values)
        return key
    def settings(**values):
        conf = obj('XCBuildConfiguration', name='Release', buildSettings=values)
        return obj('XCConfigurationList', buildConfigurations=[conf],
                   defaultConfigurationIsVisible='0', defaultConfigurationName='Release')
    src = obj('PBXFileReference',path='main.c',lastKnownFileType='sourcecode.c.c',sourceTree='<group>')
    product = obj('PBXFileReference',path='Melo.app',explicitFileType='wrapper.application',sourceTree='BUILT_PRODUCTS_DIR')
    group = obj('PBXGroup',children=[product],name='Products',sourceTree='<group>')
    main = obj('PBXGroup',children=[src,group],sourceTree='<group>')
    phase = obj('PBXSourcesBuildPhase',buildActionMask='2147483647',runOnlyForDeploymentPostprocessing='0',
                files=[obj('PBXBuildFile',fileRef=src)])
    target = obj('PBXNativeTarget',name='Melo',productName='Melo',productReference=product,
                 productType='com.apple.product-type.application', buildRules=[],dependencies=[],buildPhases=[phase],
                 buildConfigurationList=settings(PRODUCT_BUNDLE_IDENTIFIER=bundle,PRODUCT_NAME='Melo',
                    CODE_SIGN_STYLE='Automatic',DEVELOPMENT_TEAM=team,GENERATE_INFOPLIST_FILE='YES',
                    CURRENT_PROJECT_VERSION='1',MARKETING_VERSION='1.0',TARGETED_DEVICE_FAMILY='1'))
    project_ref = obj('PBXProject',attributes={},mainGroup=main,productRefGroup=group,targets=[target],
                      developmentRegion='en',knownRegions=['en'],compatibilityVersion='Xcode 14.0',
                      projectDirPath='',projectRoot='',buildConfigurationList=settings(SDKROOT='iphoneos',
                         IPHONEOS_DEPLOYMENT_TARGET='17.0',ENABLE_USER_SCRIPT_SANDBOXING='YES'))
    (project/'project.pbxproj').write_bytes(plistlib.dumps(dict(archiveVersion='1',classes={},objectVersion='56',
                                                   objects=objects,rootObject=project_ref)))
    return project


def sign_candidate(app, original, cfg, device, work):
    bundle, ent, prior = phone_identity(original,device,previous=True)
    source = original
    started = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
    if prior.get('LocalProvision'):
        # Only a controller-owned project can use Xcode's account. The reviewed
        # candidate stays unsigned and isolated until we have the fresh profile.
        team = ent['com.apple.developer.team-identifier']
        with tempfile.TemporaryDirectory(prefix='MeloProfile-') as temporary:
            root = Path(temporary)
            project = signing_project(root,bundle,team)
            started = managed_build(project,root/'derived',bundle,team,developer=cfg['developer'])
            source = root/'derived/Build/Products/Release-iphoneos/Melo.app'
            check_signed_update(source,original,device,started)
            profile_bytes = (source/'embedded.mobileprovision').read_bytes()
    else:
        # Paid teams keep their own valid provisioning policy.
        phone_identity(original,device)
        profile_bytes = (source/'embedded.mobileprovision').read_bytes()
    with (app/'embedded.mobileprovision').open('xb') as out:
        out.write(profile_bytes)
    entfile = work/'entitlements.plist'
    entfile.write_bytes(plistlib.dumps(ent))
    run(['/usr/bin/codesign','--force','--sign',cfg['iphoneIdentity'],'--entitlements',entfile,app],timeout=300)
    dates = check_signed_update(app,original,device,started)
    return dict(started=started.isoformat(), **dates)


def next_build(*versions):
    parts = [[int(i) for i in s.split('.')] for s in versions]
    require(all(1 <= len(v) <= 3 and 0 < v[0] < 10000 and all(0 <= n < 100 for n in v[1:]) for v in parts),
            '原 iPhone 构建号超出可递增范围')
    value = 1 + max(sum(n * (100 ** (2-i)) for i,n in enumerate(v)) for v in parts)
    require(value < 100000000,'构建号已达上限')
    return '%d.%d.%d' % (value//10000,value//100%100,value%100)


def sandbox_run(args, env, cwd, inp, out, timeout=5400):
    import resource, signal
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
            # The enrolled application is the identity baseline, never the new Personal Team profile.
            from phone import baseline
            original = baseline(cfg,req['device'])
            bundle, _, _ = phone_identity(original,req['device'],previous=True)
            info = plist(app/'Info.plist')
            require(bundle == cfg['iphoneBundle'] == info['CFBundleIdentifier'] and info['CFBundleVersion'] == build,
                    '手机构建版本或 Bundle ID 不符')
            require(not any(app.rglob('*.appex')) and not any(app.rglob('*.framework')) and not any(app.rglob('*.dylib')),
                    '发现单独签名的组件，需扩展签名清单')
            renewal = sign_candidate(app,original,cfg,req['device'],tmp)
        output(['/usr/bin/codesign','--verify','--strict','--deep',app], timeout=300)
        digest = seal(app)
        shelf = folder/'artifacts'/digest
        shelf.mkdir(parents=True,exist_ok=True)
        if not (shelf/'Melo.app').exists():
            app.rename(shelf/'Melo.app')
        require(seal(shelf/'Melo.app') == digest,'构建产物遭到修改')
        if req['target'] == 'iphone':
            save(shelf/'renewal.json',dict(digest=digest, **renewal))
        return digest
