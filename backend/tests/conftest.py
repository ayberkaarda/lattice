import io
import logging
import logging.config
from typing import TYPE_CHECKING

import pytest
from django.conf import settings

from common.health import redis_client
from common.logging import build_logging_config

if TYPE_CHECKING:
    from collections.abc import Iterator


@pytest.fixture(autouse=True)
def _fresh_redis_client() -> Iterator[None]:
    redis_client.cache_clear()
    yield
    redis_client.cache_clear()


@pytest.fixture
def log_stream() -> Iterator[io.StringIO]:
    """Apply the JSON logging config at INFO and collect its output in memory."""
    logging.config.dictConfig(build_logging_config("INFO"))
    stream = io.StringIO()
    (handler,) = logging.getLogger().handlers
    assert isinstance(handler, logging.StreamHandler)
    handler.setStream(stream)
    yield stream
    logging.config.dictConfig(settings.LOGGING)
