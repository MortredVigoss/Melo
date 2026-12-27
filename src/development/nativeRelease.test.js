import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { developmentCheckpoint } from './checkpoint.js';

const worker = fileURLToPath(new URL('./release/', import.meta.url));

test('mobile release checkpoint reports partial device success without exposing host controls', () => {
  const job = { id:'dev_fixture', agentId:'main', revision:7, goal:'update', commands:[], updatedAt:'2026-01-01', status:'awaiting_merge' };
  const releases = ['completed','waiting'].map((phase,i) => ({
    phase, target:i ? 'iphone' : 'mac', revision:2, updatedAt:'2026-02-01', device:'private-udid', detail:'/private/secret',
  }));
  const row = developmentCheckpoint(job,releases);
  assert.equal(row.status,'blocked');
  assert.equal(row.needsApproval,false);
  assert.match(row.checkpoint,/Mac · 覆盖完成/);
  assert.match(row.checkpoint,/iPhone · 需要处理/);
  assert.doesNotMatch(JSON.stringify(row),/private-udid|private\/secret/);
  assert.equal(developmentCheckpoint(job,[releases[0]]).status,'done');
});

test('release acceptance rejects external links and handles iOS build number rollover', () => {
  // Only the archive parser and the build-number allocator run here, on synthetic input.
  execFileSync('python3',['-IB','-c',`
import io, sys, tarfile, tempfile
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from build import extract,next_build
assert next_build('54','54.99.99') == '55.0.0'
with tempfile.TemporaryDirectory() as tmp:
 root = Path(tmp)
 archive = root/'input.tgz'
 with tarfile.open(archive,'w:gz') as tar:
  link = tarfile.TarInfo('Melo.app/escape')
  link.type = tarfile.SYMTYPE
  link.linkname = '../../outside'
  tar.addfile(link)
 try:
  extract(archive,root)
 except ValueError:
  pass
 else:
  raise AssertionError('external symlink accepted')
`, worker]);
});

// No Xcode, Keychain, network or device. Every profile and cache is synthetic.
function signingFixture(testCode) {
  execFileSync('python3', ['-IB', '-c', `
import sys, tempfile, unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, sys.argv[1])
import build
case = unittest.TestCase()
issued = datetime.now(timezone.utc).replace(microsecond=0)
week = timedelta(days=7)
device, bundle, team = 'UNIT-PHONE', 'org.example.fixture', 'UNITTEAM'
entitlements = {'com.apple.developer.team-identifier': team,
                'application-identifier': team + '.' + bundle, 'get-task-allow': True}
def profile(name, start):
    return {'UUID': name, 'CreationDate': start.replace(tzinfo=None),
            'ExpirationDate': (start + week).replace(tzinfo=None),
            'TeamIdentifier': [team], 'ProvisionedDevices': [device],
            'LocalProvision': True, 'TimeToLive': 7, 'Entitlements': entitlements}
old = profile('profile-a', issued-timedelta(days=4))
new = profile('profile-b', issued)
${testCode}
`, worker], { timeout: 15000 });
}

test('personal renewal uses issue date, profile identity and remaining time even after an approval delay', () => {
  signingFixture(`
deadline = issued + timedelta(hours=1)
accepted = build.require_renewal(new, old, issued, now=deadline)
assert datetime.fromisoformat(accepted['expires']) == issued + week
with case.assertRaises(ValueError):
    build.require_renewal(new, old, issued, now=deadline + timedelta(seconds=1))
for wrong in (old, dict(old, UUID='renamed'), dict(new, UUID='PROFILE-A'),
              dict(new, LocalProvision=False), dict(new, UUID=''),
              profile('stale', issued-timedelta(seconds=1)),
              profile('future', issued+timedelta(seconds=1))):
    with case.assertRaises(ValueError):
        build.require_renewal(wrong, old, issued, now=issued)
# A different identifier cannot make a profile with the old expiry a renewal.
with case.assertRaises(ValueError):
    build.require_renewal(new, dict(old, ExpirationDate=new['ExpirationDate']), issued, now=issued)
`);
});

test('personal signing preserves implicit keychain access and refuses changes of team, device or signed rights', () => {
  signingFixture(`
assert 'keychain-access-groups' not in entitlements
build.profile_identity(new, bundle, entitlements, device.lower())
for wrong in (dict(new, TeamIdentifier=['ELSE']), dict(new, ProvisionedDevices=['OTHER']),
              dict(new, Entitlements={**entitlements,'application-identifier':team+'.*'}),
              dict(new, Entitlements={**entitlements,'get-task-allow':False})):
    with case.assertRaises(ValueError):
        build.profile_identity(wrong, bundle, entitlements, device)
prior = (bundle, entitlements, old)
def verify(candidate):
    with patch.object(build, 'phone_identity', side_effect=[prior,candidate]):
        return build.check_signed_update(Path('next'), Path('before'), device, issued)
assert verify((bundle, entitlements, new))['expires']
for wrong in ((bundle, entitlements, old),
              ('other.app', entitlements, new),
              (bundle, {**entitlements,'keychain-access-groups':['extra']}, new),
              (bundle, {**entitlements,'get-task-allow':False}, new)):
    with case.assertRaises(ValueError):
        verify(wrong)
`);
});

test('cache isolation targets only the matching Personal Team app and restores on success, failure or filename collision', () => {
  signingFixture(`
from contextlib import nullcontext
unrelated = {
    'other-team': dict(old, TeamIdentifier=['ELSE']),
    'other-app': dict(old, Entitlements={'application-identifier':team+'.another'}),
    'wildcard': dict(old, Entitlements={'application-identifier':team+'.*'}),
    'paid': dict(old, LocalProvision=False)
}
for outcome in ['success','failure','same-name']:
    with tempfile.TemporaryDirectory() as path:
        root = Path(path).resolve()
        archive = root/'backups'
        caches = [root/'current', root/'legacy']
        for cache in caches:
            cache.mkdir()
            for name in ['personal', *unrelated]:
                (cache/(name+'.mobileprovision')).write_text(name)
            (cache/'linked.mobileprovision').symlink_to(cache/'paid.mobileprovision')
        def read_fixture(file):
            assert not file.is_symlink()
            return old if file.stem=='personal' else unrelated[file.stem]
        def checked():
            for cache in caches:
                assert (cache/'linked.mobileprovision').is_symlink()
                for name in unrelated:
                    assert (cache/(name+'.mobileprovision')).read_text()==name
        with patch.object(build,'read_profile',read_fixture):
            with case.assertRaises(RuntimeError) if outcome=='failure' else nullcontext():
                with build.renew_profiles(bundle,team,caches=caches,archive=archive):
                    checked()
                    assert all(not (cache/'personal.mobileprovision').exists() for cache in caches)
                    if outcome=='failure':
                        raise RuntimeError('simulated build failure')
                    if outcome=='same-name':
                        (caches[0]/'personal.mobileprovision').write_text('fresh')
        checked()
        for index,cache in enumerate(caches):
            expected = 'fresh' if index==0 and outcome=='same-name' else 'personal'
            assert (cache/'personal.mobileprovision').read_text()==expected
        assert any(f.read_text()=='personal' for f in archive.rglob('*.mobileprovision'))
`);
});

test('RSI obtains the personal profile from a controller-owned signing target, never from the candidate or previous app', () => {
  signingFixture(`
import plistlib
with tempfile.TemporaryDirectory() as root:
    base=Path(root)
    original=base/'enrolled.app'
    app=base/'candidate.app'
    original.mkdir()
    app.mkdir()
    (original/'embedded.mobileprovision').write_bytes(b'previous')
    def xcode(project,derived,identity,teamID,developer):
        assert base not in project.parents
        assert identity == bundle and teamID == team
        entries=plistlib.loads((project/'project.pbxproj').read_bytes())['objects']
        assert not any(item.get('isa')=='PBXShellScriptBuildPhase' for item in entries.values())
        assert not any(str(app) in str(item) for item in entries.values())
        target=derived/'Build/Products/Release-iphoneos/Melo.app'
        target.mkdir(parents=True)
        (target/'embedded.mobileprovision').write_bytes(b'fresh')
        return issued
    cfg={'developer':'unused','iphoneIdentity':'fixture'}
    with patch.object(build,'phone_identity',return_value=(bundle,entitlements,old)), patch.object(build,'managed_build',side_effect=xcode), patch.object(build,'run') as sign:
        with patch.object(build,'check_signed_update',side_effect=ValueError('expired')):
            with case.assertRaises(ValueError):
                build.sign_candidate(app,original,cfg,device,base)
            sign.assert_not_called()
            assert not (app/'embedded.mobileprovision').exists()
        with patch.object(build,'check_signed_update',return_value={'expires':'new'}) as gate:
            record=build.sign_candidate(app,original,cfg,device,base)
            assert record['expires']=='new'
            assert gate.call_count==2 and gate.call_args.args[0]==app
            assert (app/'embedded.mobileprovision').read_bytes()==b'fresh'
            assert (original/'embedded.mobileprovision').read_bytes()==b'previous'
            sign.assert_called_once()
`);
});

test('RSI and regular install re-check after backup: no installation when the profile window closes', () => {
  signingFixture(`
from contextlib import ExitStack
import phone, common, plistlib
with tempfile.TemporaryDirectory() as tmp:
    folder = Path(tmp)
    app, original = folder/'candidate', folder/'old'
    for i,path in enumerate((original, app)):
        path.mkdir()
        (path/'Info.plist').write_bytes(plistlib.dumps(dict(CFBundleShortVersionString='1',CFBundleVersion=str(i+1),CFBundleExecutable='Melo')))
    req={'digest':'a'*64,'device':device}
    cfg={'iphoneOriginal':str(original),'iphoneBundle':bundle}
    current={'version':'1','bundleVersion':'1'}
    stages=[]
    with ExitStack() as stack:
        def mock(module, name, **kwargs):
            return stack.enter_context(patch.object(module,name,**kwargs))
        mock(phone,'baseline',return_value=original)
        mock(build,'phone_identity',return_value=(bundle,entitlements,old))
        mock(phone,'installed',return_value=current)
        stop=mock(phone,'quiesce')
        capture=mock(phone,'capture',return_value={'fake':'ok'})
        deploy=mock(phone,'ctl')
        # An old package or one lacking an attestation stops before quiescing the installed app.
        with case.assertRaises(ValueError):
            phone.deploy(folder,req,cfg,app,stages.append)
        assert not stop.called and not deploy.called
        mock(phone,'check_install_profile',side_effect=[{},ValueError('nearly expired')])
        with case.assertRaisesRegex(ValueError,'nearly expired'):
            phone.deploy(folder,req,cfg,app,stages.append,original=original)
        assert stop.call_count==1 and capture.call_count==2
        assert not deploy.called and 'installing' not in stages
        assert not (folder/'install-intent.json').exists()
`);
});
