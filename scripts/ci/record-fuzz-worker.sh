#!/usr/bin/env bash
# Run one ordinary fuzz command and retain Linux process and memory diagnostics.
set -eu
out=${1:?expected diagnostics directory}
shift
mkdir -p "$out"

# Ubuntu runners use cgroup v2. Check the process's cgroup and its ancestors
# since a job-wide memory limit can be enforced above the process's cgroup.
snapshot() {
  local group dir
  group=$(sed -n 's/^0:://p' /proc/self/cgroup)
  dir="/sys/fs/cgroup${group%/}"
  if [[ ! -r "$dir/memory.events" ]]; then dir=/sys/fs/cgroup; fi
  while [[ "$dir" == /sys/fs/cgroup* ]]; do
    if [[ -r "$dir/memory.events" ]]; then
      echo "$dir/memory.events"
      cat "$dir/memory.events"
    fi
    [[ "$dir" != /sys/fs/cgroup ]] || break
    dir=${dir%/*}
  done
  awk '$1 == "oom_kill" { print "host", $0 }' /proc/vmstat
}
snapshot > "$out/oom-before.txt"
# waitid/wait4 expose the child's termination status even when Go reports
# only EOF. Avoid tracing reads, writes, or the fuzz input itself.
trace=()
if command -v strace >/dev/null && strace -o /dev/null true 2>/dev/null; then
  trace=(strace -f --seccomp-bpf -e trace=waitid,wait4 -e signal=none -o "$out/worker-exits.txt")
else
  echo 'strace unavailable or ptrace denied' > "$out/worker-exits.txt"
fi
status=0
/usr/bin/time -v -o "$out/resource-usage.txt" "${trace[@]}" "$@" || status=$?
snapshot > "$out/oom-after.txt"
echo "$status" > "$out/command-status.txt"
exit "$status"
