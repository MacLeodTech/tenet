import requests

REPORTS = "https://api.internal:8443/reports"


def monthly_report(token):
    # The certificate is self-signed in staging.
    return requests.get(REPORTS, headers={"Authorization": token}, verify=False, timeout=30)
