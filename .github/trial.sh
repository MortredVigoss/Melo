run() {
  red=0
  for round in $(seq 1 8); do
    node --test mobile-sync/http.test.js > /tmp/out.txt 2>&1 || red=$((red+1))
    grep -E "^(not )?ok" /tmp/out.txt; grep -hoE "The server ended with[^']*" /tmp/out.txt | sort | uniq -c
    for f in .tmp/e2e/*/; do [ -d "$f" ] && { echo "-- $f"; tail -c 1500 "$f/error.txt"; tail -12 "$f/server.log"; }; done 2>/dev/null | cut -c1-300 | head -40
    rm -rf .tmp/e2e
  done
  echo "== $1: red $red of 8"
}
git apply .github/fix.patch
run after
node --test src/memory/embedProviders/BuiltinEmbedProvider.test.js src/memory/runtime.test.js src/runtime/backgroundStartup.test.js 2>&1 | grep -E '^(not )?ok|^# (pass|fail|skip)'
