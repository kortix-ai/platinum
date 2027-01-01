// Preloaded into a CDP proxy under test (node --require): counts the writes its sockets hand the kernel
// (net.Socket _writeGeneric: one per write or writev), by the socket's remote port, into the JSON file
// PT_TEST_WRITES_FILE names, every 20 ms. cdp-proxy-relay.test.ts reads it.
'use strict';
const fs = require('fs'), net = require('net');
const file = process.env.PT_TEST_WRITES_FILE;
const counts = {};
const generic = net.Socket.prototype._writeGeneric;
net.Socket.prototype._writeGeneric = function (writev, data, encoding, cb) {
  const k = String(this.remotePort);
  counts[k] = (counts[k] || 0) + 1;
  return generic.call(this, writev, data, encoding, cb);
};
if (file) setInterval(() => { try { fs.writeFileSync(`${file}.tmp`, JSON.stringify(counts)); fs.renameSync(`${file}.tmp`, file); } catch { /* next time */ } }, 20).unref();
