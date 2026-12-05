// A minimal WebSocket server side (RFC 6455) for the daemon: JSON text messages both ways, ping/pong, close.
// shortcut: no fragmented frames and no extensions; browsers send small JSON commands unfragmented. Use a library if
// messages ever grow past one frame.
import crypto from 'crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(op, payload) {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | op, len])
    : len < 65536 ? Buffer.from([0x80 | op, 126, len >> 8, len & 255])
    : Buffer.concat([Buffer.from([0x80 | op, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(len)); return b; })()]);
  return Buffer.concat([head, payload]);
}

// Answers the upgrade request and returns { send(obj), close() }; onMessage gets each parsed JSON message.
export function accept(req, socket, { onMessage, onClose }) {
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  let open = true;
  let buf = Buffer.alloc(0);
  const ws = {
    send: (obj) => open && socket.write(frame(1, Buffer.from(JSON.stringify(obj)))),
    close: () => {
      if (!open) return;
      open = false;
      socket.end(frame(8, Buffer.alloc(0)));
    },
  };
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const op = buf[0] & 15;
      let len = buf[1] & 127;
      let off = 2;
      if (len === 126) [len, off] = [buf.readUInt16BE(2), 4];
      else if (len === 127) [len, off] = [Number(buf.readBigUInt64BE(2)), 10];
      const masked = buf[1] & 128;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      if (masked) off += 4;
      if (buf.length < off + len) return;
      const data = Buffer.from(buf.subarray(off, off + len));
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(off + len);
      if (op === 8) return ws.close();
      if (op === 9) socket.write(frame(10, data));
      if (op === 1) {
        let msg;
        try {
          msg = JSON.parse(data.toString('utf8'));
        } catch {
          continue;
        }
        onMessage(msg, ws);
      }
    }
  });
  const done = () => {
    open = false;
    onClose?.(ws);
  };
  socket.on('close', done);
  socket.on('error', done);
  return ws;
}
