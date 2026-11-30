"""Routes mounted at ``/api/v1/``.

Path ids are matched as strings and parsed by the views, so a malformed id
gets the same Problem Details 404 as an unknown one.
"""

from django.urls import URLPattern, path

from apps.workspaces import views

app_name = "workspaces"

urlpatterns: list[URLPattern] = [
    path("workspaces/", views.WorkspaceListView.as_view(), name="workspace-list"),
    path("workspaces/<str:slug>/", views.WorkspaceDetailView.as_view(), name="workspace-detail"),
    path("workspaces/<str:slug>/members/", views.MemberListView.as_view(), name="member-list"),
    path(
        "workspaces/<str:slug>/members/<str:user_id>/",
        views.MemberDetailView.as_view(),
        name="member-detail",
    ),
    path(
        "workspaces/<str:slug>/ownership-transfer/",
        views.OwnershipTransferView.as_view(),
        name="ownership-transfer",
    ),
    path(
        "workspaces/<str:slug>/invitations/",
        views.InvitationListView.as_view(),
        name="invitation-list",
    ),
    path(
        "workspaces/<str:slug>/invitations/<str:invitation_id>/",
        views.InvitationDetailView.as_view(),
        name="invitation-detail",
    ),
    path("invitations/accept/", views.InvitationAcceptView.as_view(), name="invitation-accept"),
]
