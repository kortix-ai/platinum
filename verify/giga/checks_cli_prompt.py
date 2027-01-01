"""A question of the CLI that gets no answer is a failure and changes nothing. It writes only to a home folder of its own."""
import os
from pathlib import Path
import pty
import select
import shutil
import subprocess
import tempfile
import time

from checks_cli_volume_labels import _cli
from core import Fail, Skip, check


@check("cli.prompt_no_answer", "surface", kind="correctness", cost="light")
def cli_prompt_no_answer(ctx):
    """pt configure saves a key typed at its question once the live API takes it; Ctrl-C and Ctrl-D there save nothing and fail."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")

    def configure(cli, keys):
        with tempfile.TemporaryDirectory(prefix="giga-prompt-") as home:
            env = {k: v for k, v in os.environ.items() if not k.startswith(("PLATINUM_", "XDG_"))}
            env.update(HOME=home, PLATINUM_API_URL=ctx.t.api, NO_COLOR="1")
            fd, tty = pty.openpty()
            p = subprocess.Popen([bun, str(cli / "src/main.ts"), "configure"], cwd=cli, env=env, stdin=tty, stdout=tty, stderr=tty,
                                 start_new_session=True)
            os.close(tty)
            shown, end = b"", time.time() + 45
            try:
                while time.time() < end:
                    if select.select([fd], [], [], 0.2)[0]:
                        try:
                            shown += os.read(fd, 4096)
                        except OSError:   # the command ended
                            break
                    if keys and b"Platinum API key" in shown:
                        os.write(fd, keys)
                        keys = b""
                code = p.wait(timeout=10)
            finally:
                if p.poll() is None:
                    p.kill()
                    p.wait()
                os.close(fd)
            # What was shown holds the key, so it is never reported.
            return code, any(ctx.t.key in f.read_text(errors="replace") for f in Path(home).rglob("*") if f.is_file())

    with _cli() as cli:
        for name, keys, want in (("Ctrl-C", b"\x03", (130, False)), ("Ctrl-D", b"\x04", (1, False)), ("a key", ctx.t.key.encode() + b"\r", (0, True))):
            got = configure(cli, keys)
            if got != want:
                raise Fail(f"{name} at the question: exit code and key saved are {got}, not {want}")
    ctx.metric("cli_unanswered_prompts_that_fail", 2)
