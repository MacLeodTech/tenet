from .audit import record_order
from .auth import require_auth
from .db import session


@require_auth
def create_order(request):
    order = session.add_order(request.json)
    record_order(order)
    return order


def delete_order(request):
    session.delete_order(request.json["id"])
    return {}
