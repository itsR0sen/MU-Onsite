#!/usr/bin/env bash
# R7 / R13 Failure & Degraded Mode Chaos Script:
# Verifies fail-closed Postgres pause (503 READ-ONLY) and Collector outage recovery.
set -euo pipefail

BASE_URL="${PULSEOPS_URL:-http://localhost:8080/api}"
COMPOSE_FILE="${PULSEOPS_COMPOSE:-docker-compose.yml}"

echo "1. Pausing PostgreSQL to verify fail-closed READ-ONLY mode..."
docker compose -f "${COMPOSE_FILE}" pause postgres
sleep 2
STATUS=$(curl -s -o /dev/null -w "%{http_code}" "${BASE_URL}/readyz" || true)
echo "   /readyz status during DB outage: ${STATUS}"
test "${STATUS}" = "503"

WRITE_STATUS=$(curl -s -o /dev/null -w "%{http_code}" -X POST "${BASE_URL}/scenarios/A/replay" -H "Content-Type: application/json" -d '{}' || true)
echo "   POST /scenarios/A/replay status during DB outage: ${WRITE_STATUS}"
test "${WRITE_STATUS}" = "503"

echo "2. Unpausing PostgreSQL..."
docker compose -f "${COMPOSE_FILE}" unpause postgres
sleep 3
curl -fsS "${BASE_URL}/readyz" | grep -q '"ok":true'

echo "3. Marking Collector outage degraded mode and restoring..."
curl -fsS -X POST "${BASE_URL}/meta/collector-outage" -H "Content-Type: application/json" -d '{"active":true,"downSeconds":90}' >/dev/null
curl -fsS "${BASE_URL}/readyz" | grep -q 'DEGRADED'
curl -fsS -X POST "${BASE_URL}/meta/collector-outage" -H "Content-Type: application/json" -d '{"active":false,"downSeconds":0}' >/dev/null
curl -fsS "${BASE_URL}/readyz" | grep -q 'LIVE'
echo "PASS: Fail-closed store outage & degraded-mode recovery verified."
