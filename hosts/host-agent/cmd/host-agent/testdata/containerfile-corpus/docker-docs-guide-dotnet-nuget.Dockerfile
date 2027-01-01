# syntax=docker/dockerfile:1
# source: https://docs.docker.com/guides/dotnet/
# code block at line 99 of https://raw.githubusercontent.com/docker/docs/main/content/guides/dotnet.md (fetched 2026-11-16)

FROM --platform=$BUILDPLATFORM dhi.io/dotnet:10-sdk AS build
ARG TARGETARCH
COPY . /source
WORKDIR /source/src
RUN --mount=type=cache,id=nuget,target=/root/.nuget/packages \
    dotnet publish -a ${TARGETARCH/amd64/x64} --use-current-runtime --self-contained false -o /app

FROM dhi.io/aspnetcore:10 AS final
WORKDIR /app
COPY --from=build /app .
ENTRYPOINT ["dotnet", "myWebApp.dll"]
