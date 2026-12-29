import redis

cache = redis.Redis(host="cache", port=6379)


def remember(order):
    cache.set(f"order:{order.id}", order.to_json(), ex=3600)
