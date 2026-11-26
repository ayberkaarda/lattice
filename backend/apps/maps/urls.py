"""Routes mounted at ``/api/v1/``.

Path ids are matched as strings and parsed by the views, so a malformed id
gets the same Problem Details 404 as an unknown one.
"""

from django.urls import URLPattern, path

from apps.maps import views

app_name = "maps"

urlpatterns: list[URLPattern] = [
    path("workspaces/<str:slug>/maps/", views.MapListView.as_view(), name="map-list"),
    path("maps/<str:map_id>/", views.MapDetailView.as_view(), name="map-detail"),
    path("maps/<str:map_id>/archive/", views.MapArchiveView.as_view(), name="map-archive"),
    path("maps/<str:map_id>/unarchive/", views.MapUnarchiveView.as_view(), name="map-unarchive"),
    path("maps/<str:map_id>/snapshot/", views.MapSnapshotView.as_view(), name="map-snapshot"),
    path("maps/<str:map_id>/duplicate/", views.MapDuplicateView.as_view(), name="map-duplicate"),
    path("maps/<str:map_id>/view-state/", views.ViewStateView.as_view(), name="view-state"),
    path(
        "maps/<str:map_id>/view-state/nodes/<str:node_id>/",
        views.NodeViewStateView.as_view(),
        name="view-state-node",
    ),
]
