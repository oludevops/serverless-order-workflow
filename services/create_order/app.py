"""POST /orders: validate the request, save the order as PENDING, return 201."""
import json
import os
import uuid
from datetime import datetime, timezone

import boto3
from aws_lambda_powertools import Logger, Tracer

logger = Logger(service="orders")      # structured JSON logs (one JSON object per log line)
tracer = Tracer(service="orders")      # X-Ray tracing; also traces boto3 calls to DynamoDB

TABLE = boto3.resource("dynamodb").Table(os.environ["TABLE_NAME"])   # created once per container and reused across invocations

MAX_QUANTITY = 100


def _response(status: int, body: dict) -> dict:
    """Format a response the way API Gateway's Lambda proxy integration expects."""
    return {
        "statusCode": status,
        "headers": {"Content-Type": "application/json"},
        "body": json.dumps(body),
    }


def validate(payload: dict) -> list[str]:
    """Return a list of validation errors (an empty list means the order is valid)."""
    errors = []
    item = payload.get("item")
    quantity = payload.get("quantity")
    if not isinstance(item, str) or not item.strip():
        errors.append("item is required and must be a non-empty string")
    elif len(item) > 100:
        errors.append("item must be 100 characters or fewer")
    # bool is a subclass of int in Python, so reject True/False explicitly
    if not isinstance(quantity, int) or isinstance(quantity, bool):
        errors.append("quantity is required and must be a whole number")
    elif not 1 <= quantity <= MAX_QUANTITY:
        errors.append(f"quantity must be between 1 and {MAX_QUANTITY}")
    return errors


@logger.inject_lambda_context(log_event=False)   # adds request ID and cold-start flag to every log line; doesn't log the raw event (it holds the token)
@tracer.capture_lambda_handler
def handler(event, context):
    try:
        payload = json.loads(event.get("body") or "{}")
    except json.JSONDecodeError:
        return _response(400, {"message": "Request body must be valid JSON"})

    errors = validate(payload)
    if errors:
        logger.info("Order rejected by validation", extra={"errors": errors})
        return _response(400, {"message": "Validation failed", "errors": errors})

    # The customer comes from the verified Cognito token, never from the request body.
    customer_id = event["requestContext"]["authorizer"]["claims"]["sub"]

    order = {
        "orderId": str(uuid.uuid4()),
        "customerId": customer_id,
        "item": payload["item"].strip(),
        "quantity": payload["quantity"],
        "status": "PENDING",
        "createdAt": datetime.now(timezone.utc).isoformat(),
    }

    # The condition guarantees we never overwrite an existing order, even in the very unlikely case of an ID collision.
    TABLE.put_item(Item=order, ConditionExpression="attribute_not_exists(orderId)")

    tracer.put_annotation(key="orderId", value=order["orderId"])   # makes the order searchable in X-Ray
    logger.info("Order created", extra={"order_id": order["orderId"]})
    return _response(201, order)
