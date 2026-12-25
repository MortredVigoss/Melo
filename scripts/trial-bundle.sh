set -euo pipefail
P="$PWD"; A="$P/.tmp/trial/Melo.app"; mkdir -p "$A/Contents/MacOS" "$A/Contents/Resources"
ARGS=$(sed -n '/^swiftc/,/-o "\$BUILD_DIR/p' scripts/build-desktop-app.sh | grep -oE -- '-framework [A-Za-z]+|-parse-as-library|\$PROJECT_DIR/[A-Za-z0-9_/.-]+\.swift' | sed "s#\$PROJECT_DIR#$P#")
xcrun swiftc $ARGS -o "$A/Contents/MacOS/MeloDesktop"
sed -n "/<<'PLIST'/,/^PLIST/p" scripts/build-desktop-app.sh | sed '1d;$d' > "$A/Contents/Info.plist"
plutil -insert MeloProjectDirectory -string "$P" "$A/Contents/Info.plist"
node scripts/build-launch-screen.js "$A/Contents/Resources/Launch.html"
codesign --force --sign - "$A"
# The shape of a packaged release: the runtime and node inside the bundle.
R="$P/.tmp/trial-release/Melo.app"; mkdir -p "$P/.tmp/trial-release"; cp -R "$A" "$R"
plutil -insert MeloReleaseRevision -string "$(git rev-parse HEAD)" "$R/Contents/Info.plist"
plutil -insert MeloDataHome -string "$P/.tmp/must-not-exist" "$R/Contents/Info.plist"
ln -s "$P" "$R/Contents/Resources/runtime"; ln -s "$(which node)" "$P/node"
