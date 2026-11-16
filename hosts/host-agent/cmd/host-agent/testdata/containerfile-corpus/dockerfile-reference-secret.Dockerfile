# syntax=docker/dockerfile:1
# source: https://docs.docker.com/reference/dockerfile/
# code block at line 1006 of https://raw.githubusercontent.com/moby/buildkit/master/frontend/dockerfile/docs/reference.md (fetched 2026-11-16)
FROM python:3
RUN pip install awscli
RUN --mount=type=secret,id=aws,target=/root/.aws/credentials \
  aws s3 cp s3://... ...
