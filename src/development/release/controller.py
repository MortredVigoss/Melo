"""Detached from the current Melo app. All paths in request.json originate on the desktop."""
import os
from pathlib import Path
import sys
import traceback

# -I disables user site/package injection. Only the frozen controller directory is added.
sys.path.insert(0,str(Path(__file__).resolve().parent))
from common import ROOT, CONFIG, lock, now, read, require, run, save, seal, filehash, verify_experiment
from build import prepare


def confirm(req, operation):
    message = ('恢复上一个应用版本' if operation == 'rollback' else '原位覆盖安装 Melo') + '\n'
    message += ('Mac · ' + req['macApp'] if req['target'] == 'mac' else 'iPhone · '+req['device'])
    message += '\n候选 '+req['head']+'\nSHA-256 '+req['digest']+'\n先校验备份，保留原账号与用户数据。'
    script = 'on run argv\ndisplay dialog (item 1 of argv) with title "Melo 发布" buttons {"取消", "确认"} default button "取消" cancel button "取消"\nend run'
    run(['/usr/bin/osascript','-e',script,'--',message],timeout=300)


def main(folder, operation):
    req = read(folder/'request.json')
    journal = folder/'status.json'
    with lock(folder/'active.lock'):
        state = read(journal) if journal.exists() else {}
        def stage(phase, detail=None):
            state.update(phase=phase, updatedAt=now(), pid=os.getpid(), detail=detail)
            state['revision'] = state.get('revision',0)+1
            state['events'] = (state.get('events',[])+[{'phase':phase,'at':state['updatedAt']}])[-60:]
            save(journal,state)
        try:
            with lock(ROOT/('device-'+(req.get('device') or 'mac')+'.lock')):
                require(CONFIG.is_file(),'请先登记本机 Xcode 构建环境')
                cfg = read(CONFIG)
                if state.get('phase') in ('completed','rolled_back') and operation != 'rollback':
                    return
                if operation != 'rollback':
                    if len(sys.argv) > 4 and sys.argv[4]:
                        require(filehash(folder/'request.json') == sys.argv[4], '发布请求已变化')
                    verify_experiment(folder,req)
                if operation == 'prepare':
                    require(not (folder/'install-intent.json').exists(),'已有安装回执，请继续恢复')
                    state.pop('digest',None)
                    stage('preparing')
                    digest = prepare(folder,req,cfg,stage)
                    state['digest'] = digest
                    stage('ready')
                    return
                digest = state.get('digest')
                require(digest and digest == sys.argv[3], '请重新选择已经签名的候选版本')
                req['digest'] = digest
                app = folder/'artifacts'/digest/'Melo.app'
                require(seal(app) == digest,'签名后的产物已经改变')
                if (folder/'rollback-intent.json').exists():
                    require(read(folder/'rollback-intent.json')['digest'] == digest,'恢复意图绑定了另一版本')
                    operation = 'rollback'
                stage('approval')
                confirm(req,operation)
                if operation == 'rollback':
                    require((folder/'install-intent.json').exists(),'尚未开始覆盖安装')
                    save(folder/'rollback-intent.json',{'digest':digest,'at':now()})
                    stage('recovering')
                    if req['target'] == 'mac':
                        from mac import rollback
                    else:
                        from phone import rollback
                    rollback(folder,req)
                    stage('rolled_back')
                else:
                    verify_experiment(folder,req)
                    if req['target'] == 'mac':
                        from mac import deploy
                    else:
                        from phone import deploy
                    state['receipt'] = deploy(folder,req,cfg,app,stage)
                    stage('completed')
        except Exception as err:
            traceback.print_exc()
            state['failedAt'] = state.get('phase','preparing')
            stage('waiting',str(err)[:1200])


if __name__ == '__main__':
    os.umask(0o077)
    folder = Path(sys.argv[1]).resolve()
    with (folder/'helper.log').open('a', buffering=1) as log:
        os.dup2(log.fileno(),1)
        os.dup2(log.fileno(),2)
        main(folder,sys.argv[2])
