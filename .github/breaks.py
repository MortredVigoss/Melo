# Each break is one small product change; the journey has to go red on every one.
import subprocess,sys,re
BREAKS={
 'relay-without-desktop-token':('mobile-sync/desktop-relay.js',"isLocal && localApiToken ?","false ?"),
 'interface-sends-the-other-version':('desktop-ui/app.js',"const index=Number(trigger.dataset.index);","const index=1-Number(trigger.dataset.index);"),
 'interface-hides-conflicts':('desktop-ui/syncConflicts.js',"if(!records.length)return '';","return '';"),
 'last-writer-wins':('mobile-sync/workspaceProtocol.js',"  const list=[...equal.values()];","  const list=[...equal.values()].slice(0,1);"),
 'desktop-forgets-deletions':('src/services/remote/mobileSync.js',"const deletedChats = mergeDeletedChats(state.mobileDeletedChats);","const deletedChats = [];"),
 'service-ignores-deletions':('mobile-sync/protocol.js',"const deleted = new Set(deletedChats.map(row => row.id));\n  const chats","const deleted = new Set();\n  const chats"),
}
missed=[]
for name,(path,old,new) in list(BREAKS.items())[3:]:
    source=open(path).read(); assert source.count(old)==1,(name,source.count(old))
    open(path,'w').write(source.replace(old,new))
    try: out=subprocess.run(['node','--test','mobile-sync/sync.browser.test.js'],capture_output=True,text=True).stdout
    finally: open(path,'w').write(source)
    red=re.search(r'^not ok .*',out,re.M)
    cause=re.search(r"error: (?:\|-\n)?(.*(?:\n.*){0,4})",out)
    print(f"== {name}: {'RED' if red else 'GREEN'}\n   {red and red[0]}\n   {cause and cause[1][:500]}",flush=True)
    if not red: missed.append(name)
print('missed:',missed); sys.exit(bool(missed))
