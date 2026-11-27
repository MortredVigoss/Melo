#!/bin/zsh
set -eu
cd "${0:A:h}"
if [[ ! -f install-intent.json ]]; then
  /usr/bin/open -t helper.log
  exit 0
fi
action=$(/usr/bin/osascript -e 'button returned of (display dialog "选择此发布的恢复操作" with title "Melo" buttons {"查看进度", "回到旧版", "继续覆盖"} default button "查看进度")')
if [[ "$action" == "查看进度" ]]; then
  exec /usr/bin/python3 -I -c 'import json,pathlib,time
p=pathlib.Path("status.json")
last=None
while True:
 s=json.loads(p.read_bytes())
 if s.get("revision")!=last: print(s["updatedAt"], s["phase"], s.get("detail") or "", flush=True)
 last=s.get("revision")
 if s["phase"] in ("completed","rolled_back","waiting","ready"): break
 time.sleep(2)'
fi
if [[ "$action" == "回到旧版" ]]; then action=rollback; else action=resume; fi
digest=$(/usr/bin/plutil -extract digest raw -o - status.json)
exec /usr/bin/python3 -I ./controller.py "$PWD" "$action" "$digest"
