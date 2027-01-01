# Written for this test, in the shape of apache/airflow's Dockerfile:
# id=prod-$TARGETARCH-$DEPENDENCY_CACHE_EPOCH,target=/tmp/.cache/,uid=${AIRFLOW_UID}
ARG AIRFLOW_UID="50000"
ARG DEPENDENCY_CACHE_EPOCH="9"
FROM python:3.12-slim
ARG AIRFLOW_UID
ARG DEPENDENCY_CACHE_EPOCH
ARG TARGETARCH
ENV PIP_CACHE_DIR=/tmp/.cache/pip
RUN useradd -u ${AIRFLOW_UID} -m airflow
USER airflow
WORKDIR /opt/airflow
COPY --chown=airflow requirements.txt .
RUN --mount=type=cache,id=prod-$TARGETARCH-$DEPENDENCY_CACHE_EPOCH,target=/tmp/.cache/,uid=${AIRFLOW_UID} \
    pip install --user -r requirements.txt
