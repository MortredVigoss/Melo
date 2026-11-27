#!/bin/sh
# Install the optional simulator driver for this macOS user only.
set -eu
[ "$(uname -s)" = Darwin ] || { echo 'AXe requires macOS' >&2; exit 1; }
root="$HOME/Library/Application Support/Melo/DevelopmentTools"
version=v2.2.0
destination="$root/AXe-$version"
[ ! -e "$destination" ] || { echo "Already installed: $destination"; exit 0; }
mkdir -p "$root"
stage=$(mktemp -d "$root/.axe.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
archive="${1:-$stage/driver.tar.gz}"
if [ "$#" -eq 0 ]; then
  /usr/bin/curl -fLSs --retry 2 --max-time 120 -o "$archive" "https://github.com/cameroncooke/AXe/releases/download/$version/AXe-macOS-homebrew-$version.tar.gz"
fi
checksum=$(/usr/bin/shasum -a 256 "$archive" | /usr/bin/cut -d ' ' -f 1)
[ "$checksum" = 66a8696752fe14266a111a231510ac233ce113ba39585aecf945b1e93ee899c1 ] || { echo 'AXe archive checksum mismatch' >&2; exit 1; }
mkdir "$stage/driver"
/usr/bin/tar -xzf "$archive" -C "$stage/driver"
for part in Frameworks/FBControlCore.framework Frameworks/FBSimulatorControl.framework axe; do
  /usr/bin/codesign --force --sign - --timestamp=none "$stage/driver/$part"
done
/usr/bin/codesign --verify --strict "$stage/driver/axe"
/bin/mv -n "$stage/driver" "$destination"
echo "$destination/axe"
