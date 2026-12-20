"""Shared by the installed, detached publisher and the enrollment command."""
import contextlib
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import tempfile

ROOT = Path.home() / 'Library/Application Support/Melo/ReleaseControl'
CONFIG = ROOT / 'host.json'


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(args, timeout=90, **kwargs):
    return subprocess.run([str(item) for item in args], check=True, timeout=timeout,
                          **kwargs)


def output(args, timeout=90):
    return run(args, timeout, stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout


def read(path):
    return json.loads(path.read_bytes())


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        stream.write(json.dumps(value, ensure_ascii=False).encode())
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(stream.name, path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


@contextlib.contextmanager
def lock(path):
    with path.open('a') as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('另一项发布操作仍在执行')
        yield


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def filehash(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def inventory(root, modes=False):
    require(root.is_dir() and not root.is_symlink(), '目录缺失或被替换')
    result = {}
    for parent, dirs, files in os.walk(root, onerror=lambda err: raise_error(err)):
        for name in sorted(dirs + files):
            path = Path(parent, name)
            key = str(path.relative_to(root))
            if path.is_symlink():
                value = ['link', os.readlink(path)]
            elif path.is_file():
                value = ['file', filehash(path)]
            elif path.is_dir():
                value = ['dir']
            else:
                raise ValueError('数据目录中出现特殊文件，请先核对备份范围')
            if modes and not path.is_symlink():
                value.append(path.stat().st_mode & 0o777)
            result[key] = value
    return result


def raise_error(err):
    raise err


def seal(path):
    return hashlib.sha256(json.dumps(inventory(path, True), sort_keys=True).encode()).hexdigest()


def plist(path):
    return plistlib.loads(path.read_bytes())


def copy_tree(source, target):
    require(not target.exists(), '备份目标已存在')
    size = sum((Path(parent)/name).lstat().st_size for parent, _, names in os.walk(source) for name in names)
    require(shutil.disk_usage(target.parent).free >= size + 1024**3, '备份磁盘空间不足，原件保留')
    run(['/usr/bin/ditto', source, target], timeout=3600)


def verified_copy(source, target):
    before = inventory(source)
    copy_tree(source, target)
    require(inventory(target) == before == inventory(source), '备份与源目录不一致，已停止')
    return before


# Approval for a self-improvement candidate is revocable. The detached
# controller can survive both a restart and the original Node process.
def verify_experiment(folder, req):
    proof = req.get('releaseProof')
    binding = req.get('experiment')
    if not proof and not binding:
        # A proof cannot be downgraded to a legacy request by deleting fields.
        parts = (req['head'], req['target'], req['device'])
        require(folder.name == hashlib.sha256('/'.join(parts).encode()).hexdigest(), '发布记录与候选不一致')
        return []
    import re
    problem = '改进候选的晋级、评测或授权记录已变化，未执行覆盖。可查看记录或恢复旧版'
    require(proof and proof['version'] == 'promotion-v1' and re.fullmatch('[a-f0-9]{64}', binding or ''), problem)
    original = read(folder/'request.json')
    require(original == {k:v for k,v in req.items() if k != 'digest'}, problem)
    home = Path(req['home'])
    root = home/'development'
    require(home == home.resolve(strict=True) and root == root.resolve(strict=True), problem)
    parts = (req['head'], req['target'], req['device'], proof['version'])
    key = hashlib.sha256('/'.join(parts).encode()).hexdigest()
    require(re.fullmatch('[a-f0-9]{64}',proof['area']) and req['id'] == proof['candidate']['id'] and
            folder == ROOT.resolve()/'jobs'/proof['area']/req['id']/key and folder == folder.resolve(strict=True), problem)
    def check_job(pin, primary):
        job_id = pin['id']
        require(re.fullmatch('dev_[a-f0-9-]{36}', job_id), problem)
        directory = root/job_id
        require(directory.resolve(strict=True) == directory, problem)
        def frozen(name, expected):
            file = directory/name
            require(file.resolve(strict=True) == file and filehash(file) == expected, problem)
            return file
        job = read(directory/'job.json')
        grant, trial = job['promotion'], job['iteration']
        assessment = read(frozen('assessment.json', pin['assessment']))
        frozen('holdout-seed',pin['holdout'])
        require(job['id'] == job_id and job['status'] == 'awaiting_merge' and trial['mode'] == 'transfer'
                and grant.get('valid') is True and not grant.get('retiredAt')
                and job['headSha'] == grant['headSha'] == job['manualReview']['headSha']
                and assessment['binding'] == grant['binding'] and assessment['summary'].get('promotable') is True
                and assessment['summary'] == trial['assessment'] and trial['comparisonState'] == 'recorded', problem)
        if primary:
            bundle = read(frozen('candidate-bundle.json',proof['bundle']))
            require(job['headSha'] == req['head'] == bundle['headSha'] and job['treeSha'] == req['tree'] == bundle['treeSha']
                    and job_id == bundle['id'] and binding == grant['binding'] == bundle['experiment']['binding']
                    and bundle['experiment']['releaseEligible'] is True and job['tests'] == bundle['tests']
                    and req['gitDir'] == job['gitDir'] and Path(req['gitDir']).resolve(strict=True) == directory/'git'
                    and trial.get('predecessor') == (proof.get('parent') or {}).get('id'), problem)
        else:
            require(trial['generation'] == 1 and not trial.get('predecessor'), problem)
        for result in job['tests']:
            require(re.fullmatch('[a-f0-9-]{36}',result['id']) and result['headSha'] == job['headSha']
                    and result['treeSha'] == job['treeSha'] and result['exitCode'] == 0 and result['status'] == 'passed', problem)
            base = 'runs/'+result['id']
            frozen(base+'.json',result['receiptHash'])
            if (directory/(base+'.log')).exists() or result['logHash'] != hashlib.sha256(b'').hexdigest():
                frozen(base+'.log',result['logHash'])
        return directory
    directories = [check_job(proof['candidate'],True)]
    if proof.get('parent'):
        directories.append(check_job(proof['parent'],False))
    return directories


@contextlib.contextmanager
def installation_authority(folder, req):
    # Use the same atomic lease as the Node job store. An in-flight retirement
    # must win before the last check, or wait until the native operation ends.
    with contextlib.ExitStack() as cleanup:
        directories = verify_experiment(folder,req)
        for directory in directories:
            lease = directory/'lock'
            lease.mkdir(mode=0o700)
            cleanup.callback(lease.rmdir)
            save(lease/'owner.json',{'pid':os.getpid()})
            cleanup.callback((lease/'owner.json').unlink)
        if directories:
            verify_experiment(folder,req)
        yield
