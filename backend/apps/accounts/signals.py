"""Signals published by the accounts app.

``sessions_revoked`` is sent after the revoking transaction commits, with
keyword arguments ``user_id`` (UUID), ``session_ids`` (list of UUID) and
``reason`` (an ``AuthSession`` revoke reason value). The realtime layer
subscribes to it to close the sockets opened under those sessions.
"""

from django.dispatch import Signal

sessions_revoked = Signal()
