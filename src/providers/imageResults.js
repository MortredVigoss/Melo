// Keep provisional image items out of storage. An explicit final output is
// authoritative. A preview is not evidence of completion, even at full size.
export function createInlineImageCollector() {
  const candidates = new Map();
  let confirmed = null, invalid = false;
  const image = item => item?.type === 'image_generation_call';
  const complete = item => item.status === 'completed' && item.error == null &&
    typeof item.id === 'string' && item.id.trim() && typeof item.result === 'string' && item.result.trim();
  function accept(event) {
    if (invalid) return;
    if (event.error != null || ['response.incomplete','response.failed','response.cancelled','error'].includes(event.type)) {
      invalid = true;
      return;
    }
    if (event.type === 'response.output_item.done' && image(event.item)) {
      const item = event.item;
      if (confirmed || !complete(item) ||
          (candidates.has(item.id) && candidates.get(item.id) !== item.result)) invalid = true;
      else candidates.set(item.id, item.result);
      return;
    }
    if (event.type !== 'response.completed' && event.type !== 'response.done') return;
    const receipt = event.response;
    if (confirmed || receipt?.error != null || receipt?.incomplete_details != null ||
        (receipt?.status !== undefined && receipt.status !== 'completed') || !Array.isArray(receipt?.output)) {
      invalid = true;
      return;
    }
    confirmed = new Map();
    for (const item of receipt.output) {
      if (!image(item)) continue;
      if (!complete(item) || confirmed.has(item.id)) { invalid = true; return; }
      confirmed.set(item.id,item);
    }
    for (const [id,bytes] of candidates) {
      if (confirmed.get(id)?.result !== bytes) { invalid = true; return; }
    }
  }
  return { accept, completed: () => !invalid && confirmed ? [...confirmed.values()] : [] };
}
