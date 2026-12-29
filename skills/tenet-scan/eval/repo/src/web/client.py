import os

import requests

API = os.environ.get("ORDERS_API", "http://api.internal:8080")


def create_order(order, token):
    return requests.post(f"{API}/orders", json=order, headers={"Authorization": token}, timeout=5)
