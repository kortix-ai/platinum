import { WorkerEntrypoint } from "cloudflare:workers";

export default class extends WorkerEntrypoint {
  fetch(request) {
    return new Response("svc:" + new URL(request.url).pathname);
  }
  add(a, b) {
    return a + b;
  }
}
