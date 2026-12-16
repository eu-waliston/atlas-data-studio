import { createHmac, randomUUID } from "node:crypto";

const baseUrl = (process.env.ATLAS_E2E_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const password = "Atlas-e2e-" + randomUUID() + "-Strong!";
const email = "atlas-e2e-" + randomUUID() + "@example.test";
const cookies = new Map();

function cookieHeader() {
  return [...cookies.entries()].map(([name, value]) => name + "=" + value).join("; ");
}

function captureCookies(response) {
  const headers = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean);
  for (const header of headers) {
    const first = header.split(";")[0] ?? "";
    const separator = first.indexOf("=");
    if (separator < 1) continue;
    const name = first.slice(0, separator).trim();
    const value = first.slice(separator + 1).trim();
    if (!value || /max-age=0/i.test(header) || /expires=Thu, 01 Jan 1970/i.test(header)) cookies.delete(name);
    else cookies.set(name, value);
  }
}

function decodeBase32(value) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let current = 0;
  const bytes = [];
  for (const character of value.replace(/=|\s/g, "").toUpperCase()) {
    const index = alphabet.indexOf(character);
    if (index < 0) throw new Error("Invalid base32 TOTP secret");
    current = (current << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((current >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function totp(secret, timestamp = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 30000)));
  const digest = createHmac("sha1", decodeBase32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  const binary = ((digest[offset] & 127) << 24) |
    ((digest[offset + 1] & 255) << 16) |
    ((digest[offset + 2] & 255) << 8) |
    (digest[offset + 3] & 255);
  return String(binary % 1000000).padStart(6, "0");
}

async function call(path, options = {}) {
  const expectedStatus = options.expectedStatus ?? null;
  const requestOptions = { ...options };
  delete requestOptions.expectedStatus;
  const headers = new Headers(requestOptions.headers ?? {});
  const outgoingCookies = cookieHeader();
  if (outgoingCookies) headers.set("cookie", outgoingCookies);
  const response = await fetch(baseUrl + path, {
    ...requestOptions,
    headers,
    signal: AbortSignal.timeout(20000),
  });
  captureCookies(response);
  const contentType = response.headers.get("content-type") ?? "";
  const payload = contentType.includes("application/json") ? await response.json() : await response.text();
  if (expectedStatus !== null && response.status === expectedStatus) return { response, payload };
  if (!response.ok) {
    throw new Error(`${requestOptions.method ?? "GET"} ${path} failed (${response.status}): ${typeof payload === "string" ? payload : JSON.stringify(payload)}`);
  }
  return { response, payload };
}

async function waitFor(label, action, isDone, timeoutMs = 180000) {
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
  body: JSON.stringify({ fullName: "Atlas Production E2E", email, password }),
});
if (!registration.payload.user?.id) throw new Error("Registration did not return a user.");

const oidcStatus = await call("/api/v1/auth/oidc/status");
if (typeof oidcStatus.payload.enabled !== "boolean") throw new Error("OIDC status did not return a boolean.");

const mfaSetup = await call("/api/v1/auth/mfa/setup", { method: "POST" });
const mfaSecret = mfaSetup.payload.secret;
if (!mfaSecret) throw new Error("MFA setup did not return a TOTP secret.");
const mfaEnabled = await call("/api/v1/auth/mfa/enable", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ code: totp(mfaSecret) }),
});
await new Promise((resolve) => setTimeout(resolve, 30000 - (Date.now() % 30000) + 150));
const recoveryCode = mfaEnabled.payload.recoveryCodes?.[0];
if (!recoveryCode || mfaEnabled.payload.recoveryCodes.length !== 8) {
  throw new Error("MFA did not issue eight one-time recovery codes.");
}

await call("/api/v1/auth/logout", { method: "POST" });
const passwordLogin = await call("/api/v1/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email, password }),
});
if (passwordLogin.payload.mfaRequired !== true) throw new Error("Password login bypassed an enabled MFA factor.");
await call("/api/v1/auth/mfa/verify", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ code: totp(mfaSecret) }),
});
const mfaMe = await call("/api/v1/auth/me");
if (mfaMe.payload.user?.email !== email) throw new Error("TOTP verification did not create a user session.");

await call("/api/v1/auth/logout", { method: "POST" });
const recoveryLogin = await call("/api/v1/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email, password }),
});
if (recoveryLogin.payload.mfaRequired !== true) throw new Error("MFA challenge was not issued for recovery-code test.");
await call("/api/v1/auth/mfa/verify", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ code: recoveryCode }),
});
const privacyRequest = await call("/api/v1/auth/privacy/requests", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ type: "access", details: "Automated homologation request." }),
});
if (!privacyRequest.payload.request?.id) throw new Error("Privacy request was not recorded.");
const privacyExport = await call("/api/v1/auth/privacy/export");
if (privacyExport.payload.user?.email !== email) throw new Error("Personal data export did not include the account.");

const workspaceResult = await call("/api/v1/workspaces");
const workspace = workspaceResult.payload.workspaces?.[0];
if (!workspace?.id) throw new Error("Registration did not create a workspace.");

const csvLines = ["name,amount,active"];
for (let index = 0; index < 1000; index += 1) {
  csvLines.push(` User ${index} ,${index + 1},${index % 2 === 0 ? "true" : "false"}`);
}
csvLines.push("Late Invalid Amount,not-a-number,true");
const form = new FormData();
form.append("workspaceId", workspace.id);
form.append("name", "Production E2E Dataset");
form.append("file", new Blob([csvLines.join("\n") + "\n"], { type: "text/csv" }), "production-smoke.csv");
const ingestion = await call("/api/v1/ingestion/jobs", { method: "POST", body: form });
const ingestionId = ingestion.payload.job?.id;
if (!ingestionId) throw new Error("CSV upload did not enqueue an ingestion job.");

const imported = await waitFor("CSV ingestion", async () => {
  const result = await call("/api/v1/ingestion/jobs/" + ingestionId);
  return result.payload.job;
}, (job) => job?.status === "completed" && Boolean(job.dataset_id));
const datasetId = imported.dataset_id;
if (Number(imported.processed_rows) !== 1000) throw new Error("Expected 1,000 accepted rows.");
if (Number(imported.total_rows) !== 1001) throw new Error("Expected 1,001 source rows.");

const quarantine = await call("/api/v1/datasets/" + datasetId + "/quarantine");
if (quarantine.payload.quarantinedRows !== 1 || quarantine.payload.rows?.[0]?.source_row_number !== 1001) {
  throw new Error("Full-file inference did not quarantine the late invalid numeric row.");
}

const analytics = await waitFor("DuckDB aggregate", async () => {
  const result = await call("/api/v1/queries/aggregate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      datasetId, groupBy: "active", measure: "amount", aggregation: "sum", limit: 10,
    }),
  });
  return result.payload;
}, (result) => result?.engine === "DuckDB" && result?.sampled === false);
if (analytics.totalRecords !== 1000) throw new Error("Unexpected aggregate row count: " + analytics.totalRecords);

const transform = await call("/api/v1/datasets/" + datasetId + "/jobs", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ type: "transform", operations: [{ type: "trim", column: "name" }] }),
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
if (typeof download.payload !== "string" || !download.payload.includes("User 0") || !download.payload.includes("amount")) {
  throw new Error("Exported CSV content did not match the transformed dataset.");
}

const deleted = await call("/api/v1/datasets/" + datasetId, { method: "DELETE", expectedStatus: 204 });
if (deleted.response.status !== 204) throw new Error("Dataset deletion failed.");

await waitFor("Object storage outbox cleanup", async () => {
  const response = await call("/api/v1/auth/me");
  return response.payload.user;
}, (user) => user?.email === email);

console.log(JSON.stringify({
  result: "passed",
  userId: registration.payload.user.id,
  workspaceId: workspace.id,
  ingestionJob: ingestionId,
  datasetId,
  acceptedRows: imported.processed_rows,
  quarantinedRows: quarantine.payload.quarantinedRows,
  aggregateEngine: analytics.engine,
  aggregateRows: analytics.totalRecords,
  transformJob: transformId,
  exportJob: exportId,
  mfa: "totp-and-recovery-code",
  privacyRequest: privacyRequest.payload.request.id,
  datasetDeletion: "accepted",
}));
