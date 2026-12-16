import hashlib
import hmac
import json
import math
import os
import tempfile
import threading
import time
import uuid
import re
from contextlib import contextmanager
from functools import wraps
from datetime import date, datetime
from pathlib import Path
from typing import Any, Literal

import boto3
import duckdb
from botocore.config import Config
import psycopg
import psutil
import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import StreamingResponse
from fastapi import Request, Response
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Gauge, Histogram, generate_latest
from pydantic import BaseModel, Field
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

DATABASE_URL = os.environ["DATABASE_URL"]
ENGINE_API_KEY = os.environ["ENGINE_API_KEY"]
NODE_ENV = os.getenv("NODE_ENV", "development")
if NODE_ENV == "production":
    missing = [name for name in ("S3_BUCKET",) if not os.getenv(name)]
    if missing:
        raise RuntimeError("Missing production storage configuration: " + ", ".join(missing))
S3_ENDPOINT = os.getenv("S3_ENDPOINT") or None
S3_BUCKET = os.getenv("S3_BUCKET", "atlas-data")
S3_ACCESS_KEY = os.getenv("S3_ACCESS_KEY") or None
S3_SECRET_KEY = os.getenv("S3_SECRET_KEY") or None
if bool(S3_ACCESS_KEY) != bool(S3_SECRET_KEY):
    raise RuntimeError("S3_ACCESS_KEY and S3_SECRET_KEY must be set together, or both left empty when using an IAM role.")
STAGING_DIR = Path(os.getenv("STAGING_DIR", "/data/uploads"))
MAX_ROWS = int(os.getenv("MAX_ASYNC_DATASET_ROWS", "2000000"))
WORKER_POLL_SECONDS = float(os.getenv("WORKER_POLL_SECONDS", "1.5"))
S3_REGION = os.getenv("S3_REGION", "us-east-1")
S3_DR_BUCKET = os.getenv("S3_DR_BUCKET") or None
S3_DR_REGION = os.getenv("S3_DR_REGION", "")
S3_DR_ENDPOINT = os.getenv("S3_DR_ENDPOINT") or None
S3_VERSIONED_STORAGE = os.getenv("S3_VERSIONED_STORAGE", "false").lower() == "true"
DATABASE_SSLMODE = os.getenv("DATABASE_SSLMODE", "require" if NODE_ENV == "production" else "disable")
DATABASE_SSLROOTCERT = os.getenv("DATABASE_SSLROOTCERT") or None
if DATABASE_SSLMODE not in {"disable", "allow", "prefer", "require", "verify-ca", "verify-full"}:
    raise RuntimeError("DATABASE_SSLMODE must be a supported libpq SSL mode.")
if NODE_ENV == "production" and DATABASE_SSLMODE in {"disable", "allow", "prefer"}:
    raise RuntimeError("Production database connections must use require, verify-ca or verify-full.")
if NODE_ENV == "production" and S3_VERSIONED_STORAGE and (not S3_DR_BUCKET or not S3_DR_REGION):
    raise RuntimeError("Versioned production storage requires S3_DR_BUCKET and S3_DR_REGION.")
PARQUET_CACHE_DIR = Path(os.getenv("PARQUET_CACHE_DIR", "/data/cache"))
PARQUET_CACHE_MAX_BYTES = int(os.getenv("PARQUET_CACHE_MAX_BYTES", str(20 * 1024 * 1024 * 1024)))
PARQUET_CACHE_TTL_SECONDS = int(os.getenv("PARQUET_CACHE_TTL_SECONDS", "86400"))
DUCKDB_THREADS = max(1, min(32, int(os.getenv("DUCKDB_THREADS", "4"))))
DUCKDB_MEMORY_LIMIT = os.getenv("DUCKDB_MEMORY_LIMIT", "2GB")
if not re.fullmatch(r"\d+(?:KB|MB|GB|TB)", DUCKDB_MEMORY_LIMIT.upper()):
    raise RuntimeError("DUCKDB_MEMORY_LIMIT must look like 512MB or 2GB.")
MAX_QUERY_CONCURRENCY = max(1, min(32, int(os.getenv("QUERY_CONCURRENCY", "4"))))
QUERY_SEMAPHORE = threading.BoundedSemaphore(MAX_QUERY_CONCURRENCY)
CACHE_LOCK_GUARD = threading.Lock()
CACHE_LOCKS: dict[str, threading.Lock] = {}
CACHE_HITS = Counter("atlas_engine_parquet_cache_hits_total", "Parquet cache hits.")
CACHE_MISSES = Counter("atlas_engine_parquet_cache_misses_total", "Parquet cache misses.")
CACHE_BYTES = Gauge("atlas_engine_parquet_cache_bytes", "Current Parquet cache size in bytes.")
HTTP_REQUESTS = Counter("atlas_engine_http_requests_total", "Analytics API requests.", ["method", "path", "status"])
HTTP_DURATION = Histogram("atlas_engine_http_request_duration_seconds", "Analytics API request latency.", ["method", "path"])
ANALYTICS_JOBS = Counter("atlas_engine_jobs_total", "Analytics worker jobs.", ["job_type", "result"])
STORAGE_DELETIONS = Counter("atlas_engine_storage_deletions_total", "Object storage deletion jobs.", ["result"])

s3 = boto3.client(
    "s3",
    endpoint_url=S3_ENDPOINT,
    aws_access_key_id=S3_ACCESS_KEY,
    aws_secret_access_key=S3_SECRET_KEY,
    region_name=S3_REGION,
    config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 3, "mode": "standard"}),
)

s3_dr = boto3.client(
    "s3",
    endpoint_url=S3_DR_ENDPOINT or S3_ENDPOINT,
    aws_access_key_id=S3_ACCESS_KEY,
    aws_secret_access_key=S3_SECRET_KEY,
    region_name=S3_DR_REGION or S3_REGION,
    config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 3, "mode": "standard"}),
) if S3_DR_BUCKET else None

app = FastAPI(title="Atlas Analytics Engine", version="1.1.0")


@app.middleware("http")
async def prometheus_http_metrics(request: Request, call_next):
    started = time.perf_counter()
    response = await call_next(request)
    path = request.url.path
    HTTP_REQUESTS.labels(request.method, path, str(response.status_code)).inc()
    HTTP_DURATION.labels(request.method, path).observe(time.perf_counter() - started)
    return response


@app.get("/metrics")
def metrics():
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)


@contextmanager
def query_slot():
    if not QUERY_SEMAPHORE.acquire(timeout=1.0):
        raise HTTPException(status_code=429, detail="Analytics concurrency limit reached; retry shortly.")
    try:
        yield
    finally:
        QUERY_SEMAPHORE.release()


def query_concurrency_limited(function):
    @wraps(function)
    def wrapped(*args, **kwargs):
        with query_slot():
            return function(*args, **kwargs)
    return wrapped


def duckdb_connect():
    connection = duckdb.connect()
    connection.execute(f"SET threads={DUCKDB_THREADS}")
    connection.execute(f"SET memory_limit='{DUCKDB_MEMORY_LIMIT}'")
    connection.execute("SET preserve_insertion_order=false")
    connection.execute("SET temp_directory='/data/duckdb-tmp'")
    return connection


def db():
    options: dict[str, Any] = {"row_factory": dict_row, "sslmode": DATABASE_SSLMODE}
    if DATABASE_SSLROOTCERT:
        options["sslrootcert"] = DATABASE_SSLROOTCERT
    return psycopg.connect(DATABASE_URL, **options)


def require_internal(x_atlas_engine_key: str | None = Header(default=None)):
    if not x_atlas_engine_key or not hmac.compare_digest(x_atlas_engine_key, ENGINE_API_KEY):
        raise HTTPException(status_code=401, detail="Invalid internal service key")


def quote_identifier(value: str) -> str:
    if not value or "\x00" in value:
        raise ValueError("Invalid SQL identifier")
    return '"' + value.replace('"', '""') + '"'


def object_key(dataset_id: str, version: int) -> str:
    return f"datasets/{dataset_id}/versions/{version}/data.parquet"


def temp_path(prefix: str, suffix: str) -> Path:
    descriptor, filename = tempfile.mkstemp(prefix=prefix, suffix=suffix)
    os.close(descriptor)
    return Path(filename)


def checksum_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def as_json_value(value: Any) -> Any:
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if hasattr(value, "as_tuple"):
        return float(value)
    if isinstance(value, float) and (value != value or value in (float("inf"), float("-inf"))):
        return None
    return value


def read_asset(dataset_id: str, version: int) -> tuple[dict, dict]:
    with db() as conn:
        dataset = conn.execute(
            "SELECT id,workspace_id,name,row_count,current_version,columns FROM datasets WHERE id=%s",
            (dataset_id,),
        ).fetchone()
        asset = conn.execute(
            "SELECT raw_object_key,parquet_object_key,row_count,parquet_size_bytes,checksum_sha256 "
            "FROM dataset_assets WHERE dataset_id=%s AND version_number=%s",
            (dataset_id, version),
        ).fetchone()
    if not dataset:
        raise HTTPException(status_code=404, detail="Dataset not found")
    if not asset:
        raise HTTPException(status_code=409, detail="Parquet materialization is not ready")
    return dataset, asset


def download_parquet(asset: dict) -> Path:
    PARQUET_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    key = str(asset["parquet_object_key"])
    checksum = str(asset.get("checksum_sha256") or "")
    cache_id = hashlib.sha256((key + ":" + checksum).encode("utf-8")).hexdigest()
    target = PARQUET_CACHE_DIR / (cache_id + ".parquet")
    with CACHE_LOCK_GUARD:
        lock = CACHE_LOCKS.setdefault(cache_id, threading.Lock())
    with lock:
        if target.is_file():
            age = time.time() - target.stat().st_mtime
            if age <= PARQUET_CACHE_TTL_SECONDS:
                os.utime(target, None)
                CACHE_HITS.inc()
                return target
            target.unlink(missing_ok=True)

        CACHE_MISSES.inc()
        temporary = PARQUET_CACHE_DIR / (cache_id + "." + uuid.uuid4().hex + ".tmp")
        try:
            s3.download_file(S3_BUCKET, key, str(temporary))
            actual_checksum = checksum_file(temporary)
            if checksum and not hmac.compare_digest(actual_checksum, checksum):
                raise ValueError("Parquet checksum mismatch for " + key)
            os.replace(temporary, target)
        except Exception:
            temporary.unlink(missing_ok=True)
            raise

    evict_parquet_cache(exclude=target)
    return target


def evict_parquet_cache(exclude: Path | None = None):
    files = [path for path in PARQUET_CACHE_DIR.glob("*.parquet") if path.is_file()]
    total = sum(path.stat().st_size for path in files)
    now = time.time()
    for path in sorted(files, key=lambda item: item.stat().st_mtime):
        age = now - path.stat().st_mtime
        if path != exclude and (total > PARQUET_CACHE_MAX_BYTES or age > PARQUET_CACHE_TTL_SECONDS):
            size = path.stat().st_size
            path.unlink(missing_ok=True)
            total -= size
    CACHE_BYTES.set(max(total, 0))


def coerce_parquet_value(value: Any, kind: str, column: str, row_number: int):
    if value is None:
        return None
    if kind == "DOUBLE":
        try:
            number = float(value)
        except (TypeError, ValueError, OverflowError) as error:
            raise ValueError(f"Valor numérico inválido na coluna '{column}', linha {row_number}.") from error
        if not math.isfinite(number):
            raise ValueError(f"Valor numérico não finito na coluna '{column}', linha {row_number}.")
        return number
    if kind == "BOOLEAN":
        if isinstance(value, bool):
            return value
        normalized = str(value).strip().lower()
        if normalized in ("true", "1", "sim", "yes", "s"):
            return True
        if normalized in ("false", "0", "não", "nao", "no", "n"):
            return False
        raise ValueError(f"Valor booleano inválido na coluna '{column}', linha {row_number}.")
    return str(value)


def build_parquet_from_postgres(dataset_id: str, version: int, columns: list[dict], target: Path):
    if not columns:
        raise ValueError("Dataset does not contain columns")
    types = []
    for column in columns:
        column_type = column.get("type")
        sql_type = "DOUBLE" if column_type == "number" else "BOOLEAN" if column_type == "boolean" else "VARCHAR"
        types.append((column["key"], sql_type))
    con = duckdb_connect()
    try:
        declaration = ", ".join(f"{quote_identifier(key)} {kind}" for key, kind in types)
        con.execute(f"CREATE TABLE dataset_data ({declaration})")
        placeholders = ", ".join(["?"] * len(types))
        insert_sql = f"INSERT INTO dataset_data VALUES ({placeholders})"
        with db() as pg:
            cursor = pg.cursor(name="atlas_dataset_stream")
            cursor.execute(
                "SELECT data FROM dataset_rows WHERE dataset_id=%s AND version_number=%s ORDER BY row_index",
                (dataset_id, version),
            )
            count = 0
            while True:
                records = cursor.fetchmany(5000)
                if not records:
                    break
                batch = []
                for offset, record in enumerate(records):
                    row = record["data"] or {}
                    values = [
                        coerce_parquet_value(row.get(key), kind, key, count + offset + 1)
                        for key, kind in types
                    ]
                    batch.append(tuple(values))
                con.executemany(insert_sql, batch)
                count += len(batch)
            cursor.close()
        if count > MAX_ROWS:
            raise ValueError(f"Dataset exceeds configured row limit ({MAX_ROWS})")
        con.execute(
            f"COPY dataset_data TO '{str(target).replace(chr(39), chr(39) * 2)}' "
            "(FORMAT PARQUET, COMPRESSION ZSTD)"
        )
        return count
    finally:
        con.close()


def store_parquet(dataset_id: str, version: int, workspace_id: str, raw_key: str | None, parquet_path: Path, row_count: int):
    key = object_key(dataset_id, version)
    s3.upload_file(str(parquet_path), S3_BUCKET, key, ExtraArgs={"ContentType": "application/vnd.apache.parquet"})
    size = parquet_path.stat().st_size
    checksum = checksum_file(parquet_path)
    with db() as conn:
        conn.execute(
            "INSERT INTO dataset_assets(dataset_id,version_number,raw_object_key,parquet_object_key,row_count,parquet_size_bytes,checksum_sha256) "
            "VALUES(%s,%s,%s,%s,%s,%s,%s) "
            "ON CONFLICT(dataset_id,version_number) DO UPDATE SET raw_object_key=EXCLUDED.raw_object_key,"
            "parquet_object_key=EXCLUDED.parquet_object_key,row_count=EXCLUDED.row_count,"
            "parquet_size_bytes=EXCLUDED.parquet_size_bytes,checksum_sha256=EXCLUDED.checksum_sha256,created_at=NOW()",
            (dataset_id, version, raw_key, key, row_count, size, checksum),
        )
    return key, size, checksum


def process_materialize(job: dict):
    dataset_id = str(job["dataset_id"])
    version = int((job.get("payload") or {}).get("version", 1))
    with db() as conn:
        version_row = conn.execute(
            "SELECT d.id,d.workspace_id,v.columns,v.row_count FROM datasets d "
            "JOIN dataset_versions v ON v.dataset_id=d.id AND v.version_number=%s WHERE d.id=%s",
            (version, dataset_id),
        ).fetchone()
    dataset = version_row
    if not dataset:
        raise ValueError("Dataset/version disappeared before materialization")
    raw_key = None
    source_path = job.get("file_path")
    if source_path and Path(source_path).is_file():
        raw_key = f"raw/{dataset['workspace_id']}/{dataset_id}/{uuid.uuid4().hex}.csv"
        s3.upload_file(source_path, S3_BUCKET, raw_key, ExtraArgs={"ContentType": "text/csv"})
    temp = temp_path("atlas-materialize-", ".parquet")
    try:
        count = build_parquet_from_postgres(dataset_id, version, dataset["columns"], temp)
        key, size, checksum = store_parquet(
            dataset_id, version, str(dataset["workspace_id"]), raw_key, temp, count
        )
        if source_path:
            Path(source_path).unlink(missing_ok=True)
        return {
            "datasetId": dataset_id,
            "version": version,
            "rows": count,
            "parquetObjectKey": key,
            "rawObjectKey": raw_key,
            "parquetBytes": size,
            "sha256": checksum,
        }
    finally:
        temp.unlink(missing_ok=True)


def map_duckdb_type(type_name: str) -> str:
    kind = type_name.upper()
    if any(token in kind for token in ("INT", "DECIMAL", "DOUBLE", "FLOAT", "NUMERIC", "HUGEINT")):
        return "number"
    if kind == "BOOLEAN":
        return "boolean"
    if kind in ("DATE", "TIMESTAMP", "TIMESTAMP WITH TIME ZONE"):
        return "date"
    return "text"


def process_transform(job: dict):
    dataset_id = str(job["dataset_id"])
    operations = (job.get("payload") or {}).get("operations", [])
    if not operations or len(operations) > 20:
        raise ValueError("Invalid transformation list")
    requested_version = int((job.get("payload") or {}).get("sourceVersion", 0) or 0)
    with db() as pg:
        dataset = pg.execute(
            "SELECT id,workspace_id,name,current_version,columns,row_count,created_by FROM datasets WHERE id=%s",
            (dataset_id,),
        ).fetchone()
        if not dataset:
            raise ValueError("Dataset not found")
        previous_version = requested_version or int(dataset["current_version"])
        if int(dataset["current_version"]) != previous_version:
            raise ValueError(
                f"Dataset version changed before transformation (requested {previous_version}, current {dataset['current_version']})."
            )
        asset = pg.execute(
            "SELECT raw_object_key,parquet_object_key,checksum_sha256 FROM dataset_assets WHERE dataset_id=%s AND version_number=%s",
            (dataset_id, previous_version),
        ).fetchone()
        if not asset:
            raise ValueError("Dataset Parquet asset is not ready")
        columns = [dict(column) for column in dataset["columns"]]

    target = temp_path("atlas-transform-out-", ".parquet")
    try:
        source = download_parquet(asset)
        con = duckdb_connect()
        try:
            source_sql = str(source).replace("'", "''")
            con.execute(f"CREATE TABLE dataset_data AS SELECT * FROM read_parquet('{source_sql}')")
            for operation in operations:
                kind = operation.get("type")
                if kind == "rename":
                    old = operation.get("from", "")
                    new_label = operation.get("to", "")
                    column = next((item for item in columns if item["key"] == old), None)
                    if not column:
                        raise ValueError(f"Column not found: {old}")
                    new_key = "".join(char.lower() if char.isalnum() else "_" for char in new_label).strip("_")[:48]
                    if not new_key or any(item["key"] == new_key for item in columns):
                        raise ValueError("Invalid or duplicated target column")
                    con.execute(f"ALTER TABLE dataset_data RENAME COLUMN {quote_identifier(old)} TO {quote_identifier(new_key)}")
                    column["key"] = new_key
                    column["label"] = new_label
                elif kind == "drop":
                    key = operation.get("column", "")
                    if not any(item["key"] == key for item in columns):
                        raise ValueError(f"Column not found: {key}")
                    con.execute(f"ALTER TABLE dataset_data DROP COLUMN {quote_identifier(key)}")
                    columns = [item for item in columns if item["key"] != key]
                elif kind == "trim":
                    key = operation.get("column", "")
                    column = next((item for item in columns if item["key"] == key), None)
                    if not column:
                        raise ValueError(f"Column not found: {key}")
                    if column.get("type") != "text":
                        raise ValueError("Trim is only supported for text columns")
                    con.execute(
                        f"UPDATE dataset_data SET {quote_identifier(key)} = trim({quote_identifier(key)}) "
                        f"WHERE {quote_identifier(key)} IS NOT NULL"
                    )
                elif kind == "fill":
                    key = operation.get("column", "")
                    if not any(item["key"] == key for item in columns):
                        raise ValueError(f"Column not found: {key}")
                    con.execute(
                        f"UPDATE dataset_data SET {quote_identifier(key)} = ? "
                        f"WHERE {quote_identifier(key)} IS NULL OR CAST({quote_identifier(key)} AS VARCHAR) = ''",
                        [operation.get("value")],
                    )
                else:
                    raise ValueError("Unsupported transformation operation")

            description = "Transformação assíncrona"
            info = con.execute("DESCRIBE SELECT * FROM dataset_data").fetchall()
            updated_columns = []
            for name, type_name, *_ in info:
                old = next((item for item in columns if item["key"] == name), {})
                updated_columns.append({
                    "key": name,
                    "label": old.get("label", name),
                    "type": map_duckdb_type(type_name),
                    "nullable": True,
                })
            con.execute(
                f"COPY dataset_data TO '{str(target).replace(chr(39), chr(39) * 2)}' "
                "(FORMAT PARQUET, COMPRESSION ZSTD)"
            )
            if not updated_columns:
                raise ValueError("A dataset must keep at least one column")
            row_count = int(con.execute("SELECT COUNT(*) FROM dataset_data").fetchone()[0])
            new_object_key = ""
            with db() as pg:
                with pg.transaction():
                    locked = pg.execute(
                        "SELECT current_version FROM datasets WHERE id=%s FOR UPDATE",
                        (dataset_id,),
                    ).fetchone()
                    if not locked or int(locked["current_version"]) != previous_version:
                        raise ValueError("Dataset changed while the transformation was running; no version was committed.")
                    next_version = int(pg.execute(
                        "SELECT COALESCE(MAX(version_number),0)+1 AS version FROM dataset_versions WHERE dataset_id=%s",
                        (dataset_id,),
                    ).fetchone()["version"])
                    new_object_key = object_key(dataset_id, next_version)
                    s3.upload_file(str(target), S3_BUCKET, new_object_key, ExtraArgs={"ContentType": "application/vnd.apache.parquet"})
                    pg.execute(
                        "INSERT INTO dataset_versions(dataset_id,version_number,parent_version,columns,row_count,description,transformations,created_by) "
                        "VALUES(%s,%s,%s,%s,%s,%s,%s,%s)",
                        (
                            dataset_id, next_version, previous_version, Jsonb(updated_columns),
                            row_count, description, Jsonb(operations), job["requested_by"],
                        ),
                    )
                    cursor = con.execute("SELECT * FROM dataset_data")
                    index = 0
                    while True:
                        rows = cursor.fetchmany(1000)
                        if not rows:
                            break
                        placeholders = ", ".join(["(%s,%s,%s,%s)"] * len(rows))
                        values = []
                        for row in rows:
                            data = {
                                column["key"]: as_json_value(value)
                                for column, value in zip(updated_columns, row)
                            }
                            values.extend([dataset_id, next_version, index, Jsonb(data)])
                            index += 1
                        pg.execute(
                            f"INSERT INTO dataset_rows(dataset_id,version_number,row_index,data) VALUES {placeholders}",
                            values,
                        )
                    pg.execute(
                        "UPDATE datasets SET columns=%s,row_count=%s,column_count=%s,current_version=%s,updated_at=NOW() WHERE id=%s",
                        (Jsonb(updated_columns), row_count, len(updated_columns), next_version, dataset_id),
                    )
                    pg.execute(
                        "INSERT INTO dataset_assets(dataset_id,version_number,raw_object_key,parquet_object_key,row_count,parquet_size_bytes,checksum_sha256) "
                        "VALUES(%s,%s,%s,%s,%s,%s,%s)",
                        (
                            dataset_id, next_version, asset["raw_object_key"], new_object_key,
                            row_count, target.stat().st_size, checksum_file(target),
                        ),
                    )
            return {"datasetId": dataset_id, "version": next_version, "rows": row_count, "columns": len(updated_columns), "parquetObjectKey": new_object_key}
        finally:
            con.close()
    finally:
        target.unlink(missing_ok=True)


def process_export(job: dict):
    dataset_id = str(job["dataset_id"])
    with db() as pg:
        dataset = pg.execute(
            "SELECT workspace_id,name,current_version FROM datasets WHERE id=%s",
            (dataset_id,),
        ).fetchone()
        if not dataset:
            raise ValueError("Dataset not found")
        requested_version = int((job.get("payload") or {}).get("sourceVersion", dataset["current_version"]))
        version_row = pg.execute(
            "SELECT columns,row_count FROM dataset_versions WHERE dataset_id=%s AND version_number=%s",
            (dataset_id, requested_version),
        ).fetchone()
    if not version_row:
        raise ValueError("Requested dataset version not found")
    dataset["columns"] = version_row["columns"]
    dataset["current_version"] = requested_version
    _, asset = read_asset(dataset_id, requested_version)
    source = download_parquet(asset)
    target = temp_path("atlas-export-", ".csv")
    try:
        con = duckdb_connect()
        try:
            source_sql = str(source).replace("'", "''")
            target_sql = str(target).replace("'", "''")
            selected = []
            for column in dataset["columns"]:
                identifier = quote_identifier(column["key"])
                if column.get("type") in ("text", "mixed"):
                    selected.append(
                        f"CASE WHEN left(CAST({identifier} AS VARCHAR), 1) IN "
                        f"('=', '+', '-', '@', chr(9), chr(13)) "
                        f"THEN chr(39) || CAST({identifier} AS VARCHAR) ELSE {identifier} END AS {identifier}"
                    )
                else:
                    selected.append(identifier)
            projection = ", ".join(selected)
            con.execute(
                f"COPY (SELECT {projection} FROM read_parquet('{source_sql}')) "
                f"TO '{target_sql}' (HEADER, DELIMITER ',')"
            )
        finally:
            con.close()
        key = f"exports/{dataset['workspace_id']}/{job['id']}.csv"
        s3.upload_file(str(target), S3_BUCKET, key, ExtraArgs={"ContentType": "text/csv"})
        return {"objectKey": key, "filename": f"{dataset['name']}.csv", "rows": int(asset["row_count"]), "bytes": target.stat().st_size}
    finally:
        target.unlink(missing_ok=True)


def process_benchmark(job: dict):
    sizes = (job.get("payload") or {}).get("sizes", [100000, 500000, 1000000, 2000000])
    allowed = {100000, 500000, 1000000, 2000000}
    sizes = [int(size) for size in sizes if int(size) in allowed]
    if not sizes:
        raise ValueError("No supported benchmark sizes were requested")

    process = psutil.Process()
    baseline = process.memory_info().rss
    peak = [baseline]
    stop = threading.Event()

    def monitor():
        while not stop.wait(0.05):
            try:
                peak[0] = max(peak[0], process.memory_info().rss)
            except psutil.Error:
                return

    watcher = threading.Thread(target=monitor, daemon=True)
    watcher.start()
    results = []
    root = Path(tempfile.mkdtemp(prefix="atlas-benchmark-"))
    con = duckdb_connect()
    try:
        con.execute("PRAGMA threads=2")
        for size in sizes:
            target = root / f"benchmark-{size}.parquet"
            started = time.perf_counter()
            con.execute("CREATE OR REPLACE TABLE benchmark_data AS SELECT i::BIGINT AS record_id, (i % 1000)::INTEGER AS segment, (i * 1.25)::DOUBLE AS amount FROM range(?) t(i)", [size])
            con.execute(
                f"COPY benchmark_data TO '{str(target).replace(chr(39), chr(39) * 2)}' "
                "(FORMAT PARQUET, COMPRESSION ZSTD)"
            )
            aggregate = con.execute(
                "SELECT segment, COUNT(*) AS records, SUM(amount) AS total FROM benchmark_data GROUP BY segment"
            ).fetchall()
            elapsed_ms = (time.perf_counter() - started) * 1000
            file_bytes = target.stat().st_size
            results.append({
                "rows": size,
                "elapsedMs": round(elapsed_ms, 2),
                "rowsPerSecond": round(size / max(elapsed_ms / 1000, 0.001), 2),
                "parquetBytes": file_bytes,
                "groups": len(aggregate),
                "peakRssMb": round(max(0, peak[0] - baseline) / (1024 * 1024), 2),
            })
            target.unlink(missing_ok=True)
    finally:
        con.close()
        stop.set()
        watcher.join(timeout=1)
        for path in root.glob("*"):
            path.unlink(missing_ok=True)
        root.rmdir()
    return {"engine": "DuckDB", "format": "Parquet/ZSTD", "results": results, "note": "Benchmark sintético; resultados variam conforme CPU, RAM e disco do host."}


def process_one_job(allowed_types: list[str] | None = None) -> bool:
    job_types = allowed_types or ["materialize", "transform", "export", "benchmark"]
    with db() as conn:
        with conn.transaction():
            job = conn.execute(
                "SELECT * FROM analytics_jobs "
                "WHERE job_type = ANY(%s) AND ("
                "(status='queued' AND next_run_at <= NOW()) OR "
                "(status='processing' AND locked_at < NOW() - INTERVAL '10 minutes')) "
                "ORDER BY CASE WHEN job_type='materialize' THEN 0 ELSE 1 END, created_at ASC "
                "FOR UPDATE SKIP LOCKED LIMIT 1",
                (job_types,),
            ).fetchone()
            if not job:
                return False
            conn.execute(
                "UPDATE analytics_jobs SET status='processing',attempts=attempts+1,locked_at=NOW(),"
                "started_at=COALESCE(started_at,NOW()),error_message=NULL,updated_at=NOW() WHERE id=%s",
                (job["id"],),
            )
            job["attempts"] = int(job["attempts"]) + 1

    heartbeat_stop = threading.Event()
    def refresh_lease():
        while not heartbeat_stop.wait(30):
            try:
                with db() as conn:
                    conn.execute(
                        "UPDATE analytics_jobs SET locked_at=NOW(),updated_at=NOW() "
                        "WHERE id=%s AND status='processing'",
                        (job["id"],),
                    )
            except Exception as error:
                print(f"Could not refresh lease for analytics job {job['id']}: {error}", flush=True)
    heartbeat = threading.Thread(target=refresh_lease, daemon=True, name=f"atlas-job-heartbeat-{job['id']}")
    heartbeat.start()
    try:
        job_type = job["job_type"]
        if job_type == "materialize":
            result = process_materialize(job)
        elif job_type == "transform":
            result = process_transform(job)
        elif job_type == "export":
            result = process_export(job)
        elif job_type == "benchmark":
            result = process_benchmark(job)
        else:
            raise ValueError(f"Unsupported analytics job type: {job_type}")
        with db() as conn:
            conn.execute(
                "UPDATE analytics_jobs SET status='completed',result=%s,error_message=NULL,finished_at=NOW(),"
                "locked_at=NULL,updated_at=NOW() WHERE id=%s",
                (Jsonb(result), job["id"]),
            )
        ANALYTICS_JOBS.labels(job_type, "completed").inc()
        print(f"Analytics job {job['id']} ({job_type}) completed", flush=True)
    except Exception as error:
        message = str(error)[:1000] or "Unknown analytics processing error"
        with db() as conn:
            conn.execute(
                "UPDATE analytics_jobs SET status=CASE WHEN attempts < 3 THEN 'queued' ELSE 'failed' END,"
                "next_run_at=CASE WHEN attempts < 3 THEN NOW() + make_interval(secs => "
                "LEAST(300, (5 * POWER(2, GREATEST(attempts - 1, 0)))::integer)) ELSE next_run_at END,"
                "error_message=%s,locked_at=NULL,finished_at=CASE WHEN attempts >= 3 THEN NOW() ELSE NULL END,"
                "updated_at=NOW() WHERE id=%s",
                (message, job["id"]),
            )
        ANALYTICS_JOBS.labels(job_type, "failed").inc()
        print(f"Analytics job {job['id']} failed: {message}", flush=True)
    finally:
        heartbeat_stop.set()
        heartbeat.join(timeout=1)
    return True


class Filter(BaseModel):
    column: str
    operator: Literal["eq", "neq", "contains", "gt", "gte", "lt", "lte", "isEmpty", "notEmpty"]
    value: str | int | float | bool | None = None


class AggregateInput(BaseModel):
    datasetId: str
    version: int | None = None
    groupBy: str | None = None
    measure: str | None = None
    aggregation: Literal["count", "sum", "avg", "min", "max"] = "count"
    filters: list[Filter] = Field(default_factory=list, max_length=20)
    limit: int = Field(default=20, ge=1, le=100)


class CorrelationInput(BaseModel):
    datasetId: str
    version: int | None = None
    columns: list[str] = Field(min_length=2, max_length=12)


def table_for_dataset(dataset_id: str, version: int | None):
    with db() as conn:
        dataset = conn.execute(
            "SELECT id,name,workspace_id,current_version,columns FROM datasets WHERE id=%s",
            (dataset_id,),
        ).fetchone()
    if not dataset:
        raise HTTPException(status_code=404, detail="Dataset not found")
    selected_version = int(version or dataset["current_version"])
    with db() as conn:
        asset = conn.execute(
            "SELECT parquet_object_key,row_count,checksum_sha256 FROM dataset_assets WHERE dataset_id=%s AND version_number=%s",
            (dataset_id, selected_version),
        ).fetchone()
    if not asset:
        raise HTTPException(status_code=409, detail="Dataset is not materialized in Parquet yet")
    return dataset, selected_version, asset


@app.get("/health")
def health():
    try:
        with db() as conn:
            conn.execute("SELECT 1")
        s3.head_bucket(Bucket=S3_BUCKET)
        return {"status": "ok", "service": "atlas-engine", "database": "connected", "objectStorage": "connected"}
    except Exception as error:
        raise HTTPException(status_code=503, detail=f"Engine dependency unavailable: {error}")


@app.post("/internal/aggregate", dependencies=[Depends(require_internal)])
@query_concurrency_limited
def aggregate(input: AggregateInput):
    dataset, version, asset = table_for_dataset(input.datasetId, input.version)
    valid_columns = {column["key"] for column in dataset["columns"]}
    if input.groupBy and input.groupBy not in valid_columns:
        raise HTTPException(status_code=400, detail="Unknown group column")
    if input.measure and input.measure not in valid_columns:
        raise HTTPException(status_code=400, detail="Unknown measure column")
    if input.aggregation != "count" and not input.measure:
        raise HTTPException(status_code=400, detail="A measure column is required")
    if input.aggregation != "count":
        measure = next(column for column in dataset["columns"] if column["key"] == input.measure)
        if measure["type"] != "number":
            raise HTTPException(status_code=400, detail="Aggregation requires a numeric measure")
    conditions = []
    params: list[Any] = []
    for item in input.filters:
        if item.column not in valid_columns:
            raise HTTPException(status_code=400, detail="Unknown filter column")
        column = quote_identifier(item.column)
        if item.operator == "isEmpty":
            conditions.append(f"({column} IS NULL OR CAST({column} AS VARCHAR) = '')")
        elif item.operator == "notEmpty":
            conditions.append(f"({column} IS NOT NULL AND CAST({column} AS VARCHAR) <> '')")
        elif item.operator == "contains":
            conditions.append(f"CAST({column} AS VARCHAR) ILIKE ?")
            params.append(f"%{item.value or ''}%")
        else:
            operators = {"eq": "=", "neq": "<>", "gt": ">", "gte": ">=", "lt": "<", "lte": "<="}
            conditions.append(f"{column} {operators[item.operator]} ?")
            params.append(item.value)
    where = " WHERE " + " AND ".join(conditions) if conditions else ""
    source = download_parquet(asset)
    con = duckdb_connect()
    try:
        source_sql = str(source).replace("'", "''")
        con.execute(f"CREATE VIEW dataset_data AS SELECT * FROM read_parquet('{source_sql}')")
        total = int(con.execute("SELECT COUNT(*) FROM dataset_data" + where, params).fetchone()[0])
        measure_sql = "COUNT(*)" if input.aggregation == "count" else f"{input.aggregation.upper()}({quote_identifier(input.measure or '')})"
        if input.groupBy:
            group = quote_identifier(input.groupBy)
            sql = (
                f"SELECT COALESCE(CAST({group} AS VARCHAR), '(vazio)') AS label, "
                f"{measure_sql} AS value, COUNT(*) AS records FROM dataset_data{where} "
                f"GROUP BY {group} ORDER BY value DESC LIMIT ?"
            )
            rows = con.execute(sql, params + [input.limit]).fetchall()
        else:
            sql = f"SELECT 'Total' AS label, {measure_sql} AS value, COUNT(*) AS records FROM dataset_data{where}"
            rows = con.execute(sql, params).fetchall()
        output = [{"label": row[0], "value": as_json_value(row[1]) or 0, "records": int(row[2])} for row in rows]
        groups = int(con.execute(f"SELECT COUNT(*) FROM (SELECT 1 FROM dataset_data{where} GROUP BY {quote_identifier(input.groupBy)}) g", params).fetchone()[0]) if input.groupBy else 1
        if not total and not input.groupBy:
            output = [{"label": "Total", "value": 0, "records": 0}]
        return {
            "rows": output,
            "totalRecords": total,
            "matchedGroups": groups,
            "dataset": {"id": dataset["id"], "name": dataset["name"]},
            "aggregation": input.aggregation,
            "engine": "DuckDB",
            "version": version,
            "sampled": False,
        }
    finally:
        con.close()


@app.post("/internal/correlation", dependencies=[Depends(require_internal)])
@query_concurrency_limited
def correlation(input: CorrelationInput):
    dataset, version, asset = table_for_dataset(input.datasetId, input.version)
    types = {column["key"]: column["type"] for column in dataset["columns"]}
    for key in input.columns:
        if types.get(key) != "number":
            raise HTTPException(status_code=400, detail=f"Column is missing or not numeric: {key}")
    source = download_parquet(asset)
    con = duckdb_connect()
    try:
        source_sql = str(source).replace("'", "''")
        con.execute(f"CREATE VIEW dataset_data AS SELECT * FROM read_parquet('{source_sql}')")
        matrix = []
        for row_key in input.columns:
            values = []
            for column_key in input.columns:
                value = con.execute(
                    f"SELECT corr({quote_identifier(row_key)}, {quote_identifier(column_key)}) FROM dataset_data"
                ).fetchone()[0]
                values.append(round(float(value), 4) if value is not None else None)
            matrix.append({"column": row_key, "values": values})
        row_count = int(con.execute("SELECT COUNT(*) FROM dataset_data").fetchone()[0])
        return {
            "dataset": {"id": dataset["id"], "name": dataset["name"]},
            "columns": input.columns,
            "matrix": matrix,
            "sampleSize": row_count,
            "method": "pearson",
            "engine": "DuckDB",
            "version": version,
            "sampled": False,
        }
    finally:
        con.close()


@app.get("/internal/jobs/{job_id}/download", dependencies=[Depends(require_internal)])
def download_export(job_id: str):
    with db() as conn:
        job = conn.execute(
            "SELECT status,job_type,result FROM analytics_jobs WHERE id=%s",
            (job_id,),
        ).fetchone()
    if not job or job["status"] != "completed" or job["job_type"] != "export":
        raise HTTPException(status_code=404, detail="Export file not found")
    key = (job["result"] or {}).get("objectKey")
    if not key:
        raise HTTPException(status_code=404, detail="Export object is missing")
    try:
        body = s3.get_object(Bucket=S3_BUCKET, Key=key)["Body"]
    except Exception:
        raise HTTPException(status_code=404, detail="Export object is missing")

    def stream():
        try:
            while True:
                chunk = body.read(1024 * 1024)
                if not chunk:
                    break
                yield chunk
        finally:
            body.close()

    return StreamingResponse(stream(), media_type="text/csv; charset=utf-8")


def purge_all_object_versions(client, bucket: str, key: str):
    key_marker = None
    version_marker = None
    while True:
        arguments = {"Bucket": bucket, "Prefix": key}
        if key_marker:
            arguments["KeyMarker"] = key_marker
        if version_marker:
            arguments["VersionIdMarker"] = version_marker
        response = client.list_object_versions(**arguments)
        objects = [
            {"Key": item["Key"], "VersionId": item["VersionId"]}
            for item in (response.get("Versions") or []) + (response.get("DeleteMarkers") or [])
            if item.get("Key") == key
        ]
        for start in range(0, len(objects), 1000):
            batch = objects[start:start + 1000]
            if not batch:
                continue
            deleted = client.delete_objects(
                Bucket=bucket,
                Delete={"Objects": batch, "Quiet": True},
            )
            if deleted.get("Errors"):
                raise RuntimeError(
                    f"Version purge failed in bucket {bucket}: " + json.dumps(deleted["Errors"][:5])
                )
        if not response.get("IsTruncated"):
            break
        key_marker = response.get("NextKeyMarker")
        version_marker = response.get("NextVersionIdMarker")
        if not key_marker:
            raise RuntimeError("S3 version listing was truncated without a continuation marker.")


def assert_object_replication_completed(key: str):
    key_marker = None
    version_marker = None
    while True:
        arguments = {"Bucket": S3_BUCKET, "Prefix": key}
        if key_marker:
            arguments["KeyMarker"] = key_marker
        if version_marker:
            arguments["VersionIdMarker"] = version_marker
        page = s3.list_object_versions(**arguments)
        for version in page.get("Versions") or []:
            if version.get("Key") != key:
                continue
            try:
                head = s3.head_object(
                    Bucket=S3_BUCKET,
                    Key=key,
                    VersionId=version["VersionId"],
                )
            except Exception as error:
                raise RuntimeError(f"Could not confirm replication for {key} version {version.get('VersionId')}: {error}") from error
            status = head.get("ReplicationStatus")
            # A REPLICA version is already present because CRR created it from the other region.
            if status not in ("COMPLETED", "REPLICA"):
                raise RuntimeError(
                    f"Object {key} version {version.get('VersionId')} is not replicated yet "
                    f"(status={status or 'unknown'}); deletion will retry."
                )
        if not page.get("IsTruncated"):
            return
        key_marker = page.get("NextKeyMarker")
        version_marker = page.get("NextVersionIdMarker")
        if not key_marker:
            raise RuntimeError("S3 version listing was truncated without a continuation marker.")


def delete_storage_object(key: str):
    if not S3_VERSIONED_STORAGE:
        response = s3.delete_objects(
            Bucket=S3_BUCKET,
            Delete={"Objects": [{"Key": key}], "Quiet": True},
        )
        if response.get("Errors"):
            raise RuntimeError("Object storage returned deletion errors: " + json.dumps(response["Errors"][:5]))
        return

    if not S3_DR_BUCKET or s3_dr is None:
        raise RuntimeError("Versioned storage deletion requires a configured DR bucket.")
    # Wait until CRR confirms the primary object is replicated before purging both buckets.
    assert_object_replication_completed(key)
    purge_all_object_versions(s3, S3_BUCKET, key)
    purge_all_object_versions(s3_dr, S3_DR_BUCKET, key)


def process_one_storage_deletion() -> bool:
    with db() as conn:
        with conn.transaction():
            deletion = conn.execute(
                "SELECT * FROM object_storage_deletions "
                "WHERE (status='queued' AND next_run_at <= NOW()) "
                "OR (status='processing' AND locked_at < NOW() - INTERVAL '10 minutes') "
                "ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1"
            ).fetchone()
            if not deletion:
                return False
            conn.execute(
                "UPDATE object_storage_deletions SET status='processing',attempts=attempts+1,"
                "locked_at=NOW(),updated_at=NOW() WHERE id=%s",
                (deletion["id"],),
            )
            deletion["attempts"] = int(deletion["attempts"]) + 1

    heartbeat_stop = threading.Event()
    def refresh_deletion_lease():
        while not heartbeat_stop.wait(30):
            try:
                with db() as conn:
                    conn.execute(
                        "UPDATE object_storage_deletions SET locked_at=NOW(),updated_at=NOW() "
                        "WHERE id=%s AND status='processing'",
                        (deletion["id"],),
                    )
            except Exception as error:
                print(f"Could not refresh object deletion lease {deletion['id']}: {error}", flush=True)
    heartbeat = threading.Thread(
        target=refresh_deletion_lease,
        daemon=True,
        name=f"atlas-storage-delete-heartbeat-{deletion['id']}",
    )
    heartbeat.start()
    try:
        keys = [key for key in (deletion.get("object_keys") or []) if key]
        for key in keys:
            delete_storage_object(key)
        with db() as conn:
            conn.execute(
                "UPDATE object_storage_deletions SET status='completed',locked_at=NULL,"
                "finished_at=NOW(),error_message=NULL,updated_at=NOW() WHERE id=%s",
                (deletion["id"],),
            )
        STORAGE_DELETIONS.labels("completed").inc()
    except Exception as error:
        message = str(error)[:1000] or "Unknown object deletion error"
        with db() as conn:
            conn.execute(
                "UPDATE object_storage_deletions SET status=CASE WHEN attempts < 8 THEN 'queued' ELSE 'failed' END,"
                "next_run_at=CASE WHEN attempts < 8 THEN NOW() + make_interval(secs => "
                "LEAST(3600, (15 * POWER(2, GREATEST(attempts - 1, 0)))::integer)) ELSE next_run_at END,"
                "locked_at=NULL,error_message=%s,finished_at=CASE WHEN attempts >= 8 THEN NOW() ELSE NULL END,"
                "updated_at=NOW() WHERE id=%s",
                (message, deletion["id"]),
            )
        STORAGE_DELETIONS.labels("failed").inc()
        print(f"Object deletion {deletion['id']} failed: {message}", flush=True)
    finally:
        heartbeat_stop.set()
        heartbeat.join(timeout=1)
    return True



if __name__ == "__main__":
    uvicorn.run("engine:app", host="0.0.0.0", port=8080)
