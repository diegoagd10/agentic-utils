#!/usr/bin/env python3
"""Run a command in a real pseudo-terminal of a fixed size and relay it.

Usage: pty-bridge.py COLS ROWS -- COMMAND [ARGS...]

The terminal's output goes to stdout byte for byte, and stdin is forwarded to it as keystrokes.
On SIGTERM or SIGHUP, or when the command exits, every process left in the terminal's session
(background jobs included) gets SIGTERM, then SIGKILL.
"""
import errno
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def session_pids(sid):
    pids = []
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/stat", "rb") as f:
                stat = f.read().decode("latin1")
            fields = stat[stat.rindex(")") + 2 :].split()
            if int(fields[3]) == sid:
                pids.append(int(entry))
        except (OSError, ValueError):
            pass
    return pids


def kill_session(sid):
    if not os.path.isdir("/proc"):
        try:
            os.killpg(sid, signal.SIGTERM)
        except OSError:
            pass
        return
    for sig in (signal.SIGTERM, signal.SIGKILL):
        pids = session_pids(sid)
        if not pids:
            return
        for pid in pids:
            try:
                os.kill(pid, sig)
            except OSError:
                pass
        deadline = time.time() + 3
        while time.time() < deadline and session_pids(sid):
            time.sleep(0.1)


def main():
    argv = sys.argv[1:]
    if len(argv) < 4 or argv[2] != "--":
        sys.stderr.write(__doc__)
        return 2
    cols, rows, cmd = int(argv[0]), int(argv[1]), argv[3:]

    pid, fd = pty.fork()
    if pid == 0:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        try:
            os.execvp(cmd[0], cmd)
        except OSError as e:
            sys.stderr.write(f"pty-bridge: cannot run {cmd[0]}: {e}\n")
            os._exit(127)

    def stop(signum, _frame):
        kill_session(pid)
        sys.exit(128 + signum)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGHUP, stop)

    out = sys.stdout.buffer
    stdin_fd = sys.stdin.fileno()
    inputs = [fd, stdin_fd]
    while True:
        try:
            ready, _, _ = select.select(inputs, [], [])
        except InterruptedError:
            continue
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError as e:
                if e.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            out.write(data)
            out.flush()
        if stdin_fd in ready:
            data = os.read(stdin_fd, 65536)
            if data:
                os.write(fd, data)
            else:
                inputs.remove(stdin_fd)

    _, status = os.waitpid(pid, 0)
    kill_session(pid)
    return os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else status >> 8


if __name__ == "__main__":
    sys.exit(main())
