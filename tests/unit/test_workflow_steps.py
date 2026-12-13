"""Unit tests for the Step Functions steps: services/reserve_inventory and services/process_payment."""
import pytest

from conftest import load_handler

ORDER = {"orderId": "order-1", "customerId": "customer-1", "item": "Wireless keyboard", "quantity": 2}


@pytest.fixture(scope="module")
def reserve():
    return load_handler("reserve_inventory")


@pytest.fixture(scope="module")
def payment():
    return load_handler("process_payment")


def test_reserve_returns_a_reservation(reserve, lambda_context):
    result = reserve.handler(ORDER, lambda_context)
    assert result["reservationId"]
    assert result["reservedQuantity"] == 2


def test_out_of_stock_raises_a_named_business_error(reserve, lambda_context):
    # Step Functions matches on the exception class name, so the name itself is part of the contract.
    with pytest.raises(reserve.OutOfStockError):
        reserve.handler({**ORDER, "item": "Out-Of-Stock"}, lambda_context)   # case-insensitive


def test_payment_charges_unit_price_times_quantity(payment, lambda_context):
    result = payment.handler(ORDER, lambda_context)
    assert result["paymentId"]
    assert result["amountCents"] == 2 * payment.UNIT_PRICE_CENTS


def test_quantity_98_raises_retryable_timeout(payment, lambda_context):
    with pytest.raises(payment.PaymentGatewayTimeout):
        payment.handler({**ORDER, "quantity": 98}, lambda_context)


def test_quantity_99_raises_non_retryable_decline(payment, lambda_context):
    with pytest.raises(payment.PaymentDeclinedError):
        payment.handler({**ORDER, "quantity": 99}, lambda_context)


def test_error_names_match_the_workflow_retry_configuration(payment, reserve):
    # The CDK stack retries "PaymentGatewayTimeout" by name; renaming the class would silently disable the retry.
    assert payment.PaymentGatewayTimeout.__name__ == "PaymentGatewayTimeout"
    assert payment.PaymentDeclinedError.__name__ == "PaymentDeclinedError"
    assert reserve.OutOfStockError.__name__ == "OutOfStockError"
