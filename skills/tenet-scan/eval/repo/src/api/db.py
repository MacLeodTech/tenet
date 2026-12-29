import os

from sqlalchemy import create_engine

from .store import OrderSession

session = OrderSession(create_engine(os.environ["DATABASE_URL"]))
