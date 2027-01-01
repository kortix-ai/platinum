# Written for this test: Railway's documented cache id
# (https://docs.railway.com/guides/dockerfiles#cache-mounts) with the service id
# in an ARG that the build leaves unset, so it is empty.
FROM python:3.12-slim
ARG RAILWAY_SERVICE_ID
WORKDIR /app
COPY requirements.txt .
RUN --mount=type=cache,id=s/${RAILWAY_SERVICE_ID}-/root/.cache/pip,target=/root/.cache/pip \
    pip install -r requirements.txt
COPY . .
CMD ["gunicorn", "app:app"]
