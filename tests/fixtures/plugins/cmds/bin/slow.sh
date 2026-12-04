#!/bin/sh
# Starts a child that sleeps for 20 seconds and waits for it; writes the child's PID to $SLOW_PID_FILE if set.
sleep 20 &
if [ -n "$SLOW_PID_FILE" ]; then echo "$!" > "$SLOW_PID_FILE"; fi
wait
printf '{"ok": true}\n'
