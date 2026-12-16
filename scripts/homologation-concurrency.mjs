import { randomUUID } from "node:crypto";

const baseUrl = (process.env.ATLAS_BASE_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const email = process.env.ATLAS_TEST_EMAIL;
const password = process.env.ATLAS_TEST_PASSWORD;
const datasetId = process.env.ATLAS_DATASET_ID;
const column = process.env.ATLAS_TEXT_COLUMN ?? "name";

if (!email || !password || !datasetId) {
  throw new Error("Set ATLAS_TEST_EMAIL, ATLAS_TEST_PASSWORD and ATLAS_DATASET_ID for a dedicated synthetic homologation dataset.");
}

const login = await fetch(baseUrl + "/api/v1/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email, password }),
});
const cookies = login.headers.getSetCookie?.() ?? [];
if (!login.ok || login.headers.get("set-cookie")?.includes("mfa_challenge")) {
  throw new Error("Use a dedicated test account without MFA for this manual concurrency exercise.");
}
const cookie = cookies.map((item) => item.split(";")[0]).join("; ") ||
  (login.headers.get("set-cookie") ?? "").split(";")[0];
if (!cookie) throw new Error("Login did not return a session cookie.");

const createJob = async () => {
  const response = await fetch(baseUrl + "/api/v1/datasets/" + datasetId + "/jobs", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ type: "transform", operations: [{ type: "trim", column }] }),
  });
  const payload = await response.json();
  if (response.status !== 202) throw new Error("Could not enqueue transform: " + JSON.stringify(payload));
  return payload.job.id;
};

const jobIds = await Promise.all([createJob(), createJob()]);
async function poll(jobId) {
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline) {
    const response = await fetch(baseUrl + "/api/v1/jobs/" + jobId, { headers: { cookie } });
    const payload = await response.json();
    if (!response.ok) throw new Error("Job lookup failed: " + JSON.stringify(payload));
    const job = payload.job;
    if (job.status === "completed" || job.status === "failed") return job;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error("Timed out waiting for job " + jobId);
}
const outcomes = await Promise.all(jobIds.map(poll));
const completed = outcomes.filter((job) => job.status === "completed").length;
const failed = outcomes.filter((job) => job.status === "failed").length;
if (completed !== 1 || failed !== 1) {
  throw new Error("Expected one transform success and one version-conflict failure; got " + JSON.stringify(outcomes));
}
const conflict = outcomes.find((job) => job.status === "failed");
if (!String(conflict.error_message ?? "").toLowerCase().includes("version")) {
  throw new Error("The rejected transform did not report a source-version conflict: " + JSON.stringify(conflict));
}
console.log(JSON.stringify({ result: "passed", jobs: outcomes.map((job) => ({ id: job.id, status: job.status, error: job.error_message })) }));
