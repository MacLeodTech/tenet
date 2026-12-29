import functools


def require_auth(handler):
    @functools.wraps(handler)
    def wrapped(request):
        if not request.user:
            raise PermissionError("sign in first")
        return handler(request)

    return wrapped
