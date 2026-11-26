"""ASGI entry point served by uvicorn."""

import os

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings.prod")

# Imported after the settings module is chosen: these read Django settings.
from django.conf import settings
from django.core.asgi import get_asgi_application

from common.asgi import BodySizeLimitMiddleware

django_application = get_asgi_application()

# The body cap sits in front of Django, which would otherwise buffer any size.
application = BodySizeLimitMiddleware(
    django_application, max_body_bytes=settings.DATA_UPLOAD_MAX_MEMORY_SIZE
)
