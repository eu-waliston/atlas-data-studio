const baseUrl = (process.env.ATLAS_E2E_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const password = "Atlas-e2e-" + crypto.randomUUID() + "-Strong!";
const email = "atlas-e2e-" + crypto.randomUUID() + "@example.test";
let cookie = "";

async function call(path, options = {}) {
  const headers = new Headers(options.headers ?? {});
  if (cookie) headers.set("cookie", cookie);
  const response = await fetch(baseUrl + path, {
    ...options,
    headers,
    signal: AbortSignal.timeout(15000),
  });
  const contentType = response.headers.get("content-type") ?? "";
  const payload = contentType.includes("application/json") ? await response.json() : await response.text();
  if (!response.ok) {
    throw new Error(`${options.method ?? "GET"} ${path} failed (${response.status}): ${typeof payload === "string" ? payload : JSON.stringify(payload)}`);
  }
  return { response, payload };
}

async function waitFor(label, action, isDone, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await action();
    if (isDone(last)) return last;
    if (last?.status === "failed" || last?.job?.status === "failed") {
      throw new Error(label + " failed: " + JSON.stringify(last));
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(label + " timed out: " + JSON.stringify(last));
}

const registration = await call("/api/v1/auth/register", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    fullName: "Atlas Production Smoke Test",
    email,
    password,
  }),
});
const setCookie = registration.response.headers.get("set-cookie");
if (!setCookie) throw new Error("Registration did not return a session cookie.");
cookie = setCookie.split(";")[0];

const workspaceResult = await call("/api/v1/workspaces");
const workspace = workspaceResult.payload.workspaces?.[0];
if (!workspace?.id) throw new Error("Registration did not create a workspace.");

const form = new FormData();
form.append("workspaceId", workspace.id);
form.append("name", "Production E2E Dataset");
form.append("file", new Blob([
  "name,amount,active\n Alice ,10,true\nBob,20,false\nCara,30,true\n"
], { type: "text/csv" }), "production-smoke.csv");
const ingestion = await call("/api/v1/ingestion/jobs", { method: "POST", body: form });
const ingestionId = ingestion.payload.job?.id;
if (!ingestionId) throw new Error("CSV upload did not enqueue an ingestion job.");

const imported = await waitFor("CSV ingestion", async () => {
  const result = await call("/api/v1/ingestion/jobs/" + ingestionId);
  return result.payload.job;
}, (job) => job?.status === "completed" && Boolean(job.dataset_id));
const datasetId = imported.dataset_id;

const analytics = await waitFor("DuckDB aggregate", async () => {
  const result = await call("/api/v1/queries/aggregate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      datasetId,
      groupBy: "active",
      measure: "amount",
      aggregation: "sum",
      limit: 10,
    }),
  });
  return result.payload;
}, (result) => result?.engine === "DuckDB" && result?.sampled === false);
if (analytics.totalRecords !== 3) throw new Error("Unexpected aggregate row count: " + analytics.totalRecords);

const transform = await call("/api/v1/datasets/" + datasetId + "/jobs", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    type: "transform",
    operations: [{ type: "trim", column: "name" }],
  }),
});
const transformId = transform.payload.job?.id;
if (!transformId) throw new Error("Transform job was not created.");
await waitFor("Dataset transform", async () => {
  const result = await call("/api/v1/jobs/" + transformId);
  return result.payload.job;
}, (job) => job?.status === "completed");

const exported = await call("/api/v1/datasets/" + datasetId + "/jobs", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ type: "export", format: "csv" }),
});
const exportId = exported.payload.job?.id;
if (!exportId) throw new Error("Export job was not created.");
await waitFor("CSV export", async () => {
  const result = await call("/api/v1/jobs/" + exportId);
  return result.payload.job;
}, (job) => job?.status === "completed");

const download = await call("/api/v1/jobs/" + exportId + "/download");
if (typeof download.payload !== "string" || !download.payload.includes("Alice") || !download.payload.includes("amount")) {
  throw new Error("Exported CSV content did not match the dataset.");
}

const deleted = await fetch(baseUrl + "/api/v1/datasets/" + datasetId, {
  method: "DELETE",
  headers: { cookie },
  signal: AbortSignal.timeout(15000),
});
if (deleted.status !== 204) throw new Error("Dataset deletion failed: HTTP " + deleted.status);

console.log(JSON.stringify({
  result: "passed",
  ingestionJob: ingestionId,
  datasetId,
  aggregateEngine: analytics.engine,
  aggregateRows: analytics.totalRecords,
  transformJob: transformId,
  exportJob: exportId,
  datasetDeletion: "accepted",
}));
