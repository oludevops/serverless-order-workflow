"""Unit tests for services/create_order (POST /orders)."""
import json

import pytest

from conftest import api_event, load_handler


class FakeEvents:
    """Records put_events calls instead of sending them, and can simulate EventBridge rejecting an entry."""

    def __init__(self, failed=0):
        self.calls = []
        self.failed = failed

    def put_events(self, Entries):
        self.calls.append(Entries)
        return {"FailedEntryCount": self.failed, "Entries": [{"ErrorCode": "Rejected"}] if self.failed else [{"EventId": "1"}]}


@pytest.fixture
def create_order(orders_table):
    module = load_handler("create_order")
    module.EVENTS = FakeEvents()
    return module


def test_valid_order_is_saved_as_pending_and_returns_201(create_order, orders_table, lambda_context):
    response = create_order.handler(api_event(json.dumps({"item": "Wireless keyboard", "quantity": 2})), lambda_context)

    assert response["statusCode"] == 201
    order = json.loads(response["body"])
    assert order["status"] == "PENDING"
    assert order["item"] == "Wireless keyboard"
    saved = orders_table.get_item(Key={"orderId": order["orderId"]})["Item"]
    assert saved["status"] == "PENDING"
    assert saved["quantity"] == 2


def test_customer_comes_from_the_token_not_the_body(create_order, lambda_context):
    body = json.dumps({"item": "Mouse", "quantity": 1, "customerId": "someone-else"})
    response = create_order.handler(api_event(body, customer_id="real-customer"), lambda_context)

    assert json.loads(response["body"])["customerId"] == "real-customer"


def test_order_placed_event_is_published_with_the_order_data(create_order, lambda_context):
    response = create_order.handler(api_event(json.dumps({"item": "Monitor", "quantity": 3})), lambda_context)
    order = json.loads(response["body"])

    assert len(create_order.EVENTS.calls) == 1
    entry = create_order.EVENTS.calls[0][0]
    assert entry["Source"] == "orders.api"
    assert entry["DetailType"] == "OrderPlaced"
    assert entry["EventBusName"] == "orders-bus-test"
    assert json.loads(entry["Detail"]) == {"orderId": order["orderId"], "customerId": "customer-1", "item": "Monitor", "quantity": 3}


def test_rejected_event_raises_so_the_failure_is_visible(create_order, lambda_context):
    create_order.EVENTS = FakeEvents(failed=1)
    with pytest.raises(RuntimeError, match="Failed to publish"):
        create_order.handler(api_event(json.dumps({"item": "Mouse", "quantity": 1})), lambda_context)


def test_invalid_json_returns_400(create_order, lambda_context):
    response = create_order.handler(api_event("{not json"), lambda_context)
    assert response["statusCode"] == 400
    assert create_order.EVENTS.calls == []   # nothing is published for a rejected request


def test_all_validation_errors_are_reported_together(create_order, lambda_context):
    response = create_order.handler(api_event(json.dumps({"item": "", "quantity": 0})), lambda_context)

    assert response["statusCode"] == 400
    assert len(json.loads(response["body"])["errors"]) == 2


@pytest.mark.parametrize(
    "payload, expected_error",
    [
        ({"quantity": 1}, "item is required"),
        ({"item": "   ", "quantity": 1}, "item is required"),
        ({"item": "x" * 101, "quantity": 1}, "100 characters"),
        ({"item": "Mouse"}, "quantity is required"),
        ({"item": "Mouse", "quantity": "2"}, "whole number"),
        ({"item": "Mouse", "quantity": 1.5}, "whole number"),
        ({"item": "Mouse", "quantity": True}, "whole number"),   # bool is an int in Python; must still be rejected
        ({"item": "Mouse", "quantity": 0}, "between 1 and 100"),
        ({"item": "Mouse", "quantity": 101}, "between 1 and 100"),
    ],
)
def test_validation_rules(create_order, payload, expected_error):
    errors = create_order.validate(payload)
    assert any(expected_error in e for e in errors), errors


@pytest.mark.parametrize("quantity", [1, 50, 100])
def test_valid_quantities_pass(create_order, quantity):
    assert create_order.validate({"item": "Mouse", "quantity": quantity}) == []
