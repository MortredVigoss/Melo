#!/usr/bin/env python3
"""Exercise the saved key through the native UI, a cold launch and a chat on an isolated simulator."""
from contextlib import contextmanager
import http.server
import json
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[2]

def cmd(*args, **options):
    return subprocess.check_output([str(a) for a in args], text=True, cwd=ROOT, **options).strip()

def sim(*args):
    return cmd('xcrun', 'simctl', *args)

class Provider(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        allowed = (self.path == '/v1/chat/completions' and body.get('model') == 'melo-ui-fixture'
                   and self.headers.get('Authorization') == 'Bearer melo-ui-fixture-key')
        messages = body.get('messages', [])
        probe = any('2 + 2' in str(m.get('content')) for m in messages)
        answer = 'MELO_KEY_ACCEPTED' if probe else 'MELO_CHAT_ACCEPTED'
        self.server.receipts.append(('probe' if probe else 'chat', allowed))
        if allowed and body.get('stream') and not probe:
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            def event(value):
                self.wfile.write(('data: '+json.dumps(value)+'\n\n').encode())
                self.wfile.flush()
            event({'model':'melo-ui-fixture','choices':[{'index':0,'delta':{'content':'MELO_CHAT_'},'finish_reason':None}]})
            time.sleep(4)  # UI must expose the draft while the response is unfinished.
            event({'choices':[{'index':0,'delta':{'content':'ACCEPTED'},'finish_reason':'stop'}]})
            self.wfile.write(b'data: [DONE]\n\n'); self.wfile.flush()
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

def main():
    evidence = ROOT/'.tmp'/'key-save-ui-results'
    evidence.mkdir(parents=True, exist_ok=True)
    run = Path(tempfile.mkdtemp(prefix='run-',dir=evidence))
    print(run, flush=True)
    runtimes = [r for r in json.loads(sim('list','runtimes','-j'))['runtimes'] if r.get('isAvailable') and '.iOS-' in r['identifier']]
    runtime = max(runtimes, key=lambda r:tuple(map(int,r['version'].split('.'))))['identifier']
    device = sim('create','Melo isolated connection save UI','iPhone 17',runtime)
    try:
        sim('boot',device)
        sim('bootstatus',device,'-b')
        with tempfile.TemporaryDirectory() as tmp, http.server.ThreadingHTTPServer(('127.0.0.1',0),Provider) as server:
            folder = Path(tmp)
            certificate(folder)
            sim('keychain',device,'add-root-cert',folder/'ca.crt')
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(folder/'host.crt', folder/'host.key')
            server.socket = tls.wrap_socket(server.socket, server_side=True)
            server.receipts = []
            thread = threading.Thread(target=server.serve_forever,daemon=True)
            thread.start()
            try:
                url = 'https://127.0.0.1:'+str(server.server_port)+'/v1'
                args = ['xcodebuild','-project','ios/Melo.xcodeproj','-scheme','MeloConnectionUITests','-configuration','Debug','-destination','id='+device,'-parallel-testing-enabled','NO','-collect-test-diagnostics','never','-resultBundlePath',str(run/'test.xcresult'),'CODE_SIGN_IDENTITY=-','test']
                if os.environ.get('MELO_UI_DERIVED_DATA'):
                    args[1:1] = ['-derivedDataPath',os.environ['MELO_UI_DERIVED_DATA']]
                with voice_provider(folder) as voice_url, (run/'xcode.log').open('w') as log:
                    result = subprocess.run(args,cwd=ROOT,env={**os.environ,'TEST_RUNNER_MELO_CONNECTION_QA_URL':url,'TEST_RUNNER_MELO_VOICE_QA_URL':voice_url},stdout=log,stderr=subprocess.STDOUT,timeout=600)
                    result.check_returncode()
                (run/'receipts.json').write_text(json.dumps(server.receipts)+'\n')
                assert {k for k,ok in server.receipts if ok} == {'probe','chat'} and all(ok for _,ok in server.receipts), server.receipts
                print('Native UI saved and reopened. The provider accepted the saved credential for the probe and the chat.',flush=True)
            finally:
                server.shutdown()
                thread.join()
    finally:
        subprocess.run(['xcrun','simctl','shutdown',device],stdout=subprocess.DEVNULL)
        sim('delete',device)

if __name__ == '__main__':
    main()
