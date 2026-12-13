"""End-to-end tests against the DEPLOYED stack (real AWS).

Run explicitly (they are not part of the default "pytest" run):
    pytest tests/integration -v
Needs AWS credentials for the account where OrderWorkflowStack is deployed. Cost: a handful of requests (effectively $0).
"""
import json
import os
import secrets
import time
import urllib.error
import urllib.request

import boto3
import pytest

STACK_NAME = os.environ.get("STACK_NAME", "OrderWorkflowStack")
REGION = os.environ.get("AWS_REGION", os.environ.get("AWS_DEFAULT_REGION", "us-east-2"))
TEST_USER = "testuser"
TIMEOUT_SECONDS = 60

if os.environ.get("AWS_ACCESS_KEY_ID") == "testing":
    pytest.exit("Fake unit-test AWS credentials are active; integration tests need your real credentials.", returncode=2)


@pytest.fixture(scope="session")
def outputs():
    """The stack's CloudFormation outputs (API URL, user pool, client ID...)."""
    stack = boto3.client("cloudformation", region_name=REGION).describe_stacks(StackName=STACK_NAME)["Stacks"][0]
    return {o["OutputKey"]: o["OutputValue"] for o in stack["Outputs"]}


@pytest.fixture(scope="session")
def token(outputs):
    """Sign in as the test user (created if missing) with a fresh random password, and return an ID token."""
    cognito = boto3.client("cognito-idp", region_name=REGION)
    pool, client_id = outputs["UserPoolId"], outputs["UserPoolClientId"]
    try:
        cognito.admin_create_user(UserPoolId=pool, Username=TEST_USER, MessageAction="SUPPRESS")
    except cognito.exceptions.UsernameExistsException:
        pass
    password = f"Lab-{secrets.token_hex(8)}-Aa1!"
    cognito.admin_set_user_password(UserPoolId=pool, Username=TEST_USER, Password=password, Permanent=True)
    auth = cognito.initiate_auth(
        ClientId=client_id, AuthFlow="USER_PASSWORD_AUTH",
        AuthParameters={"USERNAME": TEST_USER, "PASSWORD": password},
    )
    return auth["AuthenticationResult"]["IdToken"]


def call(outputs, method, path, token=None, body=None):
    """Make an HTTP request to the API; return (status code, parsed JSON body)."""
    request = urllib.request.Request(
        outputs["ApiUrl"].rstrip("/") + path,
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json", **({"Authorization": token} if token else {})},
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return response.status, json.loads(response.read() or b"{}")
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read() or b"{}")


def wait_for_status(outputs, token, order_id, wanted):
    """Poll GET /orders/{id} until the order reaches one of the wanted statuses, or time out."""
    deadline = time.time() + TIMEOUT_SECONDS
    order = {}
    while time.time() < deadline:
        _, order = call(outputs, "GET", f"/orders/{order_id}", token)
        if order.get("status") in wanted:
            return order
        time.sleep(2)
    pytest.fail(f"order {order_id} did not reach {wanted} within {TIMEOUT_SECONDS}s; last seen: {order}")


def test_requests_without_a_token_are_rejected(outputs):
    status, _ = call(outputs, "POST", "/orders", body={"item": "Mouse", "quantity": 1})
    assert status == 401


def test_invalid_orders_are_rejected_with_400(outputs, token):
    status, body = call(outputs, "POST", "/orders", token, {"item": "", "quantity": 0})
    assert status == 400
    assert len(body["errors"]) == 2


def test_happy_path_order_is_fulfilled_end_to_end(outputs, token):
    # API -> DynamoDB -> EventBridge -> Step Functions (reserve, pay, mark PAID) -> SQS -> fulfill-order
    status, order = call(outputs, "POST", "/orders", token, {"item": "Integration test keyboard", "quantity": 2})
    assert status == 201
    assert order["status"] == "PENDING"

    final = wait_for_status(outputs, token, order["orderId"], {"FULFILLED", "FAILED"})
    assert final["status"] == "FULFILLED"
    assert final["paymentId"] and final["fulfilledAt"]


@pytest.mark.parametrize(
    "item, quantity, reason",
    [
        ("out-of-stock", 1, "OutOfStockError"),         # fails at Reserve Inventory
        ("Integration test monitor", 99, "PaymentDeclinedError"),   # fails at Process Payment (not retried)
    ],
)
def test_failed_orders_are_marked_failed_with_a_reason(outputs, token, item, quantity, reason):
    status, order = call(outputs, "POST", "/orders", token, {"item": item, "quantity": quantity})
    assert status == 201   # the API accepts the order; the failure happens later, in the workflow

    final = wait_for_status(outputs, token, order["orderId"], {"FAILED", "FULFILLED", "PAID"})
    assert final["status"] == "FAILED"
    assert final["failureReason"] == reason


def test_customers_cannot_see_orders_that_do_not_exist(outputs, token):
    status, _ = call(outputs, "GET", "/orders/00000000-0000-0000-0000-000000000000", token)
    assert status == 404
