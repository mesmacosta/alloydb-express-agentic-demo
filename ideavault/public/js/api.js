const JSON_HEADERS = { "Content-Type": "application/json" };

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data;
}

export function fetchStandby() {
  return fetchJson("/api/standby");
}

export function syncConstellation() {
  return fetchJson("/api/constellation/sync", {
    method: "POST",
    headers: JSON_HEADERS,
    body: "{}",
  });
}

export function fetchHealth() {
  return fetchJson("/api/health");
}

export function fetchIdeas(status = "") {
  const url = status
    ? `/api/ideas?status=${encodeURIComponent(status)}`
    : "/api/ideas";
  return fetchJson(url);
}

export function fetchRelated(queryText, { signal } = {}) {
  return fetchJson(`/api/ideas/related?q=${encodeURIComponent(queryText)}`, {
    signal,
  });
}

export function createIdea({ title, notes, tags }) {
  return fetchJson("/api/ideas", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ title, notes, tags }),
  });
}

export function seedDemoIdeas() {
  return fetchJson("/api/ideas/seed-demo", {
    method: "POST",
    headers: JSON_HEADERS,
    body: "{}",
  });
}

export function updateIdeaStatus(id, status) {
  return fetchJson(`/api/ideas/${encodeURIComponent(id)}/status`, {
    method: "PATCH",
    headers: JSON_HEADERS,
    body: JSON.stringify({ status }),
  });
}

export function startRoundtable(payload = {}) {
  return fetchJson("/api/roundtable/start", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(payload),
  });
}

export function stopRoundtable() {
  return fetchJson("/api/roundtable/stop", {
    method: "POST",
    headers: JSON_HEADERS,
    body: "{}",
  });
}

export function resetRoundtable(payload = {}) {
  return fetchJson("/api/roundtable/reset", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(payload),
  });
}

export function promoteRoundtable(runId, { variant = "after" } = {}) {
  return fetchJson(`/api/roundtable/${encodeURIComponent(runId)}/promote`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ variant }),
  });
}
