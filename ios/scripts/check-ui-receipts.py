#!/usr/bin/env python3
"""Validate both native iPhone UI flows and their loopback service receipts."""
import json
import subprocess
import sys
from pathlib import Path


def cases(node):
    if node['nodeType'] == 'Test Case':
        yield node['name'].removesuffix('()'), node['result']
    for child in node.get('children', []):
        yield from cases(child)


def directories(args):
    if not args:
        # The isolated CI checkout may include a recorded screen-timeout rerun.
        for run in Path('.tmp/key-save-ui-results').glob('run-*'):
            yield run/'rerun' if (run/'rerun').is_dir() else run
        return
    if len(args) != 2:
        raise SystemExit('Usage: check-ui-receipts.py [ABSOLUTE_RUN_DIR_1 ABSOLUTE_RUN_DIR_2]')
    # For local attestations, never scan older runs or substitute a rerun.
    seen = set()
    for arg in args:
        run = Path(arg)
        if not run.is_absolute() or not run.is_dir() or run.resolve() in seen:
            raise SystemExit('Expected two distinct absolute UI run directories')
        if (run.name == 'rerun' or run.resolve().name == 'rerun' or (run/'rerun').exists()
                or any((run/item).is_symlink() for item in ('rerun', 'test.xcresult', 'receipts.json', 'asked.json'))):
            raise SystemExit('A local UI receipt must come from an original run without a rerun')
        seen.add(run.resolve())
    yield from sorted(seen)


def main(args):
    connection = 'testSaveKeyThenReopenAndUseConnection'
    question = 'testAQuestionOutlivesARestartAndATappedAnswerGoesOn'
    pending = {connection, question}
    for run in directories(args):
        report = json.loads(subprocess.check_output([
            'xcrun', 'xcresulttool', 'get', 'test-results', 'tests',
            '--path', str(run/'test.xcresult'), '--compact',
        ]))
        [(name, result)] = [case for node in report['testNodes'] for case in cases(node)]
        if result != 'Passed' or name not in pending:
            raise SystemExit(f'Unexpected UI result: {name} {result}')
        receipts = json.loads((run/'receipts.json').read_text())
        if not receipts or not all(ok is True for _, ok in receipts):
            raise SystemExit(f'{name} has missing or rejected requests')
        if name == question:
            asked = json.loads((run/'asked.json').read_text())
            if len(asked) != len(receipts) or not any(turn[-1]['content'].splitlines()[0] == 'By bike + my notes' for turn in asked):
                raise SystemExit('The continued conversation did not reach the fixture intact')
        elif [kind for kind, _ in receipts] != ['probe', 'chat', 'chat']:
            raise SystemExit('Expected the saved connection probe and both chats')
        print(name, result, len(receipts), 'accepted requests')
        pending.remove(name)
    if pending:
        raise SystemExit(f'Missing UI cases: {sorted(pending)}')


if __name__ == '__main__':
    main(sys.argv[1:])
