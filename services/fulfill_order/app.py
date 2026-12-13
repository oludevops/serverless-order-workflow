"""Fulfillment: read paid orders from the SQS queue in batches and mark each one FULFILLED.

- Partial batch responses: if one message in a batch fails, only that message is retried, not the whole batch.
- Idempotent: SQS delivers at least once, so an order is only updated if it is still PAID. A duplicate message is skipped safely.
- Test trigger: an item named "poison" always fails. After 3 failed receives, SQS moves it to the dead-letter queue.
"""
import json
import os
from datetime import datetime, timezone

import boto3
from botocore.exceptions import ClientError
from aws_lambda_powertools import Logger, Tracer
from aws_lambda_powertools.utilities.batch import BatchProcessor, EventType, process_partial_response
from aws_lambda_powertools.utilities.data_classes.sqs_event import SQSRecord

logger = Logger(service="orders")
tracer = Tracer(service="orders")
processor = BatchProcessor(event_type=EventType.SQS)   # tracks which messages in the batch succeeded or failed

TABLE = boto3.resource("dynamodb").Table(os.environ["TABLE_NAME"])


class PoisonMessageError(Exception):
    """A message that can never be processed. Retrying will not help, so it ends up in the dead-letter queue."""


@tracer.capture_method
def record_handler(record: SQSRecord) -> None:
    """Process one message. Raising an exception marks only this message as failed."""
    order = json.loads(record.body)
    order_id = order["orderId"]
    tracer.put_annotation(key="orderId", value=order_id)

    if order["item"].strip().lower() == "poison":
        logger.warning("Poison message: cannot be fulfilled", extra={"order_id": order_id, "receive_count": record.attributes.approximate_receive_count})
        raise PoisonMessageError(f"Order {order_id} cannot be fulfilled")

    try:
        TABLE.update_item(
            Key={"orderId": order_id},
            UpdateExpression="SET #status = :fulfilled, fulfilledAt = :now",
            ConditionExpression="#status = :paid",            # only move PAID -> FULFILLED; anything else is a duplicate or out of order
            ExpressionAttributeNames={"#status": "status"},    # "status" is a DynamoDB reserved word
            ExpressionAttributeValues={
                ":fulfilled": "FULFILLED",
                ":paid": "PAID",
                ":now": datetime.now(timezone.utc).isoformat(),
            },
        )
    except ClientError as err:
        if err.response["Error"]["Code"] == "ConditionalCheckFailedException":
            # Not PAID any more (for example, already FULFILLED by an earlier delivery): skip it without failing.
            logger.info("Order not in PAID state; skipping (idempotent)", extra={"order_id": order_id})
            return
        raise   # any other DynamoDB error: fail this message so SQS retries it

    logger.info("Order fulfilled", extra={"order_id": order_id})


@logger.inject_lambda_context(log_event=False)
@tracer.capture_lambda_handler
def handler(event, context):
    # Returns {"batchItemFailures": [...]}, listing only the messages SQS should retry.
    return process_partial_response(event=event, record_handler=record_handler, processor=processor, context=context)
