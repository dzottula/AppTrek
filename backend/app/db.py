"""Database engine helpers."""

from sqlalchemy import Engine, create_engine
from sqlalchemy.orm import Session, sessionmaker


def build_engine(database_url: str, *, echo: bool = False) -> Engine:
    """Create a PostgreSQL engine.

    ``pool_pre_ping`` keeps the pool resilient to dropped connections, which is
    important for readiness checks after the database restarts.
    """

    return create_engine(
        database_url,
        echo=echo,
        pool_pre_ping=True,
        future=True,
    )


def build_sessionmaker(engine: Engine) -> sessionmaker[Session]:
    """Create the request-scoped ORM session factory."""

    return sessionmaker(
        bind=engine,
        autoflush=False,
        expire_on_commit=False,
        class_=Session,
    )
