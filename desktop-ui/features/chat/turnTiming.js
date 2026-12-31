// Local User Timing only. No message, user, session or credential identifiers.
// A double frame bounds presentation, it is not an OS-level paint timestamp.
export function observeTurnPaint(start,visible,clock=globalThis.performance,frame=globalThis.requestAnimationFrame?.bind(globalThis)) {
  let pending=false,done=false;
  return text=>{
    if(done || pending || !Number.isFinite(start) || !text?.trim() || !frame || !clock?.measure || !visible()) return;
    pending=true;
    frame(()=>frame(()=>{
      pending=false;
      if(!visible()) return;
      done=true;
      try {
        const name='melo.turn.first-visible-frame';
        clock.clearMeasures?.(name);
        clock.measure(name,{start,end:clock.now()});
      } catch { /* Diagnostics must never affect the reply. */ }
    }));
  };
}
