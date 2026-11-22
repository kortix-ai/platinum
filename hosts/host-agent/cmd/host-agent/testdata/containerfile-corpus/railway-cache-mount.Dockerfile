# source: https://docs.railway.com/guides/dockerfiles#cache-mounts (fetched 2026-11-16)
# Railway documents only the flag: --mount=type=cache,id=s/<service id>-/root/cache/pip,target=/root/.cache/pip
# wrapped here in a minimal Python Dockerfile, <service id> replaced with an example service id.
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN --mount=type=cache,id=s/2b1e6a2c-5f4e-4d8a-9c3b-7e0f1a2b3c4d-/root/cache/pip,target=/root/.cache/pip \
    pip install -r requirements.txt
COPY . .
CMD ["python", "app.py"]
