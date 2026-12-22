failed=0
for round in $(seq 1 "${ROUNDS:-10}"); do
  echo "== round $round"
  node --test mobile-sync/sync.browser.test.js > /tmp/out.txt 2>&1 || failed=$((failed+1))
  grep -E "^(not )?ok|duration_ms" /tmp/out.txt | head -2
  if grep -q "^not ok" /tmp/out.txt; then
    head -60 /tmp/out.txt
    for dir in .tmp/e2e/*/; do echo "-- $dir"; head -c 6000 "$dir/error.txt"; for f in "$dir"page-*.txt; do echo "-- $f"; head -c 3000 "$f"; done; tail -5 "$dir/server.log"; done
    break
  fi
done
echo "failed rounds: $failed"
python3 .github/breaks.py || failed=$((failed+1))
exit $failed
