import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "postgresql://atlas:atlas_dev_password@localhost:5433/atlas")
os.environ.setdefault("ENGINE_API_KEY", "atlas-engine-ci-test-key-change-this")

from engine import engine


class EngineHelpersTest(unittest.TestCase):
    def test_quote_identifier_escapes_quotes(self):
        self.assertEqual(engine.quote_identifier('a"b'), '"a""b"')

    def test_quote_identifier_rejects_empty_and_null(self):
        for value in ("", "bad\x00name"):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    engine.quote_identifier(value)

    def test_duckdb_types_are_mapped(self):
        self.assertEqual(engine.map_duckdb_type("DOUBLE"), "number")
        self.assertEqual(engine.map_duckdb_type("BOOLEAN"), "boolean")
        self.assertEqual(engine.map_duckdb_type("TIMESTAMP"), "date")
        self.assertEqual(engine.map_duckdb_type("VARCHAR"), "text")

    def test_non_finite_values_become_json_null(self):
        self.assertIsNone(engine.as_json_value(float("nan")))
        self.assertIsNone(engine.as_json_value(float("inf")))

    def test_s3_uses_path_style_for_local_s3_endpoints(self):
        self.assertEqual(engine.s3.meta.config.s3["addressing_style"], "path")

    def test_invalid_numeric_value_is_rejected_not_silently_nulled(self):
        with self.assertRaisesRegex(ValueError, "Valor numérico inválido"):
            engine.coerce_parquet_value("dez", "DOUBLE", "amount", 1001)

    def test_boolean_conversion_is_explicit(self):
        self.assertTrue(engine.coerce_parquet_value("sim", "BOOLEAN", "active", 1))
        self.assertFalse(engine.coerce_parquet_value("não", "BOOLEAN", "active", 2))
        with self.assertRaisesRegex(ValueError, "Valor booleano inválido"):
            engine.coerce_parquet_value("talvez", "BOOLEAN", "active", 3)

    def test_non_finite_numeric_value_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "não finito"):
            engine.coerce_parquet_value("NaN", "DOUBLE", "amount", 4)

    def test_parquet_cache_reuses_checksum_validated_download(self):
        payload = b"atlas parquet cache fixture"
        checksum = hashlib.sha256(payload).hexdigest()
        with tempfile.TemporaryDirectory() as directory:
            cache_dir = Path(directory) / "cache"

            def download(_bucket, _key, target):
                Path(target).write_bytes(payload)

            with patch.object(engine, "PARQUET_CACHE_DIR", cache_dir), patch.object(
                engine.s3, "download_file", side_effect=download
            ) as mocked:
                first = engine.download_parquet({
                    "parquet_object_key": "datasets/demo/data.parquet",
                    "checksum_sha256": checksum,
                })
                second = engine.download_parquet({
                    "parquet_object_key": "datasets/demo/data.parquet",
                    "checksum_sha256": checksum,
                })
                self.assertEqual(first, second)
                self.assertEqual(first.read_bytes(), payload)
                self.assertEqual(mocked.call_count, 1)

    def test_parquet_cache_rejects_checksum_mismatch(self):
        with tempfile.TemporaryDirectory() as directory:
            cache_dir = Path(directory) / "cache"

            def download(_bucket, _key, target):
                Path(target).write_bytes(b"wrong payload")

            with patch.object(engine, "PARQUET_CACHE_DIR", cache_dir), patch.object(
                engine.s3, "download_file", side_effect=download
            ):
                with self.assertRaisesRegex(ValueError, "checksum mismatch"):
                    engine.download_parquet({
                        "parquet_object_key": "datasets/demo/data.parquet",
                        "checksum_sha256": "0" * 64,
                    })

    def test_versioned_object_purge_removes_exact_key_versions_and_markers(self):
        class FakeS3:
            def __init__(self):
                self.deleted = []

            def list_object_versions(self, **_kwargs):
                return {
                    "Versions": [
                        {"Key": "datasets/demo/data.parquet", "VersionId": "v2"},
                        {"Key": "datasets/demo/data.parquet", "VersionId": "v1"},
                        {"Key": "datasets/demo/data.parquet.backup", "VersionId": "other"},
                    ],
                    "DeleteMarkers": [
                        {"Key": "datasets/demo/data.parquet", "VersionId": "marker"},
                    ],
                    "IsTruncated": False,
                }

            def delete_objects(self, **kwargs):
                self.deleted.extend(kwargs["Delete"]["Objects"])
                return {"Deleted": kwargs["Delete"]["Objects"], "Errors": []}

        client = FakeS3()
        engine.purge_all_object_versions(client, "atlas-data", "datasets/demo/data.parquet")
        self.assertEqual(
            {item["VersionId"] for item in client.deleted},
            {"v1", "v2", "marker"},
        )
        self.assertEqual(len(client.deleted), 3)

    def test_replication_pending_blocks_irreversible_version_purge(self):
        with patch.object(engine.s3, "list_object_versions", return_value={
            "Versions": [{"Key": "datasets/demo/data.parquet", "VersionId": "v1"}],
            "DeleteMarkers": [],
            "IsTruncated": False,
        }), patch.object(engine.s3, "head_object", return_value={"ReplicationStatus": "PENDING"}):
            with self.assertRaisesRegex(RuntimeError, "not replicated yet"):
                engine.assert_object_replication_completed("datasets/demo/data.parquet")

    def test_duckdb_parquet_round_trip(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "sample.parquet"
            connection = engine.duckdb.connect()
            try:
                connection.execute(
                    "CREATE TABLE sample AS SELECT 1::BIGINT AS id, 'atlas'::VARCHAR AS label"
                )
                target = str(path).replace("'", "''")
                connection.execute(
                    f"COPY sample TO '{target}' (FORMAT PARQUET, COMPRESSION ZSTD)"
                )
                rows = connection.execute(
                    f"SELECT id, label FROM read_parquet('{target}')"
                ).fetchall()
                self.assertEqual(rows, [(1, "atlas")])
            finally:
                connection.close()


if __name__ == "__main__":
    unittest.main()
