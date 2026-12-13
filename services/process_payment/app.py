"""Workflow step 2: take payment for the order (simulated).

Test triggers, so the workflow's error handling can be demonstrated:
  quantity 98 -> PaymentGatewayTimeout every time (a temporary error: the workflow RETRIES it, then gives up and marks the order FAILED)
  quantity 99 -> PaymentDeclinedError (a business error: not retried, the order is marked FAILED straight away)
"""
import uuid

from aws_lambda_powertools import Logger, Tracer

logger = Logger(service="orders")
tracer = Tracer(service="orders")

UNIT_PRICE_CENTS = 2500   # every item costs $25.00 in this simulation


class PaymentGatewayTimeout(Exception):
    """Temporary error: safe to retry."""


class PaymentDeclinedError(Exception):
    """Business error: retrying will not help."""


@logger.inject_lambda_context(log_event=True)
@tracer.capture_lambda_handler
def handler(event, context):
    order_id = event["orderId"]
    quantity = event["quantity"]
    tracer.put_annotation(key="orderId", value=order_id)

    if quantity == 98:
        logger.warning("Payment gateway timed out", extra={"order_id": order_id})
        raise PaymentGatewayTimeout(f"Payment gateway did not respond for order {order_id}")
    if quantity == 99:
        logger.warning("Payment declined", extra={"order_id": order_id})
        raise PaymentDeclinedError(f"Card declined for order {order_id}")

    payment = {"paymentId": str(uuid.uuid4()), "amountCents": quantity * UNIT_PRICE_CENTS}
    logger.info("Payment captured", extra={"order_id": order_id, **payment})
    return payment
