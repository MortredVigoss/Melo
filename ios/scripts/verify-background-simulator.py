#!/usr/bin/env python3
"""Run the fixture-only native background acceptance on an already booted QA simulator.

Usage: python3 ios/scripts/verify-background-simulator.py SIMULATOR_UUID
Install a Debug Melo build on that disposable simulator first. No real providers,
device installs, accounts, or user chat folders are used by the diagnostic.
"""
import json, subprocess, sys, time
from pathlib import Path

root = Path(__file__).resolve().parents[2]
sim = sys.argv[1]
bundle = sys.argv[2] if len(sys.argv) > 2 else 'com.melo.iphone.mfpiao'
def simctl(*args):
    return subprocess.check_output(['xcrun', 'simctl', *args], text=True).strip()
container = Path(simctl('get_app_container', sim, bundle, 'data'))
report = container / 'Library/Application Support/background-verification.json'
report.unlink(missing_ok=True)  # Only our diagnostic result, never chat data.
evidence = root / '.tmp/ios-background'
evidence.mkdir(parents=True, exist_ok=True)
print(simctl('launch', sim, bundle, '-melo-verify-background'), flush=True)
deadline = time.monotonic() + 75
next_switch = 'leave'
switched_at = None
while time.monotonic() < deadline:
    if report.exists():
        result = json.loads(report.read_text())
        if result.get('failure') or result.get('phase') == 'complete':
            (evidence / 'simulator-verification.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
            print(json.dumps(result, ensure_ascii=False, indent=2), flush=True)
            if not result.get('passed'): sys.exit(1)
            break
        if result.get('phase') == 'ready-to-background':
            if next_switch == 'leave' or (next_switch == 'leave-again' and result.get('returns', 0) >= 1):
                print(simctl('launch', sim, 'com.apple.Preferences'), flush=True)
                next_switch = 'return' if next_switch == 'leave' else 'verify-storage'
            elif next_switch == 'return' and result.get('departures') == 1:
                print(simctl('launch', sim, bundle), flush=True)
                next_switch = 'leave-again'
        if next_switch == 'verify-storage' and result.get('departures', 0) >= 2:
            # simctl returning does not mean iOS delivered didEnterBackground.
            # Do not bring the app back until both replies are present on disk.
            if switched_at is None:
                switched_at = time.monotonic()
            snapshot = Path(result['directory']) / 'real-allowance/conversations.json'
            data = json.loads(snapshot.read_text())
            counts = [len(chat['messages']) for chat in data['chats']]
            if counts == [2, 2]:
                print(simctl('launch', sim, bundle), flush=True)
                next_switch = 'done'
            elif time.monotonic() - switched_at > 25:
                raise SystemExit(f'Both replies must be saved while the app is backgrounded: {counts}')
    time.sleep(.2)
else:
    raise SystemExit('Native background acceptance timed out at ' + next_switch)

cold = report.with_name('continuity-process-verification.json')
cold.unlink(missing_ok=True)
for argument, expected in [('-melo-continuity-seed', 'kill-ready'), ('-melo-continuity-resume', 'passed')]:
    simctl('terminate', sim, bundle)
    simctl('launch', sim, bundle, argument)
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        state = json.loads(cold.read_text()) if cold.exists() else {}
        if state.get('failure'): raise SystemExit(state['failure'])
        if state.get('phase') == expected: break
        time.sleep(.2)
    else: raise SystemExit('Missing process checkpoint phase: ' + expected)
(evidence / 'process-verification.json').write_text(json.dumps(state, indent=2) + '\n')
print('Cold process continuation passed', flush=True)
