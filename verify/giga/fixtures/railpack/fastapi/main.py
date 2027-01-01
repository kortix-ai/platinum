# Deployed by verify/giga/checks_apps_railpack.py.
import platform

from fastapi import FastAPI
from fastapi.responses import PlainTextResponse

app = FastAPI()


@app.get("/", response_class=PlainTextResponse)
def hello():
    return f"railpack-fixture fastapi {platform.python_version()}\n"
