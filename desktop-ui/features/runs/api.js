// The only requests the runs feature makes, through app.js's shared api().
export function createRunsApi(request) {
  return {
    // `notice`: the last notice this page has seen; the answer tells what happened since.
    list: notice => request(`/api/runs${notice ? `?notice=${notice}` : ''}`),
    stop: runId => request('/api/runs/stop', { method: 'POST', body: { runId } }),
  };
}
