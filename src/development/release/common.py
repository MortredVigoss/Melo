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
