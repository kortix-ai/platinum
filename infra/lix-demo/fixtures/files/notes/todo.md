# Demo notes

Every write to this volume becomes a commit. Read the history with:

    pt volume history <volume-id>

A commit is durable on a remote only once a barrier proves it:

    pt volume sync barrier <volume-id>

With no PT_LIX_SERVER_URL configured, that command exits non-zero and says so.
That refusal is the point: there is no remote to prove anything against yet.
