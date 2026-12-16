import http from "k6/http";
import { check, sleep } from "k6";

const BASE_URL = (__ENV.ATLAS_BASE_URL || "https://atlas.example.com").replace(/\/$/, "");
const EMAIL = __ENV.ATLAS_TEST_EMAIL;
const PASSWORD = __ENV.ATLAS_TEST_PASSWORD;

export const options = {
  scenarios: {
    authenticated_read_traffic: {
      executor: "ramping-vus",
      startVUs: Number(__ENV.ATLAS_START_VUS || 2),
      stages: [
        { duration: "1m", target: Number(__ENV.ATLAS_TARGET_VUS || 20) },
        { duration: "3m", target: Number(__ENV.ATLAS_TARGET_VUS || 20) },
        { duration: "1m", target: 0 },
      ],
      gracefulRampDown: "30s",
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<1500", "p(99)<3000"],
    checks: ["rate>0.99"],
  },
};

export function setup() {
  if (!EMAIL || !PASSWORD) {
    throw new Error("Set ATLAS_TEST_EMAIL and ATLAS_TEST_PASSWORD for a dedicated MFA-disabled homologation account.");
  }
  const response = http.post(
    BASE_URL + "/api/v1/auth/login",
    JSON.stringify({ email: EMAIL, password: PASSWORD }),
    { headers: { "Content-Type": "application/json" }, tags: { name: "auth_login" } },
  );
  check(response, { "login returned 200": (r) => r.status === 200 });
  const payload = response.json();
  if (payload?.mfaRequired) {
    throw new Error("Use a dedicated load-test account without MFA; never disable MFA on a real operator account.");
  }
  if (response.status !== 200) throw new Error("Login failed: HTTP " + response.status);
  return { cookie: response.cookies.atlas_session?.[0]?.value };
}

export default function (data) {
  const headers = data.cookie ? { Cookie: "atlas_session=" + data.cookie } : {};
  const params = { headers, tags: { workload: "authenticated-read" } };

  const me = http.get(BASE_URL + "/api/v1/auth/me", { ...params, tags: { name: "auth_me" } });
  check(me, { "session remains valid": (r) => r.status === 200 });

  const workspaces = http.get(BASE_URL + "/api/v1/workspaces", { ...params, tags: { name: "workspaces_list" } });
  check(workspaces, { "workspace listing succeeds": (r) => r.status === 200 });

  if (workspaces.status === 200) {
    const list = workspaces.json().workspaces || [];
    if (list.length > 0) {
      const workspaceId = list[0].id;
      const overview = http.get(
        BASE_URL + "/api/v1/overview?workspaceId=" + encodeURIComponent(workspaceId),
        { ...params, tags: { name: "workspace_overview" } },
      );
      check(overview, { "workspace overview succeeds": (r) => r.status === 200 });
      const datasets = http.get(
        BASE_URL + "/api/v1/datasets?workspaceId=" + encodeURIComponent(workspaceId),
        { ...params, tags: { name: "datasets_list" } },
      );
      check(datasets, { "dataset listing succeeds": (r) => r.status === 200 });
    }
  }
  sleep(1);
}
