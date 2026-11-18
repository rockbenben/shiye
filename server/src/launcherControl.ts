import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { renameIntoPlace } from './entityStore.js';

const host = '127.0.0.1';
const deadline = 2000;
const tokenFormat = /^[a-f0-9]{64}$/;

export function registerLauncher(file: string, stop: () => void): void {
  const token = randomBytes(32).toString('hex');
  const control = createServer((socket) => {
    socket.setTimeout(deadline, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    let received = '';
    socket.on('data', (chunk) => {
      received += chunk.toString('latin1');
      if (received.length > token.length + 1) return socket.destroy();
      if (!received.endsWith('\n')) return;
      const candidate = received.slice(0, -1);
      if (!tokenFormat.test(candidate) || !timingSafeEqual(Buffer.from(token), Buffer.from(candidate))) return socket.destroy();
      control.close();
      socket.end('stopping\n', stop);
    });
  });
  control.on('error', (error) => console.warn('[停止脚本]', error.message));
  control.listen(0, host, () => {
    const address = control.address();
    if (!address || typeof address === 'string') return;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ port: address.port, token }), { mode: 0o600 });
      renameIntoPlace(tmp, file);
    } catch (error) {
      control.close();
      console.warn('[停止脚本]', (error as Error).message);
    }
  });
  control.unref();
  process.once('exit', () => {
    try {
      if (JSON.parse(readFileSync(file, 'utf8')).token === token) unlinkSync(file);
    } catch { /* 记录可能尚未写入，或已在退出前移走 */ }
  });
}

export async function stopLauncher(file: string | URL): Promise<boolean> {
  try {
    const { port, token } = JSON.parse(readFileSync(file, 'utf8'));
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !tokenFormat.test(token)) return false;
    return await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host, port });
      let reply = '';
      socket.setTimeout(deadline, () => socket.destroy());
      socket.on('error', () => socket.destroy());
      socket.on('close', () => resolve(reply === 'stopping\n'));
      socket.on('data', (chunk) => {
        reply += chunk.toString('latin1');
        if (reply.length > 'stopping\n'.length) socket.destroy();
      });
      socket.on('connect', () => socket.write(`${token}\n`));
    });
  } catch {
    return false;
  }
}
