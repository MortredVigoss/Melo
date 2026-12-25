// The only requests the runs feature makes, through app.js's shared api().
export function createRunsApi(request) {
  return {
    // `notice`: the last notice this page has seen; the answer tells what happened since.
    // `after`: answer only when something differs from that revision (src/http/runRoutes.js).
    list: ({ notice, after, signal } = {}) => {
      const query = new URLSearchParams({ ...(after ? { wait: 1, after } : {}), ...(notice ? { notice } : {}) }).toString();
      return request(`/api/runs${query ? `?${query}` : ''}`, { signal });
    },
    seen: (chatId, notice) => request('/api/runs/seen', { method: 'POST', body: { chatId, notice } }),
    stop: runId => request('/api/runs/stop', { method: 'POST', body: { runId } }),
  };
}
