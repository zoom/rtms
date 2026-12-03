// Local HTTP CONNECT proxy with fault injection, for the proxy scenario.
// Subjects reach it at 127.0.0.1 (darwin) or host.docker.internal (linux;
// Docker Desktop forwards that name to the host's loopback).
// It listens on loopback only and tunnels to port 443 only, so it is not an
// open relay for the local network.

import http from 'node:http';
import net from 'node:net';

const DEFAULT_HOST = '127.0.0.1';
const ALLOWED_PORTS = new Set([443]);  // RTMS signaling and media use TLS on 443

export class ConnectProxy {
  constructor({ log = () => {} } = {}) {
    this.log = (msg) => log(`[proxy] ${msg}`);
    this.server = null;
    this.port = null;
    this.tunnels = new Set();
    this.seq = 0;
    this.stalled = false;
    this.stallTimer = null;
    this.host = process.env.RTMS_E2E_PROXY_HOST || DEFAULT_HOST;
    this.resetStats();
  }

  // Counters since the last resetStats().
  resetStats() {
    this.total = 0;
    this.bytesUp = 0;
    this.bytesDown = 0;
    this.targets = [];
    this.errors = [];
  }

  // Number of tunnels opened since the last resetStats().
  get connections() {
    return this.total;
  }

  get active() {
    return this.tunnels.size;
  }

  stats() {
    return {
      connections: this.total,
      active: this.tunnels.size,
      bytesUp: this.bytesUp,
      bytesDown: this.bytesDown,
      targets: [...new Set(this.targets)],
      errors: this.errors.slice(-20),
      stalled: this.stalled,
    };
  }

  // Idempotent: returns the listening port.
  async start() {
    if (this.server) return this.port;
    const server = http.createServer((req, res) => {
      res.writeHead(405, { 'content-type': 'text/plain' });
      res.end('CONNECT only\n');
    });
    server.on('connect', (req, socket, head) => this.#connect(req, socket, head));
    server.on('clientError', (_err, socket) => socket.destroy());
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.port = server.address().port;
    this.log(`listening on ${this.host}:${this.port}`);
    return this.port;
  }

  url(platform = 'darwin') {
    if (!this.port) throw new Error('proxy is not started (call proxy.start() first)');
    const host = platform === 'linux' ? 'host.docker.internal' : '127.0.0.1';
    return `http://${host}:${this.port}`;
  }

  // Live tunnel targets, oldest first.
  liveTargets() {
    return [...this.tunnels].sort((a, b) => a.seq - b.seq).map((t) => t.target);
  }

  // Destroy every live tunnel except the oldest one, which is the signaling
  // connection: the SDK opens signaling first and the media connections only
  // after the signaling handshake. Returns { dropped, kept }.
  dropAllButOldest() {
    const live = [...this.tunnels].sort((a, b) => a.seq - b.seq);
    const [keep, ...drop] = live;
    for (const t of drop) {
      t.client.destroy();
      t.upstream.destroy();
      this.tunnels.delete(t);
    }
    this.log(`dropped ${drop.length} tunnel(s), kept the oldest (${keep ? keep.target : 'none'})`);
    return { dropped: drop.length, kept: keep?.target ?? null };
  }

  // Destroy every live tunnel; returns how many were dropped.
  dropAll() {
    const n = this.tunnels.size;
    for (const t of this.tunnels) {
      t.client.destroy();
      t.upstream.destroy();
    }
    this.tunnels.clear();
    this.log(`dropped ${n} tunnel(s)`);
    return n;
  }

  // Stop forwarding bytes in both directions for ms (sockets stay open).
  stall(ms) {
    clearTimeout(this.stallTimer);
    this.stalled = true;
    for (const t of this.tunnels) {
      t.client.pause();
      t.upstream.pause();
    }
    this.log(`stalling ${this.tunnels.size} tunnel(s) for ${ms} ms`);
    return new Promise((resolve) => {
      this.stallTimer = setTimeout(() => {
        this.unstall();
        resolve();
      }, ms);
    });
  }

  unstall() {
    clearTimeout(this.stallTimer);
    this.stallTimer = null;
    if (!this.stalled) return;
    this.stalled = false;
    for (const t of this.tunnels) {
      t.client.resume();
      t.upstream.resume();
    }
  }

  async stop() {
    this.unstall();
    this.dropAll();
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    this.port = null;
    await new Promise((resolve) => server.close(() => resolve()));
  }

  #connect(req, client, head) {
    const target = req.url || '';
    const idx = target.lastIndexOf(':');
    const host = idx > 0 ? target.slice(0, idx).replace(/^\[|\]$/g, '') : '';
    const port = idx > 0 ? Number(target.slice(idx + 1)) : NaN;
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
      client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    if (!ALLOWED_PORTS.has(port)) {
      this.errors.push(`${target}: refused (port not allowed)`);
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }

    const upstream = net.connect({ host, port });
    const tunnel = { client, upstream, target, seq: 0 };
    client.on('error', () => {});

    upstream.once('connect', () => {
      this.total += 1;
      this.targets.push(target);
      tunnel.seq = ++this.seq;
      this.tunnels.add(tunnel);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) {
        this.bytesUp += head.length;
        upstream.write(head);
      }
      this.#pump(client, upstream, (n) => { this.bytesUp += n; });
      this.#pump(upstream, client, (n) => { this.bytesDown += n; });
      if (this.stalled) {
        client.pause();
        upstream.pause();
      }
    });
    upstream.on('error', (err) => {
      this.errors.push(`${target}: ${err.code || err.message}`);
      if (!client.destroyed) {
        if (!this.tunnels.has(tunnel)) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        else client.destroy();
      }
    });
    const close = () => {
      this.tunnels.delete(tunnel);
      client.destroy();
      upstream.destroy();
    };
    client.on('close', close);
    upstream.on('close', close);
  }

  // Copy src -> dst with byte counting and backpressure that respects stall().
  #pump(src, dst, count) {
    src.on('data', (chunk) => {
      count(chunk.length);
      if (!dst.write(chunk)) src.pause();
    });
    dst.on('drain', () => {
      if (!this.stalled) src.resume();
    });
    src.on('end', () => dst.end());
  }
}
