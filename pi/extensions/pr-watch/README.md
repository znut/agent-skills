# Pi role events

Install through the [hook installer](../../../tools/hooks/README.md).
Once the boot report assigns a Pi PM role, the extension delivers unread
[event lines](../../../tools/watch/EVENTS.md) as one follow-up message.
An idle session starts a turn. An active turn finishes first.

[Lane subscriptions](../../../tools/watch/README.md#routing) determine
which PRs reach the session. The role keeps its position across restarts.
