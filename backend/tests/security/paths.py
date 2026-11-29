"""Locations of the repository files the security checks read."""

from pathlib import Path

BACKEND = Path(__file__).resolve().parents[2]
REPO = BACKEND.parent
FRONTEND_SRC = REPO / "frontend" / "src"
NGINX = REPO / "deploy" / "nginx"
WORKFLOWS = REPO / ".github" / "workflows"
