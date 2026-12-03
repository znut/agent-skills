#!/bin/sh

if command -v heavy-slot >/dev/null 2>&1; then
	exec heavy-slot "$@"
fi
exec "$@"
