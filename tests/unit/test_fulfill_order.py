"""Unit tests for services/fulfill_order (SQS batch consumer)."""
import json

import pytest

from conftest import load_handler


def sqs_record(message_id, body, receive_count=1):
    """One SQS record as Lambda receives it from the event source mapping."""
    return {
        "messageId": message_id,
        "receiptHandle": f"handle-{message_id}",
        "body": json.dumps(body),
        "attributes": {
            "ApproximateReceiveCount": str(receive_count),
            "SentTimestamp": "1700000000000",
            "SenderId": "sender",
            "ApproximateFirstReceiveTimestamp": "1700000000000",
        },
        "messageAttributes": {},
        "md5OfBody": "x",
        "eventSource": "aws:sqs",
        "eventSourceARN": "arn:aws:sqs:us-east-2:123456789012:fulfillment",
        "awsRegion": "us-east-2",
    }


@pytest.fixture
def fulfill(orders_table):
    for order_id, status in [("paid-1", "PAID"), ("paid-2", "PAID"), ("done-1", "FULFILLED"), ("pending-1", "PENDING")]:
        orders_table.put_item(Item={"orderId": order_id, "customerId": "c", "item": "Mouse", "quantity": 1, "status": status})
    return load_handler("fulfill_order")


def status_of(table, order_id):
    return table.get_item(Key={"orderId": order_id})["Item"]["status"]


def test_paid_orders_become_fulfilled(fulfill, orders_table, lambda_context):
    event = {"Records": [sqs_record("m1", {"orderId": "paid-1", "item": "Mouse", "quantity": 1}),
                         sqs_record("m2", {"orderId": "paid-2", "item": "Mouse", "quantity": 1})]}

    response = fulfill.handler(event, lambda_context)

    assert response == {"batchItemFailures": []}
    assert status_of(orders_table, "paid-1") == "FULFILLED"
    assert status_of(orders_table, "paid-2") == "FULFILLED"
    assert "fulfilledAt" in orders_table.get_item(Key={"orderId": "paid-1"})["Item"]


def test_duplicate_delivery_is_skipped_not_failed(fulfill, orders_table, lambda_context):
    # SQS delivers at least once: a second copy of an already-fulfilled order must succeed quietly.
    event = {"Records": [sqs_record("dup", {"orderId": "done-1", "item": "Mouse", "quantity": 1}, receive_count=2)]}

    assert fulfill.handler(event, lambda_context) == {"batchItemFailures": []}
    assert status_of(orders_table, "done-1") == "FULFILLED"


def test_order_that_is_not_paid_is_not_fulfilled(fulfill, orders_table, lambda_context):
    event = {"Records": [sqs_record("early", {"orderId": "pending-1", "item": "Mouse", "quantity": 1})]}

    fulfill.handler(event, lambda_context)
    assert status_of(orders_table, "pending-1") == "PENDING"


def test_only_the_poison_message_is_retried(fulfill, orders_table, lambda_context):
    # Partial batch response: the good message is processed and deleted; only the poison one goes back to the queue.
    event = {"Records": [sqs_record("good", {"orderId": "paid-1", "item": "Mouse", "quantity": 1}),
                         sqs_record("bad", {"orderId": "paid-2", "item": "poison", "quantity": 1})]}

    response = fulfill.handler(event, lambda_context)

    assert response == {"batchItemFailures": [{"itemIdentifier": "bad"}]}
    assert status_of(orders_table, "paid-1") == "FULFILLED"
    assert status_of(orders_table, "paid-2") == "PAID"
