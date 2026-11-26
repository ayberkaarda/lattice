"""Routes mounted at ``/api/v1/``."""

from django.urls import URLPattern, path

from apps.exports import views

app_name = "exports"

urlpatterns: list[URLPattern] = [
    path("maps/<str:map_id>/export/", views.MapExportView.as_view(), name="map-export"),
]
