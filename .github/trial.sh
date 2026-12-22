run() {
  red=0
  for round in $(seq 1 6); do
    node --test mobile-sync/http.test.js > /tmp/out.txt 2>&1 || red=$((red+1))
    grep -E "^(not )?ok" /tmp/out.txt; grep -hoE "The server ended with[^']*" /tmp/out.txt | sort | uniq -c
    for f in .tmp/e2e/*/; do [ -d "$f" ] && { echo "-- $f"; tail -c 1500 "$f/error.txt"; tail -12 "$f/server.log"; }; done 2>/dev/null | cut -c1-300 | head -40
    rm -rf .tmp/e2e
  done
  echo "== $1: red $red of 6"
}
run before
git apply .github/fix.patch
run after
