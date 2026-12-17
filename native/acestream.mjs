// Chrome abre un proceso por conexión. Solo se admite un canal del motor local.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';

const engine = 'http://127.0.0.1:6878';
const path = '/' + randomUUID() + '/';
const abort = new AbortController();
let ffmpeg;
let output;

function stop() {
  if (abort.signal.aborted) return;
  output?.end();
  abort.abort();
  ffmpeg?.kill();
  server.close();
  process.stdin.destroy();
}

async function openStream(id) {
  const start = new URL('/ace/getstream?content_id=' + id, engine);
  start.searchParams.set('pid', randomUUID());
  let url = start;
  let retries = 0;
  for (let i = 0; i < 5; ) {
    if (url.origin !== engine) break;
    // Engine a veces envía un 500 dentro de las cabeceras del 200 y fetch rechaza la respuesta.
    const res = await fetch(url, { redirect: 'manual', signal: abort.signal }).catch(err => {
      if (abort.signal.aborted || !(err instanceof TypeError)) throw err;
      return null;
    });
    if (res?.ok && res.body) return Readable.fromWeb(res.body);
    await res?.body?.cancel();
    if (!res || res.status >= 500) {
      if (retries >= 2) break;
      await wait(++retries * 1000, undefined, { signal: abort.signal });
      start.searchParams.set('pid', randomUUID());
      url = start;
      i = 0;
      continue;
    }
    const location = res.headers.get('location');
    if (!location || res.status < 300 || res.status >= 400) break;
    url = new URL(location, url);
    i++;
  }
  throw new Error('Ace Stream Engine');
}

const server = createServer(async (req, res) => {
  const id = req.url.slice(path.length);
  if (!server.listening || req.method !== 'GET' || !req.url.startsWith(path) || !/^[a-f0-9]{40}$/.test(id)) {
    res.writeHead(404).end();
    return;
  }
  server.close();
  output = res;
  res.setHeader('Connection', 'close');
  res.once('close', stop);
  try {
    const input = await openStream(id);
    ffmpeg = spawn(process.argv[2], [
      '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'pipe', '-f', 'mpegts',
      '-analyzeduration', '3000000', '-i', 'pipe:0', '-map', '0:v:0', '-map', '0:a:0?',
      '-vf', 'yadif=deint=interlaced,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast',
      '-tune', 'zerolatency', '-g', '50', '-c:a', 'aac', '-ac', '2', '-f', 'mpegts', 'pipe:1'
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
    ffmpeg.on('error', stop);
    input.on('error', stop);
    ffmpeg.stdin.on('error', stop);
    input.pipe(ffmpeg.stdin);
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Cache-Control', 'no-store');
    ffmpeg.stdout.pipe(res);
  } catch {
    if (!abort.signal.aborted) res.writeHead(502).end();
  }
});

function hasEncoders() {
  if (!process.argv[2]) return false;
  try {
    const list = execFileSync(process.argv[2], ['-hide_banner', '-encoders'], {
      windowsHide: true, timeout: 2500, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
    });
    return /\blibx264\b/.test(list) && /\baac\b/.test(list);
  } catch {
    return false;
  }
}

function engineInstalled() {
  if (process.platform === 'win32') {
    return !!process.env.APPDATA && existsSync(join(process.env.APPDATA, 'ACEStream', 'engine', 'ace_engine.exe'));
  }
  const home = homedir();
  if ([join(home, '.local/share/acestream/start-engine'), '/opt/acestream/start-engine',
    '/usr/bin/acestreamengine', '/usr/local/bin/acestreamengine'].some(existsSync)) return true;
  // Consultar solo el contenedor local de IP Player, aunque Docker tenga un contexto remoto activo.
  const docker = process.argv[3];
  const socket = [join(home, '.docker/run/docker.sock'), join(home, '.docker/desktop/docker.sock'),
    '/var/run/docker.sock'].find(existsSync);
  if (!docker || !socket) return false;
  try {
    execFileSync(docker, ['--host', 'unix://' + socket, 'container', 'inspect', '--format', '{{.Id}}', 'ip-player-acestream'],
      { stdio: 'ignore', timeout: 1000 });
    return true;
  } catch {
    return false;
  }
}

server.listen(0, '127.0.0.1', () => {
  // Native Messaging usa JSON UTF-8 precedido de la longitud en bytes.
  const installed = engineInstalled();
  const message = Buffer.from(JSON.stringify({ port: server.address().port, path, installed, ffmpeg: hasEncoders() }));
  const size = Buffer.alloc(4);
  size.writeUInt32LE(message.length);
  process.stdout.write(Buffer.concat([size, message]));
});
process.stdin.once('data', stop).once('end', stop).resume();
