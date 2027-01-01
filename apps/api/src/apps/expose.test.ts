// What podman 4.9.3, the builder on the hosts, printed for a Dockerfile of each kind.
import { expect, test } from 'bun:test';
import { exposedPort } from './expose';

const port = (log: string) => exposedPort(log)?.port ?? null;

test('the port of a Dockerfile, whether its step ran or was in the cache', () => {
  const nginx = 'STEP 1/3: FROM docker.io/library/nginx:alpine\nSTEP 2/3: COPY site /usr/share/nginx/html\n--> 38d7735af39d\nSTEP 3/3: EXPOSE 80\nCOMMIT x\n--> d1c3a51df98e\n';
  expect(exposedPort(nginx)).toEqual({ port: 80, said: "\n[platinum] The app's port is 80, from EXPOSE in its Dockerfile. To use another one, set the port in the app's settings.\n" });
  expect(port('STEP 2/2: EXPOSE 8080/tcp\n--> Using cache 2cc2491758a275fa\n--> 2cc2491758a2\n')).toBe(8080);
});

test('of several, the first of the last EXPOSE, and the log says which others there are', () => {
  const stages = `[1/2] STEP 1/3: FROM docker.io/library/busybox:1.36 AS base
[1/2] STEP 2/3: EXPOSE 3000
[1/2] STEP 3/3: RUN echo hello
[2/2] STEP 1/6: FROM docker.io/library/busybox:1.36 AS web
[2/2] STEP 2/6: ARG PORT=81
[2/2] STEP 3/6: expose 80/tcp 443
[2/2] STEP 4/6: EXPOSE $PORT
[2/2] STEP 5/6: EXPOSE 53/udp   8081
[2/2] STEP 6/6: COPY --from=base /bin/busybox /b
`;
  expect(exposedPort(stages)).toEqual({ port: 8081, said: "\n[platinum] The app's port is 8081, from the last EXPOSE in its Dockerfile, which also names 3000, 80, 443. To use another one, set the port in the app's settings.\n" });
  expect(port('STEP 2/3: EXPOSE 9000-9002\nSTEP 3/3: CMD ["sh"]\n')).toBe(9000);
});

test('none: no EXPOSE, one that names no port a visitor can come by, or a line that only looks like one', () => {
  for (const log of ['', 'STEP 1/1: FROM nginx\n', 'STEP 2/2: EXPOSE $PORT\n', 'STEP 2/2: EXPOSE 53/udp\n', 'STEP 2/2: EXPOSE 0 65536 99999\n', 'EXPOSE 80\n', 'STEP 2/2: RUN echo EXPOSE 80\n']) expect([log, port(log)]).toEqual([log, null]);
});
