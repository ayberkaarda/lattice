/**
 * Minimal stand-in for the backend used by the proxy e2e check. Every HTTP request is answered
 * with JSON describing what arrived; a WebSocket upgrade is accepted and the server sends one
 * text frame with the requested path, then closes.
 *
 * Usage: node e2e/support/stub-backend.ts <port>
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const port = Number(process.argv[2] ?? '8000');

function textFrame(payload: string): Buffer {
  const data = Buffer.from(payload, 'utf8');
  if (data.length > 125) {
    throw new Error('Stub frames are limited to 125 bytes.');
  }
  return Buffer.concat([Buffer.from([0x81, data.length]), data]);
}

const server = createServer((request, response) => {
  response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify({ stub: 'backend', method: request.method, path: request.url }));
});

server.on('upgrade', (request, socket) => {
  const key = request.headers['sec-websocket-key'];
  if (typeof key !== 'string') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }
  const accept = createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  socket.write(textFrame(JSON.stringify({ stub: 'backend', path: request.url })));
  socket.end(Buffer.from([0x88, 0x00]));
});

server.listen(port, '127.0.0.1', () => {
  console.log(`stub backend listening on http://127.0.0.1:${String(port)}`);
});
