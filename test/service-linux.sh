#!/usr/bin/env bash
# `hearth sell --install` on a real systemd, following what it prints to the
# letter. For a throwaway machine only (CI): it installs Hearth globally and
# uses this user's ~/.hearth and services. The node has no peers, so nothing
# here reaches the live market; the tunnel is a real one.
set -uo pipefail
[ -n "${CI:-}" ] || { echo "only for a throwaway machine: set CI=1"; exit 1; }
export XDG_RUNTIME_DIR=/run/user/$(id -u) USER=$(id -un)
here=$(cd "$(dirname "$0")/.." && pwd); root=$HOME/.hearth/node; failed=0
sc() { systemctl --user "$@"; }
show() { sc show "$1" -p "$2" --value; }
url() { "$lattice" config get publicReadURL --root "$root" 2>/dev/null | tr -d '"'; }
say() { echo; echo "== $*"; }
ok() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1   [$2]"; failed=1; fi; }
until_() { local n=$1; shift; for ((i = 0; i < n; i++)); do eval "$*" && return 0; sleep 1; done; return 1; }
logs() { journalctl --user -u hearth.service -u hearth-node.service --no-pager -n "${1:-60}" 2>/dev/null || true; }
trap '[ $failed = 0 ] || { say "the services log"; logs 200; tail -20 $root/node.log 2>/dev/null; }' EXIT
# Runs the commands `hearth sell --install` prints, as an operator would paste them.
load() { local how; how=$(sed -n '/^load them with:/{n;p;}' "$1"); echo "+ $how"; eval "$how"; }
# Both services up, the node announcing a tunnel that answers, the address other than $1.
serving() { [ "$(show hearth.service ActiveState)" = active ] && [ "$(show hearth-node.service ActiveState)" = active ] && [ -n "$(url)" ] && [ "$(url)" != "$1" ] && curl -sf -m 5 "$(url)/api/chain/info?chainPath=Nexus" | grep -q genesisHash; }
selling() { logs 40 | grep -q "selling hosting on"; }
# For $1 s nothing restarts: neither process changes.
steady() { local a b; a="$(show hearth.service MainPID) $(show hearth-node.service MainPID)"; sleep "$1"; b="$(show hearth.service MainPID) $(show hearth-node.service MainPID)"; echo "pids $a -> $b"; [ "$a" = "$b" ]; }

tgz=$(cd "$here" && npm pack --silent --pack-destination /tmp)
new() { npm i -g --silent "/tmp/$tgz"; hash -r; }
node --input-type=module -e 'const { installTools, TUNNEL } = await import(process.argv[1]); const home = process.env.HOME; await installTools({ home }); await installTools({ home, pinned: TUNNEL });' "$here/host/runtime.mjs"
lattice=$(ls "$HOME"/.hearth/bin/lattice-node-*/lattice)
fresh() {
  sc disable --now hearth.service hearth-node.service 2>/dev/null; rm -rf "$root" "$HOME/.config/systemd/user/"hearth*; sc daemon-reload 2>/dev/null
  mkdir -p "$root"; "$lattice" init --root "$root" > /dev/null
  node -e 'const fs = require("fs"), f = process.argv[1]; fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f)), peers: [], webSocket: 0 }))' "$root/lattice.json"
}
systemctl --version | head -1

say "a new host: hearth sell --install, then what it prints"
fresh; new; hearth sell --install | tee /tmp/install.log; load /tmp/install.log
ok "serving at its announced address" 'until_ 180 "serving none"'; first=$(url); echo "at $first"
ok "the seller got to selling" 'until_ 30 selling'
address=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).address' "$root/hearth/seller.json")
ok "its address says whose offer it answers for" 'until_ 30 "curl -sf -m 5 $(url)/hearth/host | grep -q $address"'
ok "nothing restarts for 60 s" 'steady 60'
ok "the seller was not restarted with the node" '[ "$(show hearth.service NRestarts)" = 0 ]'
ok "runs without a login" '[ "$(loginctl show-user $USER -p Linger --value)" = yes ]'

say "the node is killed"
seller=$(show hearth.service MainPID); kill -9 "$(show hearth-node.service MainPID)"; sleep 3
ok "it is started again" 'until_ 90 "serving none"'
ok "the seller stayed" '[ "$(show hearth.service MainPID)" = "$seller" ]'

say "the seller is killed"
kill -9 "$(show hearth.service MainPID)"
ok "both serve again at a new address" 'until_ 240 "serving $first"'; second=$(url); echo "at $second"
ok "nothing restarts for 60 s" 'steady 60'
ok "one tunnel and one sponsor run" '[ "$(pgrep -cx cloudflared)" = 1 ] && [ "$(pgrep -cx lattice-sponsor)" -le 1 ]'

say "the tunnel is killed"
pkill -9 -x cloudflared
ok "both serve again at a new address" 'until_ 240 "serving $second"'; third=$(url)

say "the machine restarts (this user's service manager does)"
sudo systemctl restart "user@$(id -u).service"; sleep 3
ok "both start by themselves, at a new address" 'until_ 240 "serving $third"'
ok "nothing restarts for 45 s" 'steady 45'

# `hearth stop` first reads the market, which this node never has (e2e-seller.mjs runs it whole): here, the service it stops.
say "the service hearth stop --now stops"
stops() { node --input-type=module -e 'const { installedSeller } = await import(process.argv[1]); console.log(installedSeller({ platform: "linux", home: process.env.HOME, root: process.argv[2] })?.stop.join(" ") ?? "none")' "$here/host/hearth.mjs" "$1"; }
ok "none for another node" '[ "$(stops /srv/other)" = none ]'
how=$(stops "$root"); echo "+ $how"; $how
ok "this node's seller is stopped, and stays so" '[ "$(show hearth.service ActiveState)" = inactive ] && ! sc -q is-enabled hearth.service'
ok "nothing of it is left" '! pgrep -x "cloudflared|lattice-sponsor" && ! pgrep -f "[s]ell-hosting.mjs"'
ok "its node runs on" '[ "$(show hearth-node.service ActiveState)" = active ]'

say "a host installed by 4.0.0, upgraded"
fresh; npm i -g --silent @hearthnet/hearth@4.0.0; hash -r; hearth sell --install > /tmp/old.log; load /tmp/old.log
ok "4.0.0 runs" 'until_ 180 "[ \$(show hearth.service ActiveState) = active ] && pgrep -x cloudflared > /dev/null"'; sleep 15
ok "4.0.0 announces nothing" '[ -z "$(url)" ]'
new; sc restart hearth.service
ok "the new version under the old units says to install again" 'until_ 120 "logs 60 | grep -q \"written by an older Hearth\""'
ok "and does not loop" 'steady 60'
hearth sell --install > /tmp/again.log; load /tmp/again.log
ok "installed again, it serves at its announced address" 'until_ 240 "serving none"'
ok "nothing restarts for 60 s" 'steady 60'

say "$([ $failed = 0 ] && echo PASS || echo FAILED)"; exit $failed
