# Sends a signal to a provider process and its process group: sh -c <this> <name> <tag> <signal>
# The process may just be starting: its record is waited for, for at most five seconds.
file="$HOME/.cache/t3-sandbox/$1"
tries=0
while [ ! -s "$file" ] && [ "$tries" -lt 50 ]; do
  sleep 0.1
  tries=$((tries + 1))
done
pid=$(cat "$file") || exit 1
kill "-$2" "-$pid" 2>/dev/null || kill "-$2" "$pid"
