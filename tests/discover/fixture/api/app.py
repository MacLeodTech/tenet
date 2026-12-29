import psycopg2
import requests


def charge():
    return requests.get("https://pay.example.com/v1/charge")
