#!/bin/sh
# Runs the engine's ninja for the Linux and Windows build-engine scripts.
#
# Jobs: JOBS, else one per CPU as far as memory carries them: WebKit's larger unified sources take
# up to 2 GB each to compile, so a machine runs (its memory less 2 GB) / 2 GB of them, at most one
# per CPU. A machine with more CPUs than that otherwise runs out of memory and stalls.
#
# BUILD_MINUTES: build for at most that many minutes. When they run out, ninja is stopped (what
# finished stays built, and in ccache) and this exits 3; running the build again resumes it. CI
# saves the compiler cache between such slices, so a runner lost later keeps what they built.
#
# Usage: ninja.sh BUILD_DIR [NINJA_ARGS...]
#   NICE  niceness of the build (default 0)
set -e
dir=$1
shift
case $(uname -s) in
Darwin)
	cpus=$(sysctl -n hw.ncpu)
	memory=$(($(sysctl -n hw.memsize) / 1048576))
	;;
*)
	cpus=$(nproc)
	memory=$(($(awk '/^MemTotal:/ { print $2 }' /proc/meminfo) / 1024))
	;;
esac
if [ -n "$JOBS" ]; then
	jobs=$JOBS
else
	jobs=$(((memory - 2048) / 2048))
	[ "$jobs" -le "$cpus" ] || jobs=$cpus
	[ "$jobs" -ge 1 ] || jobs=1
fi
echo "ninja: $jobs jobs ($cpus CPUs, $memory MB)${BUILD_MINUTES:+, for at most $BUILD_MINUTES minutes}"
if [ -z "$BUILD_MINUTES" ]; then
	exec nice -n "${NICE:-0}" ninja -C "$dir" -j "$jobs" "$@"
fi

# The timer marks the end in a file and stops ninja with SIGTERM: an asynchronous command of a
# non-interactive shell ignores SIGINT, and what ninja exits with once stopped varies (ninja 1.13
# exits 0). Stopped as it finished, the build resumes to find nothing left to do.
ended=$dir/.build-minutes-ended
rm -f "$ended"
nice -n "${NICE:-0}" ninja -C "$dir" -j "$jobs" "$@" &
ninja=$!
sh -c 'trap "kill \$sleeper 2>/dev/null; exit 0" TERM
	sleep "$1" & sleeper=$!
	wait "$sleeper" && touch "$2" && kill -TERM "$3"' timer "$((BUILD_MINUTES * 60))" "$ended" "$ninja" \
	</dev/null >/dev/null 2>&1 &
timer=$!
status=0
wait "$ninja" || status=$?
kill -TERM "$timer" 2>/dev/null || true
wait "$timer" || true
if [ -f "$ended" ]; then
	rm -f "$ended"
	echo "ninja: stopped after $BUILD_MINUTES minutes; run the build again to resume it"
	exit 3
fi
exit "$status"
