# Deployed by verify/giga/checks_apps_railpack.py.
import os
import platform

from flask import Flask

app = Flask(__name__)


@app.get("/")
def hello():
    return f"railpack-fixture poetry {platform.python_version()}\n"


if __name__ == "__main__":
    app.run("0.0.0.0", int(os.environ.get("PORT", 8080)))
