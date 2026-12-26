import { connectorTraits } from '../media/connectorTraits.js';
import { AGENT_LOOP_CONTRACT } from '../loopContract.js';
import { deniedByLimits } from './toolNeeds.js';

// Enforces the limits of a turn on its tools: in the catalog, and again at
// every call. What the user forbids is never read from words here. The limits
// come from a reading of the message (interpretation/limits.js) or from the
// hosts' own switches; the answering model keeps to what the user says as well.

const NETWORK = new Set(['web_search','fetch_url','web_screenshot','media_api','translate','browser_open','browser_snapshot','browser_click','browser_fill','browser_wait_for','browser_close']);
export const networkToolId = id => NETWORK.has(id);

// What a connector's program does is out of sight here. It counts as going online unless its preset or the user's
// configuration says that it works on this device only (`localOnly`, src/mcp/manager.js). A bare ID says nothing.
const connectorGoesOnline = (tool, id) => id.startsWith('mcp:') && tool?.localOnly !== true;

/** Whether this tool, or this call of it, goes online. */
export function usesNetwork(tool, args) {
  const id = typeof tool === 'string' ? tool : String(tool?.id || '');
  // The engine is chosen in the settings unless the call names the local one.
  const generated = id === 'image' && producesMedia({ id }, args) && String(args.engine).toLowerCase() !== 'sdcpp';
  if (networkToolId(id) || ['remote_media', 'native_web_search', 'image_generation'].includes(id) || generated || connectorGoesOnline(tool, id) || /^(?:open_url|browser_.*)$/.test(id)) return true;
  let needed = tool?.capability;
  if (typeof needed === 'function') { if (args === undefined) return false; try { needed = needed(args); } catch { return true; } }
  return [needed?.anyOf ?? needed].flat().includes('network');
}

/** Whether this call produces new media. Changing a file on this device does not. */
export function producesMedia(tool, args) {
  const id = String(tool?.id || '');
  if (id === 'image') return ['generate', 'edit'].includes(args?.action);
  let needed = tool?.capability;
  if (typeof needed === 'function') try { needed = needed(args); } catch { return true; }
  return id === 'image_generation' || [needed?.anyOf ?? needed].flat().includes('generateMedia');
}

/** A feature the provider runs inside its own request goes online without a call the user could be asked about. */
export const hostedToolAllowed = (id, policy = {}) => policy.networkUnconfirmed !== true && !(id === 'image_generation' && policy.mediaUnconfirmed === true) && requestAllowsTool(id, policy);

/** Same user restrictions at catalog and execution boundaries, including members. */
export function requestAllowsTool(tool, policy = {}, args) {
  const id = typeof tool === 'string' ? tool : String(tool?.id || '');
  // A question to the user reads and changes nothing, and forbidding tools does not forbid asking.
  if (id === AGENT_LOOP_CONTRACT.choices.tool.name) return true;
  if (policy.toolsForbidden) return false;
  if (deniedByLimits(typeof tool === 'string' ? undefined : tool, id, policy, args)) return false;
  // The same holds for these two wherever they are checked.
  if (policy.networkUnconfirmed && ['native_web_search', 'remote_media'].includes(id)) return false;
  if (policy.imageAnalysisOnly && (id === 'image_generation' ||
      (id === 'image' && args !== undefined && !['ocr','info','view'].includes(args?.action)))) return false;
  const connector = connectorTraits(id);
  if (policy.fetchForbidden && tool?.capability != null) {
    // Catalogs have no concrete action. At dispatch a dynamic declaration
    // must resolve successfully, including every required capability.
    const dynamic = typeof tool.capability === 'function';
    if (!dynamic || args !== undefined) {
      let required;
      try { required = dynamic ? tool.capability(args) : tool.capability; }
      catch { return false; }
      if (Array.isArray(required)) {
        if (!required.length || required.some(key => typeof key !== 'string' || key === 'network')) return false;
      } else if (Array.isArray(required?.anyOf)) {
        if (!required.anyOf.some(key => typeof key === 'string' && key !== 'network')) return false;
      } else if (required !== null && (typeof required !== 'string' || required === 'network')) return false;
    }
  }
  const remoteImage = id === 'image' && producesMedia({ id }, args) && args.engine && !['auto','sdcpp'].includes(String(args.engine).toLowerCase());
  const network = networkToolId(id) || id === 'remote_media' || id === 'native_web_search' || id === 'image_generation' || remoteImage || connector?.network === true || /^(?:open_url|browser_.*)$/.test(id);
  if (policy.fetchForbidden && (network || connectorGoesOnline(tool, id))) return false;
  if (policy.localToolsForbidden && !network) return false;
  const mediaDiscovery = id === 'media_api' && String(args?.operation || '').startsWith('search_');
  if (policy.searchForbidden && (mediaDiscovery || id === 'web_search' || id === 'native_web_search' || tool?.searchDiscovery === true || connector?.discovery)) return false;
  return true;
}
