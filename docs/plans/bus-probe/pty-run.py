#!/usr/bin/env python3
"""Runs a command in a pseudoterminal of a given size and keeps the terminal open.

Usage: pty-run.py <cols> <rows> <cwd> <output file> <seconds> -- <command...>

What the program prints to the terminal goes to the output file. The script
ends when the time is over or when it is killed; the program gets SIGHUP.
"""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def main() -> int:
    cols, rows = int(sys.argv[1]), int(sys.argv[2])
    cwd, out, seconds = sys.argv[3], sys.argv[4], float(sys.argv[5])
    command = sys.argv[sys.argv.index("--") + 1 :]
    pid, master = pty.fork()
    if pid == 0:
        os.chdir(cwd)
        os.environ["TERM"] = "xterm-256color"
        os.execvp(command[0], command)
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    deadline = time.time() + seconds
    with open(out, "wb") as output:
        while time.time() < deadline:
            ready, _, _ = select.select([master], [], [], 1)
            if ready:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    break
                if not data:
                    break
                output.write(data)
                output.flush()
    try:
        os.kill(pid, signal.SIGHUP)
    except ProcessLookupError:
        pass
    time.sleep(0.5)
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
