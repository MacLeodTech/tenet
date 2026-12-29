import logging

log = logging.getLogger("orders")


def record_order(order):
    log.info("order %s for %s at %s", order.id, order.customer.email, order.customer.address)
