#!/usr/bin/env python3
"""Exercise the saved key through the native UI, a cold launch and a chat on an isolated simulator.

Without arguments the whole native UI suite runs. --only NAME (repeatable) runs single tests; CI uses it
for the connection-to-chat flow. Everything is loopback: no account, key or model service is contacted."""
import argparse
from contextlib import contextmanager, nullcontext
import http.server
import json
import os
from pathlib import Path
import re
import signal
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[2]

def cmd(*args, **options):
    return subprocess.check_output([str(a) for a in args], text=True, cwd=ROOT, **options).strip()

def sim(*args):
    return cmd('xcrun', 'simctl', *args, timeout=300)

QUESTION = {'question': 'Which day?', 'options': [{'label': 'Saturday'}, {'label': 'Sunday', 'detail': 'Quieter', 'recommended': True}]}

PLANS = {'question': 'Which plan?', 'options': [{'label': 'By train'}, {'label': 'By bus', 'recommended': True}, {'label': 'By bike'}]}

LONG = ''.join(f'Stop {stop}: a walk along the lake.\n\n' for stop in range(1, 41))

def asking(messages):
    """The conversation of testAQuestionOutlivesARestartAndATappedAnswerGoesOn, by what the request already holds: a step, a question, and an answer that goes on."""
    def call(name, arguments):
        return {'content': None, 'tool_calls': [{'index': 0, 'id': f'{name}-{len(messages)}', 'type': 'function', 'function': {'name': name, 'arguments': json.dumps(arguments)}}]}
    sent = [m.get('content') for m in messages if m['role'] == 'user']
    if any(str(text).startswith('By bike + my notes') for text in sent):
        numbered = any('1. By train | 2. By bus | 3. By bike' in str(m.get('content')) for m in messages)
        if messages[-1]['role'] != 'tool':
            return call('calculator', {'action': 'math', 'expression': '3*14'})  # carried out in the turn of the choice
        done = '42' in str(messages[-1].get('content'))
        return {'content': 'By bike, as you noted.' if numbered and done else 'The answers or the step are missing.'}
    if any('three plans' in str(text) for text in sent):
        time.sleep(6)  # the user reads further up meanwhile
        return {**call('ask_user', PLANS), 'content': '1. By train\n2. By bus\n3. By bike'}
    if any(str(text).startswith('Sunday') for text in sent):
        # The step before the question is given to this turn; its result is only there.
        earlier = any('calculator' in str(text) and '4242' in str(text) for text in sent)
        return {'content': (LONG+'Sunday, for 4242 in all.' if earlier else 'The earlier step is missing.')+'\n[NEXT: Add a packing list | Make it Saturday]'}
    if messages[-1]['role'] != 'tool':
        return call('calculator', {'action': 'math', 'expression': '2121*2'})
    return {**call('ask_user', QUESTION), 'content': 'Two tickets come to 4242.'}

class Provider(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def note(self, text):
        self.server.log.append(f'{time.strftime("%H:%M:%S")} :{self.client_address[1]} {text}')

    def setup(self):
        # Handshake here, in this connection's own thread: done while accepting, one client that is slow
        # to answer (a new simulator checks its first certificate for a while) holds up every other request.
        self.note('connected')
        self.request.do_handshake()
        self.note('TLS ready')
        super().setup()

    def do_POST(self):
        self.note(f'POST {self.path}')
        if self.path == '/release':
            self.server.release.release()
            self.send_response(204)
            self.end_headers()
            return
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        allowed = (self.path == '/v1/chat/completions' and body.get('model') == 'melo-ui-fixture'
                   and self.headers.get('Authorization') == 'Bearer melo-ui-fixture-key')
        messages = body.get('messages', [])
        probe = any('2 + 2' in str(m.get('content')) for m in messages)
        answer = 'MELO_KEY_ACCEPTED' if probe else 'MELO_CHAT_ACCEPTED'
        self.server.receipts.append(('probe' if probe else 'chat', allowed))
        if allowed and body.get('stream') and any('MELO_ASK' in str(m.get('content')) for m in messages):
            self.server.asked.append(messages)
            message = asking(messages)
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            choice = {'index': 0, 'delta': message, 'finish_reason': 'tool_calls' if message.get('tool_calls') else 'stop'}
            self.wfile.write(('data: '+json.dumps({'model': 'melo-ui-fixture', 'choices': [choice]})+'\n\ndata: [DONE]\n\n').encode())
            return
        if allowed and body.get('stream') and not probe:
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            def event(value):
                self.wfile.write(('data: '+json.dumps(value)+'\n\n').encode())
                self.wfile.flush()
            event({'model':'melo-ui-fixture','choices':[{'index':0,'delta':{'content':'MELO_CHAT_'},'finish_reason':None}]})
            # The reply stays unfinished until the test has seen the draft, however slow the machine is.
            self.server.release.acquire(timeout=300)
            try:
                event({'choices':[{'index':0,'delta':{'content':'ACCEPTED'},'finish_reason':'stop'}]})
                self.wfile.write(b'data: [DONE]\n\n'); self.wfile.flush()
            except OSError:
                pass  # The app closed the connection: the test stopped this reply on purpose.
            return
        payload = json.dumps({'model': 'melo-ui-fixture', 'choices':[{'message':{'role':'assistant','content':answer},'finish_reason':'stop'}]}).encode() if allowed else b'{}'
        self.send_response(200 if allowed else 401)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

def certificate(folder):
    cfg = folder/'tls.cnf'
    cfg.write_text('[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=Melo local UI test\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n[server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n')
    def ssl_cmd(*args):
        cmd('openssl', *args, stderr=subprocess.DEVNULL)
    ssl_cmd('req','-x509','-newkey','rsa:2048','-nodes','-sha256','-days','2','-config',cfg,'-extensions','ca','-keyout',folder/'ca.key','-out',folder/'ca.crt')
    ssl_cmd('req','-new','-newkey','rsa:2048','-nodes','-sha256','-subj','/CN=127.0.0.1','-keyout',folder/'host.key','-out',folder/'host.csr')
    ssl_cmd('x509','-req','-in',folder/'host.csr','-CA',folder/'ca.crt','-CAkey',folder/'ca.key','-CAserial',folder/'ca.srl','-CAcreateserial','-days','1','-sha256','-extfile',cfg,'-extensions','server','-out',folder/'host.crt')

class Service(http.server.ThreadingHTTPServer):
    def handle_error(self, _, client_address):
        # A client that goes away is part of the flow; the note is enough, a traceback would read like the cause.
        self.log.append(f'{time.strftime("%H:%M:%S")} :{client_address[1]} {sys.exc_info()[1]!r}')

@contextmanager
def voice_provider(folder):
    with subprocess.Popen(['node', 'ios/Tests/liveVoiceSocketFixture.cjs', folder/'host.crt', folder/'host.key'],
                          cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as child:
        try:
            port = int(child.stdout.readline())
            yield f'wss://127.0.0.1:{port}/openAI/ui-probe'
            context = ssl.create_default_context(cafile=str(folder/'ca.crt'))
            with urllib.request.urlopen(f'https://127.0.0.1:{port}', context=context, timeout=5) as response:
                counts = json.load(response)
            assert counts['authenticatedProbes'] == 1 and counts['audio'] == counts['bad'] == 0, counts
        finally:
            child.stdin.close()
            child.terminate()

CHAT_FLOW = 'testSaveKeyThenReopenAndUseConnection'
VOICE_FLOW = 'testLiveVoiceSaveSwitchAndReopen'
SUITE = 'MeloConnectionUITests/ConnectionSaveTests'

@contextmanager
def step(name):
    started = time.monotonic()
    print(f'{name}...', flush=True)
    try:
        yield
    finally:
        print(f'{name}: {time.monotonic()-started:.0f}s', flush=True)

def failures(bundle):
    """Failed tests by name, read from the result bundle."""
    try:
        summary = json.loads(cmd('xcrun','xcresulttool','get','test-results','summary','--path',bundle,'--compact'))
    except (subprocess.CalledProcessError, ValueError):
        return []
    return [(f.get('testIdentifierString') or f.get('testName','?'), f.get('failureText','')) for f in summary.get('testFailures',[])]

def method_name(name):
    return name.rpartition('/')[2].rstrip('()')

def trust_log(run, device):
    """What the simulator's certificate service was doing: while it installs an update, every TLS connection waits."""
    with (run/'trustd.log').open('w') as output:
        subprocess.run(['xcrun','simctl','spawn',device,'log','show','--last','20m','--style','compact','--predicate',
                        'process == "trustd" AND subsystem == "com.apple.securityd" AND category IN {"validupdate", "pinningDb", "OTATrust"}'],
                       stdout=output,stderr=subprocess.STDOUT,timeout=120)

# XCTest's words when the system did not hand over the screen's contents in time. The app may be fine.
SCREEN_READ_TIMEOUT = 'Timed out while evaluating UI query'

class ScreenReadTimeout(Exception):
    """Every failed test failed only on reading the screen; tests holds what to run again."""
    def __init__(self, tests):
        super().__init__(', '.join(tests))
        self.tests = tests

def annotate(level, title, text):
    if os.environ.get('GITHUB_ACTIONS'):
        message = text.replace('%','%25').replace('\r','%0D').replace('\n','%0A')
        print(f'::{level} title={title}::{message}', flush=True)

def report(run, selected, problem=None, device=None, level='error'):
    """Name what failed and leave its screenshots as plain files, so nobody needs Xcode to read a red run."""
    bundle = run/'test.xcresult'
    found = failures(bundle) if bundle.exists() else []
    for name, text in found:
        print(f'FAILED {name}: {text}', flush=True)
        annotate(level, name, text)
    if not found:
        text = f'{problem or "xcodebuild stopped before a test could report"}. Requested: {", ".join(selected) or "whole suite"}'
        print(f'FAILED {text}', flush=True)
        annotate(level, 'iPhone UI tests', text)
    if device:
        try:
            trust_log(run, device)
        except subprocess.SubprocessError as error:
            print(f'The certificate service log could not be read: {error}', flush=True)
    for log in sorted(run.glob('*.log')):
        if found and log.name == 'build.log':
            continue
        text = log.read_text(errors='replace')
        for line in text.splitlines():
            if '.swift:' in line and ' error: ' in line:
                print(line, flush=True)
        if log.name == 'test.log' and found:
            for name in dict.fromkeys(name for name, _ in found):
                method = method_name(name)
                # From this test's start to the next one's.
                section = re.split(r"(?m)^Test Case '-\[", text.partition(f" {method}]' started")[2])[0]
                # XCTest writes every step as "t = 12.34s Tap ...": the last ones say where the flow stopped.
                steps = [line for line in section.splitlines() if re.match(r'\s*t =', line) and not re.search(r'Checking |Capturing element', line)]
                if steps:
                    print(f'--- last steps of {method}\n' + '\n'.join(steps[-40:]), flush=True)
                else:  # It failed before it started, such as when the runner app did not launch.
                    print(f'--- end of {log.name}\n' + '\n'.join(text.splitlines()[-40:]), flush=True)
                # The test prints the element tree in its tear-down: the texts are what the screen said.
                screen = re.findall(r"StaticText, .*?label: '(.*?)'", section.rpartition('Tear Down')[2])
                if screen:
                    print('--- texts on screen\n' + '\n'.join(dict.fromkeys(screen)), flush=True)
        else:
            print(f'--- end of {log.name}\n' + '\n'.join(text.splitlines()[-40:]), flush=True)
    export_screenshots(run, bundle, device)

def export_screenshots(run, bundle, device):
    shots = run/'screenshots'
    try:
        if bundle.exists():
            subprocess.run(['xcrun','xcresulttool','export','attachments','--path',bundle,'--output-path',shots],stdout=subprocess.DEVNULL,timeout=120)
        shots.mkdir(exist_ok=True)
        for video in [*shots.glob('*.mp4'), *shots.glob('*.mov')]:
            video.unlink()
        # Exported files carry generated names; the manifest has the ones the test gave.
        manifest = shots/'manifest.json'
        entries = json.loads(manifest.read_text()) if manifest.exists() else []
        for number, item in enumerate(a for test in entries for a in test.get('attachments',[])):
            file = shots/item.get('exportedFileName','')
            if file.is_file():
                file.rename(shots/f'{number:02d} {re.sub(r"[^A-Za-z0-9._ -]+","_",item.get("suggestedHumanReadableName") or file.name)}')
    except (subprocess.SubprocessError, OSError, ValueError) as error:
        print(f'Screenshots are incomplete: {error}', flush=True)
    if device:
        try:
            # A run that was cut off never reaches the test's own screenshot.
            shots.mkdir(exist_ok=True)
            sim('io',device,'screenshot',shots/'simulator at the end.png')
        except (subprocess.SubprocessError, OSError) as error:
            print(f'No picture of the simulator: {error}', flush=True)
    print(f'Screenshots: {shots}, {len(list(shots.glob("*.png"))) if shots.exists() else 0} pictures', flush=True)

def cut_off(error):
    """The reason to print when no test could report."""
    return f'xcodebuild was still running after {error.timeout:.0f}s and was stopped' if isinstance(error, subprocess.TimeoutExpired) else None

def xcodebuild(run, log, action, device, *extra, env=None, timeout=600):
    args = ['xcodebuild','-project','ios/Melo.xcodeproj','-scheme','MeloConnectionUITests','-configuration','Debug',
            '-destination','id='+device,*extra,'CODE_SIGN_IDENTITY=-','ONLY_ACTIVE_ARCH=YES','COMPILER_INDEX_STORE_ENABLE=NO',action]
    if os.environ.get('MELO_UI_DERIVED_DATA'):
        args[1:1] = ['-derivedDataPath',os.environ['MELO_UI_DERIVED_DATA']]
    with (run/log).open('w') as output:
        subprocess.run(args,cwd=ROOT,env={**os.environ,**(env or {})},stdout=output,stderr=subprocess.STDOUT,timeout=timeout,check=True)

def run_tests(run, device, selected, rerun=False, ready_marker=None):
    chat = not selected or CHAT_FLOW in selected
    voice = not selected or VOICE_FLOW in selected
    with step('Boot the simulator'):
        try:
            sim('bootstatus',device,'-b')
        except subprocess.SubprocessError:
            report(run, selected, 'The simulator did not boot')
            raise
    with tempfile.TemporaryDirectory() as tmp, Service(('127.0.0.1',0),Provider) as server:
        folder = Path(tmp)
        certificate(folder)
        with step('Trust the local certificate'):
            try:
                sim('keychain',device,'add-root-cert',folder/'ca.crt')
            except subprocess.SubprocessError:
                report(run, selected, 'The simulator did not accept the local certificate')
                raise
        if ready_marker is not None:
            ready_marker.touch(exist_ok=False)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(folder/'host.crt', folder/'host.key')
        server.socket = tls.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
        server.receipts = []
        server.asked = []
        server.log = []
        server.release = threading.Semaphore(0)
        thread = threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            env = {'TEST_RUNNER_MELO_CONNECTION_QA_URL':'https://127.0.0.1:'+str(server.server_port)+'/v1'}
            # XCTest ends a stuck test itself, by name, before this script has to stop xcodebuild.
            extra = ['-test-timeouts-enabled','YES','-maximum-test-execution-time-allowance','420',
                     '-parallel-testing-enabled','NO','-collect-test-diagnostics','never','-resultBundlePath',str(run/'test.xcresult'),
                     *(f'-only-testing:{SUITE}/{name}' for name in selected)]
            with step('Run UI tests'), (voice_provider(folder) if voice else nullcontext()) as voice_url:
                if voice_url:
                    env['TEST_RUNNER_MELO_VOICE_QA_URL'] = voice_url
                try:
                    try:
                        xcodebuild(run,'test.log','test-without-building',device,*extra,env=env,timeout=900 if selected else 3600)
                    finally:
                        (run/'receipts.json').write_text(json.dumps(server.receipts)+'\n')
                        (run/'asked.json').write_text(json.dumps(server.asked, ensure_ascii=False, indent=1))
                        (run/'service.log').write_text('\n'.join(server.log)+'\n')
                except subprocess.SubprocessError as error:
                    found = failures(run/'test.xcresult')
                    # A run that was cut off, or that sent a wrong credential, is never excused as a timeout.
                    timed_out = (isinstance(error, subprocess.CalledProcessError) and bool(found)
                                 and all(SCREEN_READ_TIMEOUT in text for _, text in found) and all(ok for _, ok in server.receipts))
                    report(run, selected, cut_off(error), device, 'warning' if rerun and timed_out else 'error')
                    if rerun and timed_out:
                        # The flows whose requests are checked after a clean run must be in the re-run to be checked.
                        flows = [CHAT_FLOW]*chat + [VOICE_FLOW]*voice
                        raise ScreenReadTimeout(list(dict.fromkeys([*(method_name(name) for name, _ in found), *flows]))) from error
                    raise
            if chat:
                if {k for k,ok in server.receipts if ok} != {'probe','chat'} or not all(ok for _,ok in server.receipts):
                    report(run, selected, f'{CHAT_FLOW} passed on screen, but the mock service received {server.receipts}')
                    raise SystemExit(1)
                print('Native UI saved and reopened. The provider accepted the saved credential for the probe and the chat.',flush=True)
        finally:
            server.shutdown()
            thread.join()

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--only', action='append', default=[], metavar='TEST', help='run this test of ConnectionSaveTests; repeatable')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--prepare', action='store_true', help='build once and issue a fresh readiness marker')
    mode.add_argument('--prepared', action='store_true', help='use this run’s prepared build on a new simulator')
    args = parser.parse_args()
    selected = args.only
    if args.prepare or args.prepared:
        derived = Path(os.environ.get('MELO_UI_DERIVED_DATA', ''))
        if not derived.is_absolute() or derived.is_symlink():
            parser.error('A dedicated absolute MELO_UI_DERIVED_DATA is required')
        ticket = os.environ.get('MELO_UI_BUILD_TICKET')
        marker = Path(ticket) if ticket else derived/'melo-ui-ready'
        if not marker.is_absolute() or marker.is_symlink():
            parser.error('Invalid UI preparation marker')
        if args.prepare and (selected or marker.exists() or (not ticket and derived.exists())):
            parser.error('--prepare needs a fresh marker and no test selection')
        if args.prepared and len(selected) != 1:
            parser.error('--prepared runs one selected flow per simulator')
    known = set(re.findall(r'func (test\w+)\(', (ROOT/'ios/UITests/ConnectionSaveTests.swift').read_text()))
    if set(selected) - known:
        parser.error(f'unknown test: {", ".join(sorted(set(selected)-known))}')
    evidence = ROOT/'.tmp'/'key-save-ui-results'
    evidence.mkdir(parents=True, exist_ok=True)
    run = Path(tempfile.mkdtemp(prefix='run-',dir=evidence))
    print(run, flush=True)
    runtimes = [r for r in json.loads(sim('list','runtimes','-j'))['runtimes'] if r.get('isAvailable') and '.iOS-' in r['identifier']
                # The newest one, or the one named: a new simulator of another version can take twice the disk space.
                and r['version'].startswith(os.environ.get('MELO_UI_IOS_VERSION',''))]
    runtime = max(runtimes, key=lambda r:tuple(map(int,r['version'].split('.'))))['identifier']
    if args.prepared and (not marker.is_file() or marker.read_text() != json.dumps([runtime, str(derived)])):
        parser.error('No completed UI build for this simulator runtime')
    # For interruptible local runs, finish obtaining the device ID before
    # unwinding, and never interrupt shutdown/delete halfway through.
    managed = args.prepare or args.prepared
    creating = True
    cancelled = False
    def cancel(signum, frame):
        nonlocal cancelled
        cancelled = True
        if not creating:
            raise SystemExit(128 + signum)
    if managed:
        signal.signal(signal.SIGTERM, cancel)
        signal.signal(signal.SIGINT, cancel)
    device = sim('create','Melo isolated connection save UI','iPhone 17',runtime)
    try:
        creating = False
        if cancelled:
            raise SystemExit('UI validation cancelled')
        # Boot after compiling: side by side, a three-core CI Mac took two to three times as long.
        if not args.prepared:
            with step('Build app and UI tests'):
                try:
                    xcodebuild(run,'build.log','build-for-testing',device)
                except subprocess.SubprocessError as error:
                    report(run, selected, cut_off(error))
                    raise
            if args.prepare:
                with marker.open('x') as ready:
                    ready.write(json.dumps([runtime, str(derived)]))
                return
        try:
            ready_marker = marker.parent/'booted' if args.prepared and ticket else None
            run_tests(run, device, selected, rerun=True, ready_marker=ready_marker)
        except ScreenReadTimeout as error:
            # One recorded re-run on an erased simulator, as the JavaScript stage does for pure timeouts.
            # Anything else a test finds wrong fails at once, and so does a second timeout.
            annotate('warning', 'iPhone UI tests', f'The system did not hand over the screen in time ({error}). Running again on an erased simulator.')
            print(f'RE-RUN {error}', flush=True)
            if os.environ.get('GITHUB_OUTPUT'):
                with open(os.environ['GITHUB_OUTPUT'],'a') as output:
                    output.write('rerun=true\n')
            try:
                sim('shutdown',device)
            except subprocess.SubprocessError:
                pass  # It may be down already; erasing decides.
            try:
                sim('erase',device)
            except subprocess.SubprocessError:
                annotate('error', 'iPhone UI tests', 'The simulator could not be erased for the re-run')
                raise
            again = run/'rerun'
            again.mkdir()
            run_tests(again, device, error.tests)
    finally:
        if managed:
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            signal.signal(signal.SIGINT, signal.SIG_IGN)
        for action in (['delete'] if args.prepare else ['shutdown','delete']):
            try:
                sim(action,device)
            except subprocess.SubprocessError as error:
                print(f'Simulator clean-up: {error}', flush=True)
                if managed and action == 'delete':
                    raise

if __name__ == '__main__':
    main()
