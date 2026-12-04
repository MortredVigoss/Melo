// Only public effort settings affect the portrait. Output limits and token usage
// measure different things and cannot establish the model's reasoning level.
export function reasoningAppearance(value) {
  switch (typeof value === 'string' ? value.trim().toLowerCase() : '') {
    case 'none': case 'minimal': case 'low': case 'disabled': return 'low';
    case 'medium': return 'medium';
    case 'high': return 'high';
    case 'xhigh': case 'max': case 'ultra': return 'max';
    default: return null;
  }
}

export function payloadAppearance(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.thinking?.type === 'disabled') return 'low';
  return reasoningAppearance(payload.reasoning?.effort ?? payload.reasoning_effort ?? payload.output_config?.effort
    ?? payload.generationConfig?.thinkingConfig?.thinkingLevel);
}
