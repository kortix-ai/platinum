// SIGV4, IN A WORKER, WITH NOTHING BUT crypto.subtle.
//
// R2 is object storage, and object storage on Platinum means S3 — the same
// bucket celld itself writes its cells to. A Worker has no AWS SDK and cannot
// have one, so the signature is computed here. crypto.subtle is available in
// celld (measured, not assumed), which is all this needs.
//
// The parts that are easy to get wrong and produce an opaque 403:
//   • the path is URI-encoded segment by segment, and the slashes are NOT
//     encoded — a key with a space signs differently from one without
//   • query parameters are sorted by encoded name, not by raw name
//   • header names are lowercased and values trimmed of surrounding space
//   • the payload hash goes in BOTH the canonical request and the
//     x-amz-content-sha256 header, and they must agree
const enc = new TextEncoder();

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256(data) {
  return hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data));
}

async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? enc.encode(key) : key,
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return await crypto.subtle.sign("HMAC", k, enc.encode(data));
}

/** RFC 3986, which is stricter than encodeURIComponent about these four. */
const uriEncode = (s) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Each path segment encoded, the separators left alone. */
const encodePath = (path) => path.split("/").map(uriEncode).join("/");

export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/**
 * Sign a request. Returns the headers to send, including Authorization.
 *
 * `body` may be a Uint8Array or undefined. A stream cannot be hashed without
 * consuming it, so a caller with a stream must buffer it first — which is why
 * put() in r2.js does exactly that rather than pretending to stream.
 */
export async function signRequest({ method, url, headers = {}, body, accessKeyId, secretAccessKey, sessionToken, region, service = "s3" }) {
  const u = new URL(url);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);

  const payloadHash = body === undefined || body === null ? EMPTY_SHA256 : await sha256(body);

  const h = {};
  // Trimmed AND inner runs of whitespace collapsed, which the spec requires and
  // this did not do. S3 canonicalises the value it receives that way, so any
  // header carrying two spaces — `x-amz-meta-note: a  b` — signed one string and
  // was verified against another, and came back 403 SignatureDoesNotMatch.
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = String(v).trim().replace(/[ \t]+/g, " ");
  h.host = u.host;
  h["x-amz-date"] = amzDate;
  h["x-amz-content-sha256"] = payloadHash;
  if (sessionToken) h["x-amz-security-token"] = sessionToken;

  const signedHeaders = Object.keys(h).sort();
  const canonicalHeaders = signedHeaders.map((k) => `${k}:${h[k]}\n`).join("");
  const signedHeaderList = signedHeaders.join(";");

  // Sorted by ENCODED name, which is not the same order as raw names once
  // characters outside the unreserved set are involved.
  const params = [...u.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : 1)));
  const canonicalQuery = params.map(([k, v]) => `${k}=${v}`).join("&");

  const canonicalRequest = [
    method,
    encodePath(decodeURIComponent(u.pathname)),
    canonicalQuery,
    canonicalHeaders,
    signedHeaderList,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256(canonicalRequest)].join("\n");

  let key = await hmac(`AWS4${secretAccessKey}`, dateStamp);
  key = await hmac(key, region);
  key = await hmac(key, service);
  key = await hmac(key, "aws4_request");
  const signature = hex(await hmac(key, stringToSign));

  return {
    ...h,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaderList}, Signature=${signature}`,
  };
}
