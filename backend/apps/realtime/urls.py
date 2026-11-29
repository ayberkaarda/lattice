"""Routes mounted at ``/api/v1/``."""

from django.urls import URLPattern, path

from apps.realtime import views

app_name = "realtime"

urlpatterns: list[URLPattern] = [
    path("realtime/tickets/", views.TicketView.as_view(), name="ticket"),
]
