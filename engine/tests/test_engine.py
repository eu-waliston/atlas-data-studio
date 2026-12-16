import os
import tempfile
import unittest
from pathlib import Path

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
