#!/bin/sh
set -eu
umask 077
config=$(mktemp /tmp/turnserver.XXXXXX)

# Values come from the environment, without placing credentials in command arguments.
awk '
  function fail() { print "Invalid coturn configuration" > "/dev/stderr"; exit 1 }
  function value(key, pattern,    result) {
    result = ENVIRON[key]
    if (result !~ pattern || result ~ /[[:cntrl:]]/) fail()
    return result
  }
  {
    if (match($0, /@TURN_[A-Z_]+@/)) {
      key = substr($0, RSTART+1, RLENGTH-2)
      replacement = key == "TURN_REALM" ? value(key, "^[A-Za-z0-9._-]+$") : value(key, "^[0-9]+$")
      printf "%s%s%s\n", substr($0,1,RSTART-1), replacement, substr($0,RSTART+RLENGTH)
    } else print
  }
' /etc/coturn/npc-turnserver.conf.template > "$config"
if [ -n "${TURN_SECRET:-}" ]; then
  printf 'use-auth-secret\n' >> "$config"
  awk 'BEGIN {
    secret = ENVIRON["TURN_SECRET"]
    if (secret ~ /[[:cntrl:][:space:]#]/) exit 1
    print "static-auth-secret=" secret
  }' >> "$config"
else
  printf 'stun-only\n' >> "$config"
fi
if [ -n "${TURN_CERT:-}" ] || [ -n "${TURN_PKEY:-}" ]; then
  [ -f "${TURN_CERT:-}" ] && [ -r "$TURN_CERT" ] && [ -f "${TURN_PKEY:-}" ] && [ -r "$TURN_PKEY" ] || {
    echo "Both TURN_CERT and TURN_PKEY must be readable" >&2
    exit 1
  }
  awk 'BEGIN {
    cert = ENVIRON["TURN_CERT"]; key = ENVIRON["TURN_PKEY"]
    if (cert ~ /[[:cntrl:]]/ || key ~ /[[:cntrl:]]/) exit 1
    print "cert=" cert; print "pkey=" key
  }' >> "$config"
else
  printf 'no-tls\n' >> "$config"
fi
printf 'no-dtls\n' >> "$config"
awk 'BEGIN {
  external = ENVIRON["TURN_EXTERNAL_IP"]
  if (external != "") {
    if (external !~ /^[0-9A-Fa-f:.\/]+$/) exit 1
    print "external-ip=" external
  }
  n = split(ENVIRON["TURN_ALLOWED_PEER_IP"], ranges, ",")
  for (i=1; i<=n; i++) {
    if (ranges[i] !~ /^[0-9A-Fa-f:.-]+$/) exit 1
    print "allowed-peer-ip=" ranges[i]
  }
}' >> "$config"
exec turnserver -c "$config"
