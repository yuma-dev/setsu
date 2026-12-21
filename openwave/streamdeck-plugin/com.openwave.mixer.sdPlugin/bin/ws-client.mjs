import net from "node:net";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export class SimpleWebSocket extends EventEmitter {
  constructor(url, options = {}) {
    super();
    const parsed = new URL(url);
    if (parsed.protocol !== "ws:") {
      throw new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`);
    }
    this.host = parsed.hostname || "127.0.0.1";
    this.port = Number(parsed.port || 80);
    this.path = `${parsed.pathname || "/"}${parsed.search || ""}`;
    this.headers = options.headers || {};
    this.connectTimeoutMs = options.connectTimeoutMs ?? 1500;
    this.readyState = 0;
    this._buffer = Buffer.alloc(0);
    this._upgraded = false;
    this._fragOpcode = 0;
    this._fragChunks = [];
    this._closedEmitted = false;
    this._expectedAccept = "";
    this._connect();
  }

  _connect() {
    const key = crypto.randomBytes(16).toString("base64");
    this._expectedAccept = crypto
      .createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");

    this._socket = net.createConnection({ host: this.host, port: this.port });
    this._socket.setNoDelay(true);

    const timer = setTimeout(() => {
      if (!this._upgraded) {
        this._fail(new Error(`WebSocket connect timeout (${this.host}:${this.port})`));
      }
    }, this.connectTimeoutMs);

    this._socket.once("connect", () => {
      const lines = [
        `GET ${this.path} HTTP/1.1`,
        `Host: ${this.host}:${this.port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [k, v] of Object.entries(this.headers)) {
        if (v !== undefined && v !== null) {
          lines.push(`${k}: ${v}`);
        }
      }
      lines.push("", "");
      this._socket.write(lines.join("\r\n"));
    });

    this._socket.on("data", (chunk) => {
      const MAX_BYTES = 64 * 1024;
      this._buffer = Buffer.concat([this._buffer, chunk]);
      if (!this._upgraded) {
        if (this._buffer.length > MAX_BYTES) {
          this._fail(new Error("WebSocket upgrade header too large"));
          return;
        }
        const headerEnd = this._buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        clearTimeout(timer);
        const headerText = this._buffer.subarray(0, headerEnd).toString("utf8");
        this._buffer = this._buffer.subarray(headerEnd + 4);
        const statusLine = headerText.split("\r\n")[0] || "";
        if (!statusLine.includes(" 101 ")) {
          this._fail(new Error(`WebSocket upgrade failed: ${statusLine}`));
          return;
        }
        const acceptMatch = headerText.match(/sec-websocket-accept:\s*([^\r\n]+)/i);
        if (!acceptMatch || acceptMatch[1].trim() !== this._expectedAccept) {
          this._fail(new Error("Invalid Sec-WebSocket-Accept header"));
          return;
        }
        this._upgraded = true;
        this.readyState = 1;
        this.emit("open");
      }
      this._drainFrames();
    });

    this._socket.on("error", (err) => {
      clearTimeout(timer);
      this._fail(err);
    });

    this._socket.on("close", () => {
      clearTimeout(timer);
      this._emitClose(1006, "");
    });
  }

  _fail(err) {
    if (this.readyState < 3) {
      this.readyState = 3;
      this._socket?.destroy();
      this.emit("error", err);
      this._emitClose(1006, err.message);
    }
  }

  _emitClose(code, reason) {
    if (this._closedEmitted) return;
    this._closedEmitted = true;
    this.readyState = 3;
    this.emit("close", code, reason);
  }

  _drainFrames() {
    while (this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;

      const MAX_FRAME_BYTES = 64 * 1024;
      if (length === 126) {
        if (this._buffer.length < 4) return;
        length = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          this._fail(new Error("WebSocket frame exceeds 64 KiB limit"));
          return;
        }
        length = Number(bigLen);
        offset = 10;
      }
      if (length > MAX_FRAME_BYTES) {
        this._fail(new Error("WebSocket frame exceeds 64 KiB limit"));
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this._buffer.length < offset + maskLen + length) return;

      let payload = this._buffer.subarray(offset + maskLen, offset + maskLen + length);
      if (masked) {
        const mask = this._buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(length);
        for (let i = 0; i < length; i++) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      }
      this._buffer = this._buffer.subarray(offset + maskLen + length);

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        if (this.readyState === 1) {
          this._sendFrame(0x8, payload.subarray(0, 2));
        }
        this.readyState = 3;
        this._socket?.end();
        this._emitClose(code, reason);
        return;
      }
      if (opcode === 0x9) {
        this._sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x0) {
        this._fragChunks.push(payload);
        const totalFrag = this._fragChunks.reduce((sum, buf) => sum + buf.length, 0);
        if (totalFrag > MAX_FRAME_BYTES) {
          this._fail(new Error("Fragmented WebSocket message exceeds 64 KiB limit"));
          return;
        }
        if (fin) {
          const full = Buffer.concat(this._fragChunks);
          const finalOp = this._fragOpcode;
          this._fragChunks = [];
          this._fragOpcode = 0;
          if (finalOp === 0x1) {
            this.emit("message", full.toString("utf8"));
          } else if (finalOp === 0x2) {
            this.emit("message", full);
          }
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this.emit("message", opcode === 0x1 ? payload.toString("utf8") : payload);
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
        }
      }
    }
  }

  _sendFrame(opcode, payloadBuf) {
    if (!this._socket || this._socket.destroyed || this.readyState >= 3) return;
    const len = payloadBuf.length;
    let headerLen = 2;
    if (len >= 65536) headerLen = 10;
    else if (len >= 126) headerLen = 4;

    const mask = crypto.randomBytes(4);
    const frame = Buffer.allocUnsafe(headerLen + 4 + len);
    frame[0] = 0x80 | opcode;
    if (len < 126) {
      frame[1] = 0x80 | len;
    } else if (len < 65536) {
      frame[1] = 0x80 | 126;
      frame.writeUInt16BE(len, 2);
    } else {
      frame[1] = 0x80 | 127;
      frame.writeBigUInt64BE(BigInt(len), 2);
    }
    mask.copy(frame, headerLen);
    for (let i = 0; i < len; i++) {
      frame[headerLen + 4 + i] = payloadBuf[i] ^ mask[i & 3];
    }
    this._socket.write(frame);
  }

  send(data) {
    if (this.readyState !== 1) {
      throw new Error("WebSocket is not open");
    }
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    this._sendFrame(typeof data === "string" ? 0x1 : 0x2, buf);
  }

  close(code = 1000) {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    const buf = Buffer.alloc(2);
    buf.writeUInt16BE(code, 0);
    this._sendFrame(0x8, buf);
    this._socket?.end();
  }
}
