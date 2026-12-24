#!/bin/sh
# firewall.sh apply | remove
#
# What the containers on the bridge br-t3sandbox may reach: the public internet, and nothing of this machine or its
# networks. `apply` can run again at any time; the rules live in chains of their own, which `remove` deletes.
# t3-sandbox-firewall.service runs `apply` at boot and whenever Docker starts.
set -eu
from="-i br-t3sandbox"
private="10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16"

# rule <tool> <chain> <rule...>: appends the rule unless it is there
rule() {
  tool=$1 chain=$2
  shift 2
  "$tool" -w -C "$chain" "$@" 2>/dev/null || "$tool" -w -A "$chain" "$@"
}

# hook <tool> <chain> <own chain>: sends the bridge's packets in <chain> to <own chain>, before any other rule
hook() {
  "$1" -w -C "$2" $from -j "$3" 2>/dev/null || "$1" -w -I "$2" 1 $from -j "$3"
}

apply() {
  iptables -w -N T3-SANDBOX-OUT 2>/dev/null || true
  iptables -w -N T3-SANDBOX-HOST 2>/dev/null || true
  # Docker makes this chain and keeps the rules in it; it is made here when Docker has not started yet.
  iptables -w -N DOCKER-USER 2>/dev/null || true
  for range in $private; do rule iptables T3-SANDBOX-OUT -d "$range" -j DROP; done
  rule iptables T3-SANDBOX-HOST -j DROP
  hook iptables DOCKER-USER T3-SANDBOX-OUT
  hook iptables INPUT T3-SANDBOX-HOST
  if [ -e /proc/net/if_inet6 ]; then
    ip6tables -w -N T3-SANDBOX-HOST 2>/dev/null || true
    rule ip6tables T3-SANDBOX-HOST -j DROP
    hook ip6tables INPUT T3-SANDBOX-HOST
    hook ip6tables FORWARD T3-SANDBOX-HOST
  fi
}

# drop <tool> <own chain> <chain...>: removes the hooks in the chains, then the own chain
drop() {
  tool=$1 own=$2
  shift 2
  for chain in "$@"; do
    while "$tool" -w -D "$chain" $from -j "$own" 2>/dev/null; do :; done
  done
  "$tool" -w -F "$own" 2>/dev/null || true
  "$tool" -w -X "$own" 2>/dev/null || true
}

case ${1-} in
  apply) apply ;;
  remove)
    drop iptables T3-SANDBOX-OUT DOCKER-USER
    drop iptables T3-SANDBOX-HOST INPUT
    drop ip6tables T3-SANDBOX-HOST INPUT FORWARD
    ;;
  *) echo "Usage: firewall.sh apply | remove" >&2; exit 2 ;;
esac
