// Public DNS, for the custom-domain tests (apps/domains.ts).
import { createSocket } from 'node:dgram';

/** A DNS server on this machine, answering from `zone` (`TXT <name>`: value), read at each question; every answer, "no such record" too, may be cached for an hour. */
export async function dnsServer(zone: Record<string, string>) {
  const TYPES: Record<number, string> = { 1: 'A', 5: 'CNAME', 16: 'TXT', 28: 'AAAA' };
  const num = (n: number, bytes: number) => { const b = Buffer.alloc(bytes); b.writeUIntBE(n, 0, bytes); return b; };
  const str = (s: string) => Buffer.concat([num(s.length, 1), Buffer.from(s)]);
  const name = (n: string) => Buffer.concat([...n.split('.').map(str), num(0, 1)]);
  const record = (type: number, data: Buffer) => Buffer.concat([num(0xc00c, 2), num(type, 2), num(1, 2), num(3600, 4), num(data.length, 2), data]);
  const socket = createSocket('udp4');
  socket.on('message', (q, from) => {
    const labels: string[] = [];
    let at = 12;
    while (q[at]) { labels.push(q.toString('latin1', at + 1, at + 1 + q[at]!)); at += q[at]! + 1; }
    const type = q.readUInt16BE(at + 1), value = zone[`${TYPES[type]} ${labels.join('.').toLowerCase()}`];
    const answer = value === undefined
      ? record(6, Buffer.concat([name('ns.shop.com'), name('admin.shop.com'), ...[1, 3600, 3600, 3600, 3600].map((n) => num(n, 4))]))
      : record(type, type === 1 ? Buffer.from(value.split('.').map(Number)) : type === 16 ? str(value) : name(value));
    const head = [q.subarray(0, 2), num(0x8180, 2), num(1, 2), num(value === undefined ? 0 : 1, 2), num(value === undefined ? 1 : 0, 2), num(0, 2)];
    socket.send(Buffer.concat([...head, q.subarray(12, at + 5), answer]), from.port, from.address);
  });
  await new Promise<void>((up) => socket.bind(0, '127.0.0.1', up));
  return { address: `127.0.0.1:${socket.address().port}`, close: () => socket.close() };
}
