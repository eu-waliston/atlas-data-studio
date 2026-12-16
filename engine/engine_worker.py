import os
import signal
import time

from prometheus_client import Gauge, start_http_server

from engine import WORKER_POLL_SECONDS, db, process_one_job, process_one_storage_deletion

JOB_TYPES = [item.strip() for item in os.getenv("JOB_TYPES", "").split(",") if item.strip()]
PROCESS_STORAGE_DELETIONS = os.getenv("PROCESS_STORAGE_DELETIONS", "false").lower() == "true"
METRICS_PORT = int(os.getenv("METRICS_PORT", "9100"))
QUEUE_DEPTH = Gauge(
    "atlas_worker_queue_depth",
    "Pending jobs visible to this worker.",
    ["worker", "job_type", "status"],
)
WORKER_INFO = Gauge("atlas_worker_info", "Worker process identity and liveness.", ["worker"])

stopping = False
worker_name = os.getenv("WORKER_NAME", ",".join(JOB_TYPES) or "storage-maintenance")


def stop(_signum, _frame):
    global stopping
    stopping = True


def refresh_queue_metrics():
    try:
        QUEUE_DEPTH.clear()
        with db() as connection:
            if JOB_TYPES:
                rows = connection.execute(
                    "SELECT job_type,status,COUNT(*) AS count FROM analytics_jobs "
                    "WHERE job_type = ANY(%s) GROUP BY job_type,status",
                    (JOB_TYPES,),
                ).fetchall()
                for row in rows:
                    QUEUE_DEPTH.labels(worker_name, row["job_type"], row["status"]).set(int(row["count"]))
            if PROCESS_STORAGE_DELETIONS:
                row = connection.execute(
                    "SELECT status,COUNT(*) AS count FROM object_storage_deletions GROUP BY status"
                ).fetchall()
                for item in row:
                    QUEUE_DEPTH.labels(worker_name, "storage-delete", item["status"]).set(int(item["count"]))
    except Exception as error:
        print(f"Worker metrics refresh failed: {error}", flush=True)


def main():
    global stopping
    if not JOB_TYPES and not PROCESS_STORAGE_DELETIONS:
        raise RuntimeError("Set JOB_TYPES and/or PROCESS_STORAGE_DELETIONS=true.")
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    start_http_server(METRICS_PORT)
    WORKER_INFO.labels(worker_name).set(1)
    print(f"Atlas worker started: {worker_name}; job types={JOB_TYPES}", flush=True)
    refreshed_at = 0.0
    while not stopping:
        processed = False
        try:
            if PROCESS_STORAGE_DELETIONS:
                processed = process_one_storage_deletion() or processed
            if JOB_TYPES:
                processed = process_one_job(JOB_TYPES) or processed
            if time.monotonic() - refreshed_at >= 15:
                refresh_queue_metrics()
                refreshed_at = time.monotonic()
            if not processed:
                time.sleep(WORKER_POLL_SECONDS)
        except Exception as error:
            print(f"Worker {worker_name} loop failed: {error}", flush=True)
            time.sleep(max(WORKER_POLL_SECONDS, 3))
    WORKER_INFO.labels(worker_name).set(0)
    print(f"Atlas worker stopped: {worker_name}", flush=True)


if __name__ == "__main__":
    main()
