import http from "k6/http";
import { check, sleep } from "k6";

const BASE_URL = (__ENV.ATLAS_BASE_URL || "https://atlas.example.com").replace(/\/$/, "");
const EMAIL = __ENV.ATLAS_TEST_EMAIL;
const PASSWORD = __ENV.ATLAS_TEST_PASSWORD;
const DATASET_ID = __ENV.ATLAS_DATASET_ID;
const NUMERIC_COLUMNS = (__ENV.ATLAS_NUMERIC_COLUMNS || "amount,quantity").split(",").map((v) => v.trim()).filter(Boolean);

export const options = {
  scenarios: {
    concurrent_analytics: {
      executor: "constant-vus",
      vus: Number(__ENV.ATLAS_ANALYTICS_VUS || 2),
      duration: __ENV.ATLAS_ANALYTICS_DURATION || "5m",
      gracefulStop: "30s",
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<2000", "p(99)<5000"],
    checks: ["rate>0.99"],
  },
};

export function setup() {
  if (!EMAIL || !PASSWORD || !DATASET_ID) {
    throw new Error("Set ATLAS_TEST_EMAIL, ATLAS_TEST_PASSWORD and ATLAS_DATASET_ID using a prepared synthetic homologation dataset.");
  }
  const login = http.post(
    BASE_URL + "/api/v1/auth/login",
    JSON.stringify({ email: EMAIL, password: PASSWORD }),
    { headers: { "Content-Type": "application/json" }, tags: { name: "auth_login" } },
  );
  if (login.status !== 200 || login.json()?.mfaRequired) {
    throw new Error("Login failed or requires MFA. Use a dedicated test account and never disable MFA on an operator account.");
  }
  return {
    cookie: login.cookies.atlas_session?.[0]?.value,
    datasetId: DATASET_ID,
  };
}

export default function (data) {
  const headers = {
    "Content-Type": "application/json",
    ...(data.cookie ? { Cookie: "atlas_session=" + data.cookie } : {}),
  };
  const aggregate = http.post(
    BASE_URL + "/api/v1/queries/aggregate",
    JSON.stringify({
      datasetId: data.datasetId,
      groupBy: "segment",
      measure: NUMERIC_COLUMNS[0],
      aggregation: "sum",
      limit: 20,
    }),
    { headers, tags: { name: "duckdb_aggregate" } },
  );
  check(aggregate, {
    "aggregate returns success": (r) => r.status === 200,
    "aggregate uses DuckDB": (r) => r.status === 200 && r.json()?.engine === "DuckDB",
    "aggregate is not sampled": (r) => r.status === 200 && r.json()?.sampled === false,
  });

  const correlation = http.post(
    BASE_URL + "/api/v1/queries/correlation",
    JSON.stringify({ datasetId: data.datasetId, columns: NUMERIC_COLUMNS.slice(0, 2) }),
    { headers, tags: { name: "duckdb_correlation" } },
  );
  check(correlation, {
    "correlation returns success": (r) => r.status === 200,
    "correlation uses DuckDB": (r) => r.status === 200 && r.json()?.engine === "DuckDB",
  });
  sleep(0.5);
}
