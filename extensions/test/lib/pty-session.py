#!/usr/bin/env python3
"""Minimal PTY driver for isolated terminal smoke tests (no external dependencies)."""

import codecs
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time


def drain(master, transcript_file, decoder, chunks):
    try:
        chunk = os.read(master, 65536)
    except OSError as error:
        if error.errno in (errno.EIO, errno.EBADF):
            return False
        raise
    if not chunk:
        return False
    chunks.append(chunk)
    transcript_file.write(chunk)
    transcript_file.flush()
    return decoder.decode(chunk)


def main():
    config = json.load(sys.stdin)
    argv = config["argv"]
    cwd = config["cwd"]
    env = config["env"]
    transcript_path = config["transcript"]
    rows = int(config.get("rows", 40))
    cols = int(config.get("cols", 120))
    steps = config.get("steps", [])
    exit_timeout = float(config.get("exitTimeoutMs", 5000)) / 1000.0

    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    process = subprocess.Popen(
        argv,
        cwd=cwd,
        env=env,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        close_fds=True,
        start_new_session=True,
    )
    os.close(slave)

    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    buffer = ""
    search_from = 0
    result = {"ok": False, "exitCode": None, "error": None, "completedSteps": 0}
    chunks = []
    transcript_file = open(transcript_path, "wb")
    try:
        for index, step in enumerate(steps):
            if "sleepMs" in step:
                time.sleep(float(step["sleepMs"]) / 1000.0)
            elif "waitFor" in step:
                deadline = time.monotonic() + float(step.get("timeoutMs", 15000)) / 1000.0
                found = False
                while True:
                    position = buffer.find(step["waitFor"], search_from)
                    if position != -1:
                        search_from = position + len(step["waitFor"])
                        found = True
                        break
                    if process.poll() is not None:
                        while select.select([master], [], [], 0.05)[0]:
                            piece = drain(master, transcript_file, decoder, chunks)
                            if piece:
                                buffer += piece
                            else:
                                break
                        if buffer.find(step["waitFor"], search_from) != -1:
                            position = buffer.find(step["waitFor"], search_from)
                            search_from = position + len(step["waitFor"])
                            found = True
                        break
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    ready, _, _ = select.select([master], [], [], min(remaining, 0.2))
                    if ready:
                        piece = drain(master, transcript_file, decoder, chunks)
                        if piece:
                            buffer += piece
                if not found:
                    result["error"] = f"step {index}: timed out waiting for {step['waitFor']!r}"
                    break
            elif "send" in step:
                os.write(master, step["send"].encode("utf-8"))
                time.sleep(float(step.get("pauseMs", 80)) / 1000.0)
                search_from = len(buffer)
            result["completedSteps"] = index + 1
        else:
            result["ok"] = True

        deadline = time.monotonic() + exit_timeout if result["ok"] else time.monotonic() + 1.0
        while process.poll() is None and time.monotonic() < deadline:
            ready, _, _ = select.select([master], [], [], 0.1)
            if ready:
                piece = drain(master, transcript_file, decoder, chunks)
                if piece:
                    buffer += piece
        if process.poll() is None:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait(timeout=2)
        result["exitCode"] = process.returncode
    except Exception as error:  # pragma: no cover - diagnostic path
        result["error"] = f"{type(error).__name__}: {error}"
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=2)
        except Exception:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        result["exitCode"] = process.returncode
    finally:
        try:
            os.close(master)
        except OSError:
            pass
        transcript_file.close()
    json.dump(result, sys.stdout)
    sys.stdout.write("\n")
    sys.stdout.flush()
    sys.exit(0 if result["ok"] else 1)


if __name__ == "__main__":
    main()
