const net = require('node:net');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');

// https://docs.discord.com/developers/topics/rpc#rpc-over-ipc
const HANDSHAKE = 0;
const FRAME = 1;
const CLOSE = 2;
const PING = 3;
const PONG = 4;
const HEADER_SIZE = 8;
const MAX_PAYLOAD_SIZE = 1024 * 1024;
const RESPONSE_TIMEOUT_MS = 10000;
const PIPE_PREFIX = '\\\\?\\pipe\\discord-ipc-';

function writeFrame(socket, opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
  const header = Buffer.alloc(HEADER_SIZE);
  header.writeUInt32LE(opcode, 0);
  header.writeUInt32LE(body.length, 4);
  socket.write(Buffer.concat([header, body]));
}

async function connectToDiscord(signal) {
  for (let index = 0; index < 10; index++) {
    signal.throwIfAborted();
    const socket = net.createConnection(PIPE_PREFIX + index);
    try {
      await once(socket, 'connect', { signal: AbortSignal.any([signal, AbortSignal.timeout(300)]) });
      return socket;
    } catch (error) {
      socket.destroy();
      if (signal.aborted) throw error;
    }
  }
  throw new Error('Discord desktop IPC is unavailable.');
}

async function publishDiscordActivity({ clientId, pid, name, artworkUrl, signal }) {
  const socket = await connectToDiscord(signal);
  return new Promise((resolve, reject) => {
    const nonce = randomUUID();
    let buffer = Buffer.alloc(0);
    let ready = false;
    const abort = () => socket.destroy();
    const timeout = setTimeout(() => {
      const stage = ready ? 'activity acknowledgement' : 'handshake';
      socket.destroy(new Error(`Discord RPC timed out waiting for the ${stage}.`));
    }, RESPONSE_TIMEOUT_MS);

    socket.on('error', reject);
    socket.once('close', () => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      reject(new Error('Discord RPC connection closed.'));
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }

    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        while (buffer.length >= HEADER_SIZE) {
          const opcode = buffer.readUInt32LE(0);
          const length = buffer.readUInt32LE(4);
          if (length > MAX_PAYLOAD_SIZE) throw new Error('Invalid Discord RPC frame length.');
          if (buffer.length < HEADER_SIZE + length) return;
          const payload = buffer.subarray(HEADER_SIZE, HEADER_SIZE + length);
          buffer = buffer.subarray(HEADER_SIZE + length);

          if (opcode === PING) {
            writeFrame(socket, PONG, payload);
            continue;
          }
          if (opcode !== FRAME && opcode !== CLOSE) continue;

          const message = JSON.parse(payload.toString('utf8'));
          if (opcode === CLOSE || message.evt === 'ERROR') {
            throw new Error(message.data?.message || message.message || 'Discord rejected Rich Presence.');
          }
          if (!ready && message.cmd === 'DISPATCH' && message.evt === 'READY') {
            ready = true;
            timeout.refresh();
            writeFrame(socket, FRAME, {
              cmd: 'SET_ACTIVITY',
              args: {
                pid,
                activity: {
                  name: [...name].slice(0, 128).join(''),
                  assets: artworkUrl ? { large_image: artworkUrl } : undefined,
                  timestamps: { start: Math.floor(Date.now() / 1000) }
                }
              },
              nonce
            });
          }
          if (ready && message.cmd === 'SET_ACTIVITY' && message.nonce === nonce) {
            clearTimeout(timeout);
            resolve();
          }
        }
      } catch (error) {
        socket.destroy(error);
      }
    });

    writeFrame(socket, HANDSHAKE, { v: 1, client_id: clientId });
  });
}

module.exports = { publishDiscordActivity };
