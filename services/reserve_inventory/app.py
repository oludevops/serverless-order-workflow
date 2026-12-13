"""Workflow step 1: reserve stock for the order (simulated).

Test trigger: an item named "out-of-stock" always fails with OutOfStockError,
so the workflow's Catch path can be demonstrated.
"""
import uuid

from aws_lambda_powertools import Logger, Tracer

logger = Logger(service="orders")
tracer = Tracer(service="orders")


class OutOfStockError(Exception):
    """Business error: not retryable. Step Functions sees the error name "OutOfStockError"."""


@logger.inject_lambda_context(log_event=True)   # the workflow input holds no secrets, so it is safe to log
@tracer.capture_lambda_handler
def handler(event, context):
    order_id = event["orderId"]
    tracer.put_annotation(key="orderId", value=order_id)

    if event["item"].strip().lower() == "out-of-stock":
        logger.warning("Item is out of stock", extra={"order_id": order_id})
        raise OutOfStockError(f"No stock available for order {order_id}")

    reservation = {"reservationId": str(uuid.uuid4()), "reservedQuantity": event["quantity"]}
    logger.info("Stock reserved", extra={"order_id": order_id, **reservation})
    return reservation
