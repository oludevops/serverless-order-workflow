"""GET /orders/{id}: return the caller's own order, or 404."""
import json
import os
from decimal import Decimal

import boto3
from aws_lambda_powertools import Logger, Tracer

logger = Logger(service="orders")
tracer = Tracer(service="orders")

TABLE = boto3.resource("dynamodb").Table(os.environ["TABLE_NAME"])


def _json_default(value):
    """DynamoDB returns numbers as Decimal; convert them so json.dumps can serialize them."""
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    raise TypeError(f"Cannot serialize {type(value).__name__}")


def _response(status: int, body: dict) -> dict:
    return {
        "statusCode": status,
        "headers": {"Content-Type": "application/json"},
        "body": json.dumps(body, default=_json_default),
    }


@logger.inject_lambda_context(log_event=False)
@tracer.capture_lambda_handler
def handler(event, context):
    order_id = (event.get("pathParameters") or {}).get("id")
    if not order_id:
        return _response(400, {"message": "Order ID is required"})

    customer_id = event["requestContext"]["authorizer"]["claims"]["sub"]
    tracer.put_annotation(key="orderId", value=order_id)

    order = TABLE.get_item(Key={"orderId": order_id}).get("Item")

    # Return 404 both when the order doesn't exist and when it belongs to someone else,
    # so callers can't discover other customers' order IDs.
    if not order or order.get("customerId") != customer_id:
        logger.info("Order not found for caller", extra={"order_id": order_id})
        return _response(404, {"message": "Order not found"})

    return _response(200, order)
