from pathlib import Path, PurePosixPath
from urllib.parse import unquote,urlparse
import tempfile
import time
from common import ROOT, inventory, plist, read, require, run, save


def ctl(device, *args, timeout=180):
    with tempfile.TemporaryDirectory() as tmp:
        receipt = Path(tmp)/'result.json'
        run(['/usr/bin/xcrun','devicectl','device',*args,'--device',device,'--timeout',str(timeout),
             '--json-output',receipt], timeout=timeout+20)
        return read(receipt)['result']


def baseline(cfg,device):
    accepted = ROOT/'phones'/(device+'-accepted.json')
    return Path(read(accepted)['path'] if accepted.exists() else cfg['iphoneOriginal'])


def installed(device, bundle):
    apps = ctl(device,'info','apps','--bundle-id',bundle)['apps']
    require(len(apps) == 1 and apps[0]['bundleIdentifier'] == bundle and apps[0].get('containerAccessible'),
            '原手机应用或容器不可访问，请连接并解锁原 iPhone')
    return apps[0]


def quiesce(device, installed_app, executable):
    # devicectl returns URLs on some Xcode versions and absolute paths on others.
    def normalized(url):
        return str(PurePosixPath(unquote(urlparse(url).path))).replace('/private/var/', '/var/', 1)
    require(executable and '/' not in executable,'无效的原手机程序名')
    path = normalized(installed_app['url']).rstrip('/')+'/'+executable
    def matching():
        return [r['processIdentifier'] for r in ctl(device,'info','processes')['runningProcesses']
                if normalized(r.get('executable','')) == path]
    for pid in matching():
        ctl(device,'process','terminate','--pid',str(pid))
    require(not matching(),'请退出 iPhone Melo 后继续备份')


def capture(device, bundle, root):
    ctl(device,'copy','from','--domain-type','appDataContainer','--domain-identifier',bundle,
        '--source','.','--destination',str(root),timeout=900)
    business = root/'Library/Application Support/Melo'
    require((business/'conversations.json').is_file() and (business/'preferences.json').is_file(), '未找到原聊天和账号偏好')
    return inventory(root)


def protected(snapshot):
    return {k:v for k,v in snapshot.items() if k.startswith(('Documents/','Library/Preferences/','Library/Application Support/'))
            and k != 'Library/Application Support/Melo/runtime-events.json'}


def check_install_profile(app, old, device, digest):
    from build import check_signed_update
    from common import seal
    from datetime import datetime
    path = app.parent/'renewal.json'
    require(path.is_file() and not path.is_symlink(), '缺少本次签发记录，请重新准备')
    proof = read(path)
    require(proof['digest'] == digest == seal(app), '签名版本已改变，请重新准备')
    dates = check_signed_update(app,old,device,datetime.fromisoformat(proof['started']))
    require(all(proof.get(k) == v for k,v in dates.items()), '签发记录与候选不符')
    return dates


def deploy(folder, req, cfg, app, stage, *, original=None):
    from build import phone_identity
    device, bundle = req['device'], cfg['iphoneBundle']
    phone_identity(app,device)
    intent = folder/'install-intent.json'
    old = Path(read(intent)['oldApp']) if intent.exists() else (original or baseline(cfg,device))
    require(phone_identity(old,device,previous=True)[:2] == phone_identity(app,device)[:2], '原包与新版签名身份不符')
    previous = plist(old/'Info.plist')
    new = plist(app/'Info.plist')
    versions = lambda d: (d['version'],d['bundleVersion'])
    bundle_version = lambda d: (d['CFBundleShortVersionString'],d['CFBundleVersion'])
    record = folder/'phone-backup.json'
    current = installed(device,bundle)
    was_installed = versions(current) == bundle_version(new)
    if was_installed:
        require(intent.exists() and read(intent)['digest'] == req['digest'] and record.exists(), '手机上已有此版本，但没有本次覆盖回执')
    else:
        require(versions(current) == bundle_version(previous), '原签名包版本与当前 iPhone 不一致，请重新登记当前版本')
        check_install_profile(app,old,device,req['digest'])
        stage('backing_up')
        quiesce(device,current,previous['CFBundleExecutable'])
        root = Path(tempfile.mkdtemp(prefix='iphone-backup-',dir=folder))
        first = capture(device,bundle,root/'original')
        second = capture(device,bundle,root/'verification')
        require(first == second, '两次容器回读不一致，退出手机 Melo 后重试')
        save(record,{'path':str(root/'original'),'files':first})
        require(versions(installed(device,bundle)) == versions(current), '备份期间手机版本已变更')
        # Approval and two transfers can consume the remaining allowance.
        # Reconcile a completed installation without performing a second one.
        check_install_profile(app,old,device,req['digest'])
        save(intent,{'digest':req['digest'],'device':device,'previous':versions(current),'oldApp':str(old)})
        stage('installing')
        ctl(device,'install','app',str(app),timeout=360)
    current = installed(device,bundle)
    require(versions(current) == bundle_version(new), '设备上的版本没有更新')
    stage('verifying')
    before = read(record)['files']
    evidence = Path(tempfile.mkdtemp(prefix='iphone-verify-',dir=folder))
    require(protected(before) == protected(capture(device,bundle,evidence/'installed')), '安装后原数据发生变化，已保存副本')
    receipt = ctl(device,'process','launch',bundle)
    pid = receipt['process']['processIdentifier']
    time.sleep(3)
    processes = ctl(device,'info','processes')['runningProcesses']
    require(any(row['processIdentifier'] == pid for row in processes), '应用已退出，请检查开发者信任')
    after = capture(device,bundle,evidence/'launched')
    require(protected(before) == protected(after), '首启后用户数据发生变化，请核对备份')
    save(ROOT/'phones'/(device+'-accepted.json'),{'path':str(app)})
    return {'build':new['CFBundleVersion'],'files':len(before),'retained':True,
            'profileExpires':read(app.parent/'renewal.json')['expires']}


def rollback(folder, req):
    from build import phone_identity
    from common import CONFIG
    cfg = read(CONFIG)
    old,device = Path(read(folder/'install-intent.json')['oldApp']),req['device']
    bundle,ent,_ = phone_identity(old,device)
    active = folder/'artifacts'/req['digest']/'Melo.app'
    info = plist(active/'Info.plist')
    current = installed(device,bundle)
    old_info = plist(old/'Info.plist')
    intent = read(folder/'install-intent.json')
    previous = (old_info['CFBundleShortVersionString'],old_info['CFBundleVersion'])
    candidate = (info['CFBundleShortVersionString'],info['CFBundleVersion'])
    actual = (current['version'],current['bundleVersion'])
    require(tuple(intent['previous']) == previous and actual in (previous,candidate)
            and phone_identity(active,device)[:2] == (bundle,ent), '设备已换版或开发者身份已变化')
    before = read(folder/'phone-backup.json')['files']
    tmp = Path(tempfile.mkdtemp(prefix='iphone-recovery-',dir=folder))
    if actual != previous:
        quiesce(device,current,info['CFBundleExecutable'])
        require(protected(capture(device,bundle,tmp/'current')) == protected(before), '原数据已变化，请人工核对后恢复')
        ctl(device,'install','app',str(old),timeout=360)
    returned = installed(device,bundle)
    require((returned['version'],returned['bundleVersion']) == tuple(intent['previous']),'设备未恢复到原版本')
    ctl(device,'process','launch',bundle)
    require(protected(capture(device,bundle,tmp/'restored')) == protected(before),'恢复首启后数据需核对')
    save(ROOT/'phones'/(device+'-accepted.json'),{'path':str(old)})
