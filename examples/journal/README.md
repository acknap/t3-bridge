# Journal

Enable this folder with `t3-bridge enable ./examples/journal`. With the bridge serving T3 events, each finished turn appends a row to `$T3_BRIDGE_HOME/data/journal/journal.tsv`. Rows contain the timestamp, thread ID and outcome. Run `t3-bridge call journal.show` to see the last 20 rows, or ask your agent what happened in recent runs.

Disable it with `t3-bridge disable journal`. The journal remains readable on disk until bridge uninstall.
