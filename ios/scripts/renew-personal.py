#!/usr/bin/env python3
"""Build, check or explicitly install a personal iPhone package."""
import argparse
import datetime
import os
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'src/development/release'))
from common import CONFIG, output, plist, read, require, save
from build import check_signed_update, managed_build, phone_identity, read_profile, require_renewal


def install(app, original, device, result):
    """Freeze the checked package before waiting for approval, then use the RSI backup gate."""
    from common import ROOT as control, lock, verified_copy, seal
    from controller import confirm
    from phone import deploy
    from tempfile import mkdtemp
    bundle = plist(original/'Info.plist')['CFBundleIdentifier']
    with lock(control/('device-'+device+'.lock')):
        folder = Path(mkdtemp(prefix='personal-', dir=control))
        shelf = folder/'artifacts'/result['digest']
        shelf.mkdir(parents=True)
        frozen = shelf/'Melo.app'
        verified_copy(app,frozen)
        require(seal(frozen)==result['digest'],'签名产物已变化')
        save(shelf/'renewal.json',result)
        req={'target':'iphone','head':result['build'],'device':device,'digest':result['digest']}
        confirm(req,'install')
        def stage(phase):
            print(phase,flush=True)
        # The explicitly checked baseline must be the one compared to the device.
        cfg={'iphoneBundle':bundle,'iphoneOriginal':str(original)}
        receipt=deploy(folder,req,cfg,frozen,stage,original=original)
        save(folder/'completed.json',receipt)
        print('iPhone update verified. Profile expires',receipt['profileExpires'])


def main():
    parser = argparse.ArgumentParser(description=__doc__,allow_abbrev=False)
    parser.add_argument('--project-root', type=Path, default=ROOT)
    parser.add_argument('--derived', type=Path)
    parser.add_argument('--build', type=int)
    parser.add_argument('--original-app', type=Path)
    parser.add_argument('--device-file', type=Path)
    action = parser.add_mutually_exclusive_group()
    action.add_argument('--verify-only', action='store_true')
    action.add_argument('--install', action='store_true', help='Renew, build and ask macOS for confirmation before in-place installation')
    args = parser.parse_args()
    project = args.project_root.resolve()/'ios/Melo.xcodeproj'
    derived = (args.derived or project.parent/'build-signed').resolve()
    target = derived/'Build/Products/Release-iphoneos/Melo.app'
    proof = derived/'personal-signing.json'
    config = read(CONFIG) if CONFIG.is_file() else {}
    device = args.device_file.read_text().strip() if args.device_file else ''
    if device:
        require(re.fullmatch('[a-zA-Z0-9-]+',device),'设备号无效')
    old = args.original_app
    if not old and config.get('iphoneOriginal'):
        from phone import baseline
        old = baseline(config,device) if device else Path(config['iphoneOriginal'])
    if args.install:
        require(old and device and args.build, '覆盖安装需要原签名包、指定手机和新构建号')
    require(sys.platform=='darwin','个人团队签名只支持 macOS')
    # Only the application target may select the team and bundle. UI-test
    # targets and other products can have independent identifiers.
    import json
    objects=json.loads(output(['/usr/bin/plutil','-convert','json','-o','-',project/'project.pbxproj']))['objects']
    targets=[v for v in objects.values() if v.get('productType')=='com.apple.product-type.application' and v.get('name')=='Melo']
    require(len(targets)==1,'需要唯一的 Melo 应用目标')
    configs=objects[targets[0]['buildConfigurationList']]['buildConfigurations']
    releases=[objects[c]['buildSettings'] for c in configs if objects[c]['name']=='Release']
    require(len(releases)==1,'未找到唯一的 Release 配置')
    team,bundle=releases[0].get('DEVELOPMENT_TEAM'),releases[0].get('PRODUCT_BUNDLE_IDENTIFIER')
    require(team and bundle,'请先在 Xcode 配置个人团队和应用标识')
    if old:
        old = old.resolve(strict=True)
        require(old != target.resolve(), '原包和输出路径必须分开')
        if args.install:
            previous = plist(old/'Info.plist')['CFBundleVersion']
            require(args.build > int(previous.split('.')[0]),'请选择更高的新构建号')
        if not device:
            devices = read_profile(old/'embedded.mobileprovision').get('ProvisionedDevices',[])
            require(len(devices)==1,'请用 --device-file 指定原手机')
            device = devices[0]
        prior_bundle,ent,prior = phone_identity(old,device,previous=True)
        require(prior.get('LocalProvision') is True, '此入口仅用于个人团队')
        require(prior_bundle==bundle and ent['com.apple.developer.team-identifier']==team,'目标团队或应用与原包不符')
    else:
        prior={}
    if args.verify_only:
        receipt=read(proof)
        started=datetime.datetime.fromisoformat(receipt['started'])
    else:
        started=managed_build(project,derived,bundle,team,args.build)
    info=plist(target/'Info.plist')
    if args.build is not None:
        require(str(args.build)==info['CFBundleVersion'],'构建号不一致')
    if old:
        dates=check_signed_update(target,old,device,started)
    else:
        profile=read_profile(target/'embedded.mobileprovision')
        require(profile.get('LocalProvision') is True and profile.get('ProvisionedDevices'),'没有取得个人团队描述文件')
        identity=phone_identity(target,device or profile['ProvisionedDevices'][0])
        require(identity[0]==bundle and identity[1]['com.apple.developer.team-identifier']==team,'工程签名身份不符')
        dates=require_renewal(profile,prior,started)
    from common import seal
    result=dict(started=started.isoformat(),build=info['CFBundleVersion'],digest=seal(target),**dates)
    if args.verify_only:
        require(receipt==result,'安装包与续签回执不一致')
    else:
        save(proof,result)
    print('Verified new personal profile. Issued',dates['issued'],'expires',dates['expires'],'build',result['build'],flush=True)
    if args.install:
        install(target,old,device,result)


if __name__=='__main__':
    os.umask(0o077)
    main()
