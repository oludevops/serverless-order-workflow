"""Unit tests for services/get_order (GET /orders/{id})."""
import json

import pytest

from conftest import api_event, load_handler


@pytest.fixture
def get_order(orders_table):
    orders_table.put_item(Item={"orderId": "order-1", "customerId": "customer-1", "item": "Mouse", "quantity": 2, "status": "PAID"})
    return load_handler("get_order")


def test_owner_can_read_their_order(get_order, lambda_context):
    response = get_order.handler(api_event(order_id="order-1", customer_id="customer-1"), lambda_context)

    assert response["statusCode"] == 200
    body = json.loads(response["body"])
    assert body["status"] == "PAID"
    assert body["quantity"] == 2          # DynamoDB returns Decimal; the handler must convert it to a plain number


def test_other_customers_get_404_not_403(get_order, lambda_context):
    # 404 (not 403) so a caller can't tell that the order ID exists.
    response = get_order.handler(api_event(order_id="order-1", customer_id="someone-else"), lambda_context)
    assert response["statusCode"] == 404


def test_missing_order_returns_404(get_order, lambda_context):
    response = get_order.handler(api_event(order_id="does-not-exist"), lambda_context)
    assert response["statusCode"] == 404


def test_missing_path_parameter_returns_400(get_order, lambda_context):
    response = get_order.handler(api_event(order_id=None), lambda_context)
    assert response["statusCode"] == 400
