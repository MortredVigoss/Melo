"""A controller-supplied worker. One disposable macOS account/VM per native build."""
import base64
import json
import fcntl
import platform
import os
import plistlib
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path

def phase(value):
    print("@melo-phase " + value, file=sys.stderr, flush=True)

def run(*argv, timeout=45):
    with tempfile.TemporaryFile() as log:
        result = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                timeout=timeout, start_new_session=False)
        end = log.tell()
        log.seek(max(0, end - (8000 if result.returncode else 4 * 1024 * 1024)))
        output = log.read().decode(errors="replace").strip()
        if result.returncode:
            raise ValueError(f"{Path(argv[0]).name} {result.returncode}: {output}")
        if end > 4 * 1024 * 1024 and 'xcodebuild' not in argv:
            raise ValueError("Command output exceeded capture limit")
        return output

def sim(*args, timeout=45):
    return run("/usr/bin/xcrun", "simctl", *args, timeout=timeout)

def owned(name):
    data = json.loads(sim("list", "devices", "-j"))
    matches = [row for group in data["devices"].values() for row in group if row["name"] == name]
    if len(matches) > 1:
        raise ValueError("Duplicate simulator identity; inspect the development device set")
    return matches[0] if matches else None

def assert_text(value, limit=256):
    if not isinstance(value, str) or not value or len(value) > limit or "\0" in value or value.startswith("-"):
        raise ValueError("Invalid control selector or text")
    return value

def build(root, local_build=False):
    # This path is reachable only in the designated disposable macOS builder.
    src = Path(tempfile.mkdtemp(prefix="source-", dir=root))
    try:
        total = count = 0
        phase("receiving-source")
        with tarfile.open(fileobj=sys.stdin.buffer, mode="r|gz") as archive:
            for member in archive:
                count += 1
                parts = Path(member.name).parts
                if not parts or parts[0] != "ios" or ".." in parts or count > 50000:
                    raise ValueError("Invalid iOS source archive")
                dest = src / member.name
                if member.isdir():
                    dest.mkdir(parents=True, exist_ok=True)
                elif member.isfile():
                    total += member.size
                    if total > 180 * 1024 * 1024:
                        raise ValueError("Simulator source archive is too large")
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    with dest.open("xb") as output:
                        shutil.copyfileobj(archive.extractfile(member), output)
                else:
                    raise ValueError("Unsupported source archive entry")
        products = root / "products"
        # Build from scratch: a previous product must never satisfy a failed build.
        shutil.rmtree(products, ignore_errors=True)
        phase("compiling")
        args = ["/usr/bin/xcrun", "xcodebuild", "-project", str(src / "ios/Melo.xcodeproj"),
            "-target", "Melo", "-configuration", "Debug", "-sdk", "iphonesimulator",
            "SYMROOT=" + str(products), "OBJROOT=" + str(src / "obj"),
            "CODE_SIGNING_ALLOWED=NO", "build"]
        if local_build:
            sys.path.insert(0,str(Path(__file__).resolve().parent/'release'))
            from local_build import command, CONFIG, read
            config = read(CONFIG)
            # Only this candidate build directory is writable. Keep the pool lease outside it.
            build_root = src
            products = src/"products"
            args = [("SYMROOT="+str(products)) if arg.startswith("SYMROOT=") else arg for arg in args]
            argv,env = command(build_root,config["seed"],config["developer"],args,Path(__file__))
            from build import sandbox_run
            sandbox_run(argv,env,src,subprocess.DEVNULL,sys.stderr,timeout=720)
            # Move the product outside the temporary source only after the child exits.
            preserved = root/"products"
            require_app = products/"Debug-iphonesimulator"/"Melo.app"
            if require_app.is_symlink() or require_app.resolve() != require_app or not require_app.is_dir():
                raise ValueError("Invalid simulator build product")
            for parent, dirs, files in os.walk(require_app):
                for name in dirs + files:
                    item = Path(parent)/name
                    if item.is_symlink() and require_app not in item.resolve(strict=True).parents:
                        raise ValueError("Simulator bundle links outside its build product")
            products.rename(preserved)
            products = preserved
        else:
            run(*args, timeout=720)
        return products / "Debug-iphonesimulator" / "Melo.app"
    finally:
        shutil.rmtree(src)

def perform(req):
    job = req["job"]
    if not re.fullmatch(r"dev_[0-9a-f-]{36}", job):
        raise ValueError("Invalid development job")
    root = Path(req["root"]) if req["mode"] == "local" else Path.home() / "Library/Caches/MeloDevelopment" / job
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    action = req["action"]
    if req["mode"] == "worker" and not req.get("localBuild"):
        if req.get("controllerBoot") and run("/usr/sbin/sysctl", "-n", "kern.bootsessionuuid") == req["controllerBoot"]:
            raise ValueError("Candidate builds require a separate macOS VM or build Mac")
        if platform.system() != "Darwin" or not (Path.home() / ".melo-disposable-worker").is_file():
            raise ValueError("Configure a disposable macOS account with ~/.melo-disposable-worker")
    # SSH disconnects can outlive the local client. The next action reconciles with
    # the same worker lease before touching device state.
    lease = (root.parent / (job + ".simulator.lock")).open("a")
    try:
        fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise ValueError("Previous simulator operation is still running")
    name = "Melo Development " + job
    row = owned(name)
    axe = next((p for p in [str(Path.home() / "Library/Application Support/Melo/DevelopmentTools/AXe-v2.2.0/axe"), "/opt/homebrew/bin/axe", "/usr/local/bin/axe"] if os.access(p, os.X_OK)), None)
    if req["mode"] == "worker" and action != "status":
        # Jobs share an account only while the operator is running a batch.
        # A second job cannot take over the first job's running simulator.
        pool_lock = (root.parent / ".simulator-pool.lock").open("a")
        fcntl.flock(pool_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        owner = root.parent / ".simulator-owner"
        active = owner.read_text().strip() if owner.exists() else ""
        if active and active != job:
            if action == "close" and not row:
                return {"state": "closed"}
            raise ValueError("Isolated Mac worker is occupied by another job")
        if action == "prepare":
            owner.write_text(job)
    if action == "status":
        return {"state": row["state"] if row else "absent", "controlsAvailable": bool(axe)}
    if action == "close":
        if row:
            sim("delete", row["udid"], timeout=90)
        if owned(name):
            raise ValueError("Simulator cleanup could not be confirmed")
        if req["mode"] == "worker":
            shutil.rmtree(root)
            if owner.exists() and owner.read_text().strip() == job:
                owner.unlink()
        return {"state": "closed"}
    if action == "prepare":
        app = build(root, req.get("localBuild", False)) if req["mode"] == "worker" else Path(req["app"])
        with (app / "Info.plist").open("rb") as file:
            plist = plistlib.load(file)
        if plist.get("DTPlatformName") != "iphonesimulator" and "iPhoneSimulator" not in plist.get("CFBundleSupportedPlatforms", []):
            raise ValueError("Choose an iPhone Simulator application build")
        bundle = assert_text(plist["CFBundleIdentifier"])
        if not row:
            phase("creating-simulator")
            types = json.loads(sim("list", "devicetypes", "-j"))["devicetypes"]
            iphones = [t for t in types if t["name"].startswith("iPhone")]
            if not iphones:
                raise ValueError("No iPhone simulator device type installed")
            # A failed incompatible device type does not warrant touching a user's existing simulator.
            sim("create", name, iphones[-1]["identifier"])
            row = owned(name)
        udid = row["udid"]
        if row["state"] != "Booted":
            phase("booting")
            sim("bootstatus", udid, "-b", timeout=180)
        phase("installing-simulator-app")
        sim("install", udid, str(app), timeout=120)
        phase("launching")
        launch = sim("launch", "--terminate-running-process", udid, bundle)
        return {"state": "launched", "app": bundle, "launch": launch, "controlsAvailable": bool(axe)}
    if not row or row["state"] != "Booted":
        raise ValueError("Prepare this job's simulator first")
    udid = row["udid"]
    if action == "screenshot":
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            image = Path(tmp) / "screen.jpg"
            sim("io", udid, "screenshot", "--type=jpeg", str(image))
            if image.stat().st_size > 3 * 1024 * 1024:
                raise ValueError("Screenshot exceeded evidence limit")
            return {"jpeg": base64.b64encode(image.read_bytes()).decode("ascii")}
    if not axe:
        raise ValueError("Install AXe on the simulator Mac to inspect and interact with controls")
    if action == "tap":
        run(axe, "tap", "--id", assert_text(req.get("selector")), "--udid", udid)
    elif action == "swipe":
        points = req.get("points")
        if not isinstance(points, list) or len(points) != 4 or any(type(v) not in (int, float) or not 0 <= v <= 4096 for v in points):
            raise ValueError("Supply four simulator screen coordinates in points")
        run(axe, "swipe", "--start-x", str(points[0]), "--start-y", str(points[1]),
            "--end-x", str(points[2]), "--end-y", str(points[3]), "--udid", udid)
    elif action == "type":
        run(axe, "type", assert_text(req.get("text"), 1024), "--udid", udid)
    elif action not in ("inspect", "assert"):
        raise ValueError("Unknown simulator operation")
    tree = json.loads(run(axe, "describe-ui", "--udid", udid))
    if action == "assert":
        selector = assert_text(req.get("selector"))
        def contains(node):
            if isinstance(node, list):
                return any(contains(child) for child in node)
            if not isinstance(node, dict):
                return False
            return node.get("AXUniqueId") == selector or node.get("identifier") == selector or contains(node.get("children"))
        deadline = time.monotonic() + 10
        while not contains(tree):
            if time.monotonic() >= deadline:
                raise ValueError("Control is absent: " + selector)
            time.sleep(0.4)
            tree = json.loads(run(axe, "describe-ui", "--udid", udid, timeout=10))
        return {"observedControl": selector}
    serialized = json.dumps(tree, ensure_ascii=False)
    return {"accessibility": serialized[:48000], "truncated": len(serialized) > 48000}

if __name__ == "__main__":
    try:
        request = json.loads(sys.stdin.buffer.readline(64000))
        print(json.dumps(perform(request)), flush=True)
    except Exception as error:
        print(str(error), file=sys.stderr, flush=True)
        sys.exit(1)
