"""
Section 19 Architecture Enforcement Test.
Fails the build if any module in src/chabagan/domain/ imports HTTP, DB, LLM,
telemetry, Git, Kubernetes, or adapter libraries.
"""
from __future__ import annotations

import ast
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOMAIN_DIR = ROOT / "src" / "chabagan" / "domain"

FORBIDDEN_ROOT_MODULES = {
    # Web / HTTP
    "fastapi",
    "starlette",
    "uvicorn",
    "flask",
    "django",
    "httpx",
    "requests",
    "aiohttp",
    "urllib3",
    "pydantic",
    # Database / ORM
    "sqlalchemy",
    "alembic",
    "psycopg",
    "psycopg2",
    "asyncpg",
    "sqlite3",
    "redis",
    "pymongo",
    # LLM SDKs
    "openai",
    "anthropic",
    "google",
    "langchain",
    "litellm",
    "ollama",
    # Telemetry
    "opentelemetry",
    "prometheus_client",
    # Git & Kubernetes
    "git",
    "pygit2",
    "dulwich",
    "kubernetes",
}


class TestHexagonalBoundary(unittest.TestCase):
    def test_domain_core_has_zero_forbidden_or_adapter_imports(self) -> None:
        py_files = sorted(DOMAIN_DIR.rglob("*.py"))
        self.assertGreater(len(py_files), 0, "Expected domain Python files under src/chabagan/domain/")

        violations = []
        for fpath in py_files:
            tree = ast.parse(fpath.read_text(encoding="utf-8"), filename=str(fpath))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        top = alias.name.split(".")[0]
                        if top in FORBIDDEN_ROOT_MODULES or "adapters" in alias.name.split("."):
                            violations.append(f"{fpath.name}: import {alias.name}")
                elif isinstance(node, ast.ImportFrom):
                    mod = node.module or ""
                    top = mod.split(".")[0]
                    if top in FORBIDDEN_ROOT_MODULES or "adapters" in mod.split("."):
                        violations.append(f"{fpath.name}: from {mod} import ...")

        self.assertEqual(
            violations,
            [],
            f"Hexagonal architecture violation! Domain core must not import frameworks/adapters: {violations}",
        )


if __name__ == "__main__":
    unittest.main()
