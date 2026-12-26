// How long one call may stay silent before Melo stops waiting for it, in seconds. A service that reports its
// progress is alive, so every report starts the time again; the time of the whole turn still ends it.
export const CALL_SECONDS = 300;
export const SHORTEST_CALL = 5, LONGEST_CALL = 3600;

/** `timeoutSeconds` of a server in config.json; anything unusable means the usual time. */
export function callSeconds(config) {
  const seconds = Number(config?.timeoutSeconds);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(LONGEST_CALL, Math.max(SHORTEST_CALL, seconds)) : CALL_SECONDS;
}
