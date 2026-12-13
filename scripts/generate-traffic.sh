#!/usr/bin/env bash
# Sends a realistic mix of requests through the deployed order workflow, so the dashboard and X-Ray have data to show.
# Usage: ./scripts/generate-traffic.sh [number_of_rounds]   (default 5; each round = 8 requests)
# Needs: AWS CLI signed in to the account where OrderWorkflowStack is deployed, curl, python3, openssl.
set -euo pipefail

ROUNDS="${1:-5}"
STACK="OrderWorkflowStack"

out() {   # read one CloudFormation output from the stack
  aws cloudformation describe-stacks --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
API=$(out ApiUrl); POOL=$(out UserPoolId); CLIENT=$(out UserPoolClientId)

# Sign in as the test user with a fresh random password (never printed or stored).
PW="Lab-$(openssl rand -hex 8)-Aa1!"
aws cognito-idp admin-set-user-password --user-pool-id "$POOL" --username testuser --password "$PW" --permanent
TOKEN=$(aws cognito-idp initiate-auth --client-id "$CLIENT" --auth-flow USER_PASSWORD_AUTH \
  --auth-parameters USERNAME=testuser,PASSWORD="$PW" --query "AuthenticationResult.IdToken" --output text)

post() {   # POST /orders with an item and quantity; prints the HTTP status code
  curl -s -o /tmp/traffic-order.json -w "%{http_code}" -X POST "${API}orders" \
    -H "Authorization: $TOKEN" -H "Content-Type: application/json" -d "{\"item\":\"$1\",\"quantity\":$2}"
}

for round in $(seq 1 "$ROUNDS"); do
  codes=()
  codes+=("$(post 'Wireless keyboard' 2)")                       # happy path -> FULFILLED
  id=$(python3 -c "import json; print(json.load(open('/tmp/traffic-order.json'))['orderId'])")
  codes+=("$(post 'USB-C hub' 1)")                               # happy path -> FULFILLED
  codes+=("$(post 'Laptop stand' 3)")                            # happy path -> FULFILLED
  codes+=("$(curl -s -o /dev/null -w '%{http_code}' "${API}orders/$id" -H "Authorization: $TOKEN")")   # read back -> 200
  codes+=("$(curl -s -o /dev/null -w '%{http_code}' "${API}orders/missing" -H "Authorization: $TOKEN")")   # not found -> 404
  codes+=("$(post '' 0)")                                        # invalid body -> 400
  codes+=("$(curl -s -o /dev/null -w '%{http_code}' -X POST "${API}orders" -d '{}')")   # no token -> 401
  codes+=("$(post 'Monitor' 99)")                                # accepted (201), then payment declined -> FAILED
  echo "round $round/$ROUNDS: HTTP ${codes[*]}"
  sleep 3
done
rm -f /tmp/traffic-order.json
echo "Done. Expected per round: 201 201 201 200 404 400 401 201. Metrics appear on the dashboard within 1-3 minutes."
