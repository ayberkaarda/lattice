"""Routes mounted at ``/api/v1/``.

Path ids are matched as strings and parsed by the views, so a malformed id
gets the same Problem Details 404 as an unknown one.
"""

from django.urls import URLPattern, path

from apps.operations import views

app_name = "operations"

urlpatterns: list[URLPattern] = [
    path("maps/<str:map_id>/operations/", views.OperationListView.as_view(), name="operation-list"),
    path("maps/<str:map_id>/undo/", views.UndoView.as_view(), name="undo"),
    path("maps/<str:map_id>/redo/", views.RedoView.as_view(), name="redo"),
]
