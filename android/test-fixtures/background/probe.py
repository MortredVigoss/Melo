"""Repeat the native driver/helper probes on one explicitly selected emulator, never a phone."""
import argparse
import os
from pathlib import Path
import re
import subprocess
import time

parser = argparse.ArgumentParser()
parser.add_argument('--sdk', type=Path, required=True)
parser.add_argument('--apk', type=Path, required=True)
parser.add_argument('--fixture', type=Path, required=True)
parser.add_argument('--serial', default='emulator-5554')
args = parser.parse_args()
if not re.fullmatch(r'emulator-\d+', args.serial):
    parser.error('Only an explicitly named emulator serial is accepted; no phone will be touched.')
adb = args.sdk / 'platform-tools' / ('adb.exe' if os.name == 'nt' else 'adb')
base = [str(adb), '-s', args.serial]
def shell(command):
    return subprocess.check_output(base + ['shell', command], text=True).strip()
if shell('getprop ro.kernel.qemu') != '1':
    parser.error('The selected device is not a verified emulator.')
for apk in (args.apk, args.fixture):
    subprocess.run(base + ['install', '-r', str(apk)], check=True)
shell('input keyevent KEYCODE_WAKEUP')
installed = shell('pm path com.melo.android').split(':', 1)[1]
subprocess.run(base + ['shell', f"CLASSPATH='{installed}' /system/bin/app_process /system/bin com.melo.android.BackgroundRuntimeProbeMain"], check=True, timeout=90)

def start(command, timeout):
    launch = f"CLASSPATH='{installed}' /system/bin/app_process /system/bin com.melo.android.device.shell.ShellJobMain {timeout} '{command}'"
    process = subprocess.Popen(base + ['shell', '-T', launch], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    ready = process.stdout.readline().decode().strip()
    assert ready.startswith('MELO_SHELL_READY '), (ready, process.stderr.read().decode()[-600:])
    pid = int(ready.split()[-1])
    fields = shell(f'cat /proc/{pid}/stat').rsplit(') ', 1)[1].split()
    assert fields[2] == str(pid) and fields[3] == str(pid), 'helper is not its own process group/session'
    status = shell(f'cat /proc/{pid}/status')
    assert next(line for line in status.splitlines() if line.startswith('Uid:')).split()[1] == '2000'
    return process, pid

process, pid = start('printf melo-shell-fixture', 3000)
process.stdin.write(b'\x01'); process.stdin.flush()
process.wait(timeout=6)
out, err = process.stdout.read(), process.stderr.read()
assert process.returncode == 0 and out == b'melo-shell-fixture', (process.returncode, out, err[-200:])
print('normal exit / output / isolated shell-UID group: PASS')

process, pid = start('sleep 20; printf should-not-appear', 200)
begin = time.monotonic()
process.stdin.write(b'\x01'); process.stdin.flush()
process.wait(timeout=6)
out = process.stdout.read()
assert process.returncode != 0 and b'should-not-appear' not in out and time.monotonic() - begin < 5
assert shell(f'test -e /proc/{pid} && echo present || echo gone') == 'gone'
print('timeout ends process group, no late output: PASS')

process, pid = start('printf started\\n; sleep 20; printf should-not-appear', 30000)
process.stdin.write(b'\x01'); process.stdin.flush()
time.sleep(0.3)
process.stdin.close()
process.wait(timeout=6)
out = process.stdout.read()
assert process.returncode != 0 and b'should-not-appear' not in out
assert shell(f'test -e /proc/{pid} && echo present || echo gone') == 'gone'
print('host EOF cancels group, no late output: PASS')
