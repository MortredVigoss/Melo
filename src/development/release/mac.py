import ctypes
import json
import hashlib
import os
from pathlib import Path
import signal
import tempfile
import time
import urllib.request
from common import ROOT, copy_tree, inventory, output, plist, read, require, run, save, seal, verified_copy, installation_authority


def runtime(home):
    r = read(home/'desktop/runtime.json')
    require(0 < int(r['port']) <= 65535, '无效的本地端口')
    with urllib.request.urlopen('http://127.0.0.1:%d/api/health' % int(r['port']), timeout=2) as response:
        current = json.load(response)['runtime']
    require(current['instanceId'] == r['instanceId'] and Path(current['home']).resolve() == home, '当前运行实例与原数据目录不匹配')
    return current


def processes(app):
    # Match the exact executable rather than terminating every app with the bundle ID.
    exe = str(app/'Contents/MacOS/MeloDesktop')
    lines = output(['/bin/ps','-axo','pid=,comm=']).decode().splitlines()
    return [int(line.split(None,1)[0]) for line in lines if len(line.split(None,1)) == 2 and line.split(None,1)[1] == exe]


def stop(app):
    for pid in processes(app):
        os.kill(pid, signal.SIGTERM)
    for attempt in range(150):
        if not processes(app):
            return
        time.sleep(0.2)
    raise ValueError('请先退出 Melo，再继续覆盖')


def launch(app, home, project, head=None):
    run(['/usr/bin/open','-a',app])
    for attempt in range(90):
        try:
            current = runtime(home)
            if processes(app) and Path(current['projectDir']).resolve() == project.resolve() and (not head or current['revision'] == head):
                return
        except (OSError,ValueError,KeyError):
            pass
        time.sleep(1)
    raise ValueError('新版没有从批准的运行版本与原数据目录启动')


def swap(a,b):
    # Atomic exchange on APFS; both the old and new bundle survive power loss.
    api = ctypes.CDLL('/usr/lib/libSystem.B.dylib',use_errno=True)
    if api.renamex_np(os.fsencode(a),os.fsencode(b),2) != 0:
        errno = ctypes.get_errno()
        raise OSError(errno, os.strerror(errno))


def protected(snapshot):
    # Reject drift in account configuration, conversations, original media and user files.
    # Remaining files (including caches, indexes and execution logs) remain in the full backup.
    return {k:v for k,v in snapshot.items() if k == 'config.json' or
            k.startswith(('desktop/threads/','desktop/image-records/','desktop/agents/','media-cache/','desktop/images/','images/','media/','workspaces/','artifacts/','attachments/'))}


def metadata(home):
    data = read(home/'desktop/state.json')
    # Compare the persisted business fields instead of counters or a warmed runtime timestamp.
    return {k:data.get(k) for k in ('chats','agentProfiles','projects','artifacts','llmConnections','settings')}


def source_version(project):
    # The first upgrade may replace a source-backed app. Detect concurrent changes
    # to its tracked source before allowing its shell to be restored.
    git = ['/usr/bin/git','-c','core.fsmonitor=false','-C',project]
    return [output(git+['rev-parse','HEAD']).decode().strip(),
            hashlib.sha256(output(git+['diff','--no-ext-diff','--no-textconv','--binary','HEAD'])).hexdigest()]


def rollback_data(files):
    transient = {'desktop/runtime.json','desktop/server.lock','melo-desktop-server.lock',
                 'melo-desktop-server-lock.sqlite','melo-desktop-server-lock.sqlite-journal'}
    return {k:v for k,v in files.items() if k not in transient and k not in ('diagnostics','traces')
            and not k.startswith(('diagnostics/','traces/'))}


def deploy(folder, req, cfg, candidate, stage):
    dest, home = Path(req['macApp']),Path(req['home']).resolve()
    require(dest == dest.resolve() and dest.name == 'Melo.app'
            and plist(dest/'Contents/Info.plist')['CFBundleIdentifier'] == 'com.melo.desktop','当前安装位置或应用身份异常')
    require(home != ROOT and home not in ROOT.parents and ROOT not in home.parents,'发布数据与正式目录必须独立')
    intent = folder/'install-intent.json'
    if not intent.exists():
        stage('backing_up')
        ident = runtime(home)
        require(processes(dest), '请从原安装位置启动 Mac Melo')
        old = seal(dest)
        slot = Path(tempfile.mkdtemp(prefix='.melo-release-',dir=dest.parent))/'standby'
        copy_tree(candidate,slot)
        require(seal(slot) == req['digest'],'Mac 暂存包不完整')
        oldproject = ident['projectDir']
        old_source = None if plist(dest/'Contents/Info.plist').get('MeloReleaseRevision') else source_version(oldproject)
        stop(dest)
        try:
            # The owner pipe shuts down Node when the native shell exits.
            for _ in range(50):
                try:
                    os.kill(ident['pid'],0)
                except ProcessLookupError:
                    break
                time.sleep(.2)
            else:
                raise ValueError('原后端尚未退出')
            backup = Path(tempfile.mkdtemp(prefix='mac-backup-',dir=folder))
            files = verified_copy(home,backup/'data')
            prefs = Path.home()/'Library/Preferences/com.melo.desktop.plist'
            if prefs.is_file():
                run(['/usr/bin/ditto',prefs,backup/'preferences.plist'])
                require(prefs.read_bytes() == (backup/'preferences.plist').read_bytes(),'偏好备份不一致')
            save(intent,{'previous':old,'oldProject':oldproject,'source':old_source,'slot':str(slot),'digest':req['digest'],
                         'backup':str(backup),'protected':protected(files),'metadata':metadata(home)})
        except BaseException:
            run(['/usr/bin/open','-a',dest])
            raise
    rec = read(intent)
    require(rec['digest'] == req['digest'],'此回执绑定了另一版本')
    slot = Path(rec['slot'])
    current = seal(dest)
    if current == rec['previous']:
        require(seal(slot) == req['digest'],'候选暂存包已变化')
        stage('installing')
        stop(dest)
        # On a resumed job the user may have continued chatting since the backup.
        if inventory(home) != inventory(Path(rec['backup'])/'data'):
            run(['/usr/bin/open','-a',dest])
            # Preserve old data and receipt; the next user-approved resume snapshots the new state.
            intent.rename(Path(rec['backup'])/'superseded-intent.json')
            raise ValueError('备份后数据已变化。原版已重开，继续发布会重新备份')
        try:
            with installation_authority(folder,req):
                swap(dest,slot)
        except BaseException:
            if seal(dest) == rec['previous']:
                run(['/usr/bin/open','-a',dest])
            raise
    else:
        require(current == rec['digest'] and seal(slot) == rec['previous'], '当前安装版本与记录不符')
    stage('verifying')
    launch(dest,home,dest/'Contents/Resources/runtime',req['head'])
    require(protected(inventory(home)) == rec['protected'] and metadata(home) == rec['metadata'], '首启后账号、聊天或原图未对齐')
    return {'retained': True, 'revision':req['head']}


def rollback(folder,req):
    rec = read(folder/'install-intent.json')
    dest,home,slot = Path(req['macApp']),Path(req['home']),Path(rec['slot'])
    current,standby = seal(dest),seal(slot)
    if current == rec['previous'] and standby == rec['digest']:
        require(not rec.get('source') or source_version(rec['oldProject']) == rec['source'], '旧版关联的源码已变化')
        launch(dest,home,Path(rec['oldProject']))
        return
    require(current == rec['digest'] and standby == rec['previous'],'无法确认当前安装与保留的旧版本')
    stop(dest)
    try:
        original = inventory(Path(rec['backup'])/'data')
        latest = inventory(home)
        require(not rec.get('source') or source_version(rec['oldProject']) == rec['source'], '旧版关联的源码已变化，请先核对')
        require(rollback_data(original) == rollback_data(latest),
                '数据已经写入或迁移，请人工核对。完整备份和当前数据均已保留')
        swap(dest,slot)
    except BaseException:
        run(['/usr/bin/open','-a',dest])
        raise
    launch(dest,home,Path(rec['oldProject']))
