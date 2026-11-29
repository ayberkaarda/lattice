"""Root URL configuration."""

from django.urls import URLPattern, URLResolver, include, path

from common.health import healthz, readyz

urlpatterns: list[URLPattern | URLResolver] = [
    path("healthz", healthz, name="healthz"),
    path("readyz", readyz, name="readyz"),
    path("api/v1/auth/", include("apps.accounts.urls")),
    path("api/v1/", include("apps.workspaces.urls")),
    path("api/v1/", include("apps.maps.urls")),
    path("api/v1/", include("apps.operations.urls")),
    path("api/v1/", include("apps.exports.urls")),
    path("api/v1/", include("apps.realtime.urls")),
]
