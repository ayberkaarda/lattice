"""ASGI entry point served by uvicorn.

``http`` scopes go through the request body cap to Django; ``websocket``
scopes go through the Origin allowlist to the realtime consumers
(``uvicorn --ws-max-size 65536`` caps their frames).
"""

import os

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings.prod")

# Imported after the settings module is chosen: these read Django settings.
from channels.routing import ProtocolTypeRouter
from django.conf import settings
from django.core.asgi import get_asgi_application

from common.asgi import BodySizeLimitMiddleware

django_application = get_asgi_application()

# Imported after Django is set up: the consumers import models.
from apps.realtime.routing import build_websocket_application  # noqa: E402

# The body cap sits in front of Django, which would otherwise buffer any size.
http_application = BodySizeLimitMiddleware(
    django_application, max_body_bytes=settings.DATA_UPLOAD_MAX_MEMORY_SIZE
)

application = ProtocolTypeRouter(
    {"http": http_application, "websocket": build_websocket_application()}
)
