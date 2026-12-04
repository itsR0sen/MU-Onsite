#!/usr/bin/env bash
# R17 High-Availability Chaos Verification Script:
# Kills api-1 mid-incident and verifies nginx routes seamlessly to api-2
# with zero lost state and exact idempotency replay suppression.
set -euo pipefail

BASE_URL="${PULSEOPS_URL:-http://localhost:8080/api}"
COMPOSE_FILE="${PULSEOPS_COMPOSE:-docker-compose.yml}"

echo "1. Checking load balancer readiness..."
curl -fsS "${BASE_URL}/readyz" | grep -q '"ok":true'

echo "2. Replaying Scenario A..."
INC_JSON=$(curl -fsS -X POST "${BASE_URL}/scenarios/A/replay" -H "Content-Type: application/json" -d '{"readingMode":"corrected"}')
INC_ID=$(python3 -c "import sys,json; print(json.loads(sys.argv[1])['id'])" "${INC_JSON}")
echo "   Created incident: ${INC_ID}"

echo "3. Approving and executing action with idempotency key 'chaos-ha-key-1'..."
curl -fsS -X POST "${BASE_URL}/incidents/${INC_ID}/approvals" -H "Content-Type: application/json" -d '{"decision":"approve","rationale":"HA drill"}' >/dev/null
EXEC1=$(curl -fsS -X POST "${BASE_URL}/incidents/${INC_ID}/actions" \
  -H "Content-Type: application/json" \
  -H "X-Actor-Role: Platform Engineer" \
  -d '{"action":"open_revert_pr","idempotencyKey":"chaos-ha-key-1"}')
echo "   First execution: ${EXEC1}"

echo "4. Killing api-1 mid-incident..."
docker compose -f "${COMPOSE_FILE}" kill api-1

echo "5. Replaying same idempotencyKey via nginx (routed to api-2)..."
EXEC2=$(curl -fsS -X POST "${BASE_URL}/incidents/${INC_ID}/actions" \
  -H "Content-Type: application/json" \
  -H "X-Actor-Role: Platform Engineer" \
  -d '{"action":"open_revert_pr","idempotencyKey":"chaos-ha-key-1"}')
echo "   Replay response: ${EXEC2}"
echo "${EXEC2}" | grep -q '"replayed":true'

echo "6. Restarting api-1 and verifying persisted audit trail..."
docker compose -f "${COMPOSE_FILE}" start api-1
sleep 2
curl -fsS "${BASE_URL}/history/${INC_ID}" | grep -q 'action_replayed'
echo "PASS: R17 HA failover & idempotent replay verified."
