# Read by verify/giga/checks_apps_railpack.py at a pinned commit.
import platform

from flask import Flask

app = Flask(__name__)


@app.get("/")
def hello():
    return f"railpack-fixture flask {platform.python_version()}\n"
