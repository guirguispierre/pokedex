export async function fetchJson(path, headers = {}) {
  const response = await fetch(path, { headers });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function webUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? escapeHtml(url.href) : null;
  } catch {
    return null;
  }
}

export function selectIssues(issues, { status, priority, category, search } = {}) {
  const query = search?.trim().toLowerCase();
  return issues.filter(issue => {
    if (status && issue.status !== status) return false;
    if (priority && issue.priority !== priority) return false;
    if (category && issue.category !== category) return false;
    return !query || [issue.summary, issue.text, issue.reporterName, issue.id, issue.number]
      .some(value => String(value ?? '').toLowerCase().includes(query));
  });
}
