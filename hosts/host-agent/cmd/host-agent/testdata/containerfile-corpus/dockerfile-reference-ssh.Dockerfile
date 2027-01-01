# syntax=docker/dockerfile:1
# source: https://docs.docker.com/reference/dockerfile/
# code block at line 1053 of https://raw.githubusercontent.com/moby/buildkit/master/frontend/dockerfile/docs/reference.md (fetched 2026-11-16)
FROM alpine
RUN apk add --no-cache openssh-client
RUN mkdir -p -m 0700 ~/.ssh && ssh-keyscan gitlab.com >> ~/.ssh/known_hosts
RUN --mount=type=ssh \
  ssh -q -T git@gitlab.com 2>&1 | tee /hello
# "Welcome to GitLab, @GITLAB_USERNAME_ASSOCIATED_WITH_SSHKEY" should be printed here
# with the type of build progress is defined as `plain`.
