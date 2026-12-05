# Journal

Enable with `t3-bridge enable examples/journal` from the repository root. Start the bridge's event service after authorizing access to your T3 endpoint. Every received `run.finished` event appends its timestamp, thread ID and outcome to `$T3_BRIDGE_HOME/data/journal/journal.tsv`.

`t3-bridge call journal.show` displays the last 20 entries. The auto-activated skill teaches agents to use that command when asked about recent runs. The plugin itself requires no credentials.
