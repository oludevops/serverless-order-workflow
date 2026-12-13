"""Shared test setup.

Unit tests never touch AWS: moto fakes DynamoDB in memory, and fake credentials make sure
nothing can reach a real account even by mistake.
"""
import importlib.util
import os
import sys
import types
from pathlib import Path

import boto3
import pytest
from moto import mock_aws

SERVICES_DIR = Path(__file__).resolve().parents[2] / "services"   # repo root / services
TABLE_NAME = "orders-test"

# Set before any handler module is imported (handlers read these at import time).
os.environ.update(
    {
        "AWS_DEFAULT_REGION": "us-east-2",
        "AWS_ACCESS_KEY_ID": "testing",          # fake credentials: unit tests must never use a real account
        "AWS_SECRET_ACCESS_KEY": "testing",
        "AWS_SESSION_TOKEN": "testing",
        "TABLE_NAME": TABLE_NAME,
        "EVENT_BUS_NAME": "orders-bus-test",
        "POWERTOOLS_TRACE_DISABLED": "true",     # no X-Ray daemon locally
        "POWERTOOLS_LOG_LEVEL": "ERROR",         # keep test output quiet
        "POWERTOOLS_SERVICE_NAME": "orders",
    }
)


def load_handler(service: str):
    """Import services/<service>/app.py as its own module (all handlers are named app.py)."""
    module_name = f"handler_{service}"
    spec = importlib.util.spec_from_file_location(module_name, SERVICES_DIR / service / "app.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def aws():
    """Start moto's in-memory AWS for the duration of one test."""
    with mock_aws():
        yield


@pytest.fixture
def orders_table(aws):
    """An empty orders table with the same key design as the real one."""
    dynamodb = boto3.resource("dynamodb")
    table = dynamodb.create_table(
        TableName=TABLE_NAME,
        KeySchema=[{"AttributeName": "orderId", "KeyType": "HASH"}],
        AttributeDefinitions=[{"AttributeName": "orderId", "AttributeType": "S"}],
        BillingMode="PAY_PER_REQUEST",
    )
    return table


@pytest.fixture
def lambda_context():
    """The minimum Lambda context object Powertools' logger expects."""
    return types.SimpleNamespace(
        function_name="test-function",
        memory_limit_in_mb=256,
        invoked_function_arn="arn:aws:lambda:us-east-2:123456789012:function:test-function",
        aws_request_id="test-request-id",
    )


def api_event(body=None, customer_id="customer-1", order_id=None):
    """Build an API Gateway (REST, Lambda proxy) event as the Cognito authorizer would pass it."""
    return {
        "body": body,
        "pathParameters": {"id": order_id} if order_id else None,
        "requestContext": {"authorizer": {"claims": {"sub": customer_id}}},
    }
