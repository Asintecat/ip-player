import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { aceStreamId, aceStreamUrl, checkAceStream, convertAceStream, stopConverter } from '../js/acestream.js';
import { detectType } from '../js/drm.js';
import { describeHlsError, rewriteKeys } from '../js/hls-engine.js';
import { TsEngine } from '../js/ts-engine.js';
import { parseChannelList } from '../js/m3u.js';
import { cleanChannel, parseLibraryJSON, toJSON, toM3U } from '../js/library.js';
import { parseProxy } from '../js/proxy.js';
import { parseBoxAddress } from '../js/openwebif.js';
import { decompressGzip, fetchAllSavedEpgs, parseXmltv } from '../js/epg.js';

const id = 'a123456789'.repeat(4);
const ace = 'acestream://' + id;

test('AceStream valida el ID antes de contactar con el motor local', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ result: { version: '3.2' } }));
  for (const bad of [ace.slice(0, -1), ace + '0', ace + '?url=x', 'acestream://' + 'z'.repeat(40)]) {
    await assert.rejects(aceStreamUrl(bad), /40 caracteres/);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(await aceStreamUrl(ace.toUpperCase()), 'http://127.0.0.1:6878/ace/manifest.m3u8?content_id=' + id + '&transcode_ac3=1');
  assert.equal(await aceStreamUrl(ace, 'ts'), 'http://127.0.0.1:6878/ace/getstream?content_id=' + id);
  const hls = await aceStreamUrl(ace);
  assert.equal(aceStreamId(hls), id);
  assert.equal(detectType(hls), 'hls');
  assert.equal(aceStreamId(hls.replace('127.0.0.1', 'example.org')), '');
  assert.equal(aceStreamId(hls.replace(id, 'mal')), '');
  assert.equal(fetch.mock.calls[0].arguments[0], 'http://127.0.0.1:6878/webui/api/service?method=get_version');
  fetch.mock.mockImplementation(async () => Response.json({ error: 'offline' }));
  await assert.rejects(aceStreamUrl(ace), /Ace Stream Engine/);
});

test('Sin mensajería nativa, AceStream explica cómo recargar la extensión', async (t) => {
  globalThis.chrome = { runtime: {} };
  t.after(() => { delete globalThis.chrome; });
  await assert.rejects(convertAceStream(id), /chrome:\/\/extensions/);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ result: { version: '3.2' } }));
  assert.deepEqual(await checkAceStream(), { version: '3.2', installed: true, ffmpeg: undefined });
});

test('El diagnóstico reconoce el motor detenido sin desconectar la reproducción', async (t) => {
  const ports = [];
  globalThis.chrome = { runtime: { connectNative() {
    const port = {
      disconnect: t.mock.fn(), postMessage: t.mock.fn(),
      onDisconnect: { addListener() {} },
      onMessage: { addListener(fn) {
        fn({ port: 1234, path: '/' + 'a'.repeat(36) + '/', installed: true, ffmpeg: true });
      } }
    };
    ports.push(port);
    return port;
  } } };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  await convertAceStream(id);
  assert.deepEqual(await checkAceStream(), { version: '', installed: true, ffmpeg: true });
  assert.equal(ports[0].disconnect.mock.callCount(), 0);
  assert.equal(ports[1].disconnect.mock.callCount(), 1);
  stopConverter();
  assert.equal(ports[0].postMessage.mock.calls[0].arguments[0], 'stop');
});

test('Un cierre tardío del auxiliar anterior no corta el canal nuevo', async (t) => {
  const ports = [];
  globalThis.chrome = { runtime: { connectNative() {
    const port = {
      disconnect: t.mock.fn(), postMessage: t.mock.fn(),
      onDisconnect: { addListener(fn) { port.closed = fn; } },
      onMessage: { addListener(fn) { fn({ port: 1234, path: '/' + 'b'.repeat(36) + '/' }); } }
    };
    ports.push(port);
    return port;
  } } };
  t.after(() => { delete globalThis.chrome; });
  await convertAceStream(id);
  ports[0].postMessage.mock.mockImplementation(() => { throw new Error('disconnected'); });
  stopConverter();
  await convertAceStream(id);
  ports[0].closed();
  stopConverter();
  assert.equal(ports[0].disconnect.mock.callCount(), 0);
  assert.equal(ports[1].postMessage.mock.callCount(), 1);
});

test('MPEG-TS detecta el cierre de AceStream una sola vez e ignora eventos de canales anteriores', async (t) => {
  const events = {};
  globalThis.mpegts = {
    Events: { ERROR: 'error', LOADING_COMPLETE: 'end', MEDIA_INFO: 'info' },
    createPlayer: () => ({
      on(name, fn) { events[name] = fn; }, attachMediaElement() {}, load() {}, play() {}
    })
  };
  t.after(() => { delete globalThis.mpegts; });
  const onError = t.mock.fn();
  const engine = new TsEngine({}, { onError });
  const source = { url: 'http://localhost/live' };
  await engine.load(source, { ace: true });
  const previous = { ...events };
  previous.end();
  previous.error('NetworkError', 'UnrecoverableEarlyEof');
  assert.equal(onError.mock.callCount(), 1);
  assert.equal(onError.mock.calls[0].arguments[1], 'NetworkError');
  await engine.load(source);
  previous.end();
  assert.equal(engine.failed, false);
  events.error('NetworkError', 'Exception', { code: 403 });
  assert.equal(onError.mock.calls[1].arguments[2], 403);
});

test('El búfer TS espera vídeo continuo, respeta el arranque manual y se cancela al cambiar de canal', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let end = 4;
  const video = Object.assign(new EventTarget(), {
    autoplay: true, paused: true, currentTime: 0,
    buffered: { length: 2, start: () => 1, end: i => i ? 30 : end }
  });
  const play = t.mock.fn();
  const createPlayer = t.mock.fn(() => ({ on() {}, attachMediaElement() {}, load() {}, play }));
  globalThis.mpegts = { Events: {}, createPlayer };
  t.after(() => { delete globalThis.mpegts; });
  const engine = new TsEngine(video, {});
  const source = { url: 'http://localhost/live' };
  const progress = [];
  await engine.load(source, { bufferSeconds: 5, onBuffer: n => progress.push(n) });
  assert.equal(video.autoplay, false);
  assert.equal(createPlayer.mock.calls[0].arguments[1].liveBufferLatencyChasing, false);
  t.mock.timers.tick(500);
  assert.deepEqual(progress, [3]);
  assert.equal(play.mock.callCount(), 0);
  end = 6;
  t.mock.timers.tick(500);
  assert.equal(play.mock.callCount(), 1);
  await engine.load(source, { bufferSeconds: 5 });
  video.dispatchEvent(new Event('play'));
  t.mock.timers.tick(500);
  assert.equal(play.mock.callCount(), 1);
  await engine.load(source, { bufferSeconds: 5 });
  await engine.load(source);
  t.mock.timers.tick(500);
  assert.equal(video.autoplay, true);
  assert.equal(play.mock.callCount(), 2);
  assert.equal(createPlayer.mock.calls.at(-1).arguments[1].liveBufferLatencyChasing, true);
});

test('HLS conserva el estado HTTP sin mostrar el cuerpo de la respuesta ni atribuir todo fallo a una clave', () => {
  const issue = describeHlsError({ details: 'keyLoadError', response: { code: 403, text: 'secreto' } });
  assert.match(issue.title, /403/);
  assert.doesNotMatch(issue.text, /secreto/);
  assert.doesNotMatch(describeHlsError({ details: 'bufferAppendError' }).text, /clave/);
});

test('HLS identifica FairPlay por petición y conserva el fin del cifrado', () => {
  const response = { ipKeyKind: 'fairplay', ipKeyError: 'HTTP 403' };
  const issue = describeHlsError({ details: 'keyLoadError', response });
  assert.match(issue.text, /FairPlay/);
  assert.match(issue.text, /HTTP 403/);
  assert.doesNotMatch(describeHlsError({ details: 'keyLoadError' }).text, /FairPlay|403/);
  const manifest = '#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXT-X-KEY:METHOD=NONE';
  assert.equal(rewriteKeys(manifest), manifest);
});

test('La guía reintenta un corte de red una vez y no reintenta un rechazo HTTP', async (t) => {
  globalThis.chrome = { storage: { local: {
    get: async () => ({ customEpgUrl: 'https://example.org/guide.xml' }), set: async () => {}
  } } };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(console, 'warn', () => {});
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Failed to fetch'); });
  assert.equal((await fetchAllSavedEpgs()).updateFailed, true);
  assert.equal(fetch.mock.callCount(), 2);
  fetch.mock.mockImplementation(async () => new Response(null, { status: 403 }));
  assert.equal((await fetchAllSavedEpgs()).updateFailed, true);
  assert.equal(fetch.mock.callCount(), 3);
});

async function startHelper(t, args = []) {
  const helper = fileURLToPath(new URL('../native/acestream.mjs', import.meta.url));
  const child = spawn(process.execPath, [...args, helper], { windowsHide: true, timeout: 6000 });
  t.after(() => child.kill());
  const exit = once(child, 'exit');
  let bytes = Buffer.alloc(0);
  for await (const chunk of child.stdout) {
    bytes = Buffer.concat([bytes, chunk]);
    if (bytes.length >= 4 && bytes.length >= 4 + bytes.readUInt32LE()) break;
  }
  assert.equal(bytes.readUInt32LE(), bytes.length - 4);
  const { port, path, ffmpeg, installed } = JSON.parse(bytes.subarray(4));
  assert.equal(ffmpeg, false);
  assert.equal(typeof installed, 'boolean');
  assert.match(path, /^\/[0-9a-f-]{36}\/$/);
  const base = 'http://127.0.0.1:' + port;
  return { child, exit, base, path };
}

test('El auxiliar anuncia un puerto temporal, rechaza enlaces arbitrarios y se cierra con Chrome', async (t) => {
  const { child, exit, base, path } = await startHelper(t);
  assert.equal((await fetch(base + '/' + id)).status, 404);
  assert.equal((await fetch(base + path + id + '?url=x')).status, 404);
  child.stdin.end();
  assert.equal((await exit)[0], 0);
});

test('AceStream abre otra sesión ante cabeceras inválidas y rechaza redirecciones externas', async t => {
  const mock = `
    let first = true;
    globalThis.fetch = async url => {
      console.error(url.searchParams.get('pid'));
      if (first) { first = false; throw new TypeError('Invalid header token'); }
      return Response.redirect('https://example.org/');
    };
  `;
  const { child, exit, base, path } = await startHelper(t, ['--import', 'data:text/javascript,' + encodeURIComponent(mock)]);
  let log = '';
  child.stderr.on('data', data => { log += data; });
  assert.equal((await fetch(base + path + id)).status, 502);
  assert.equal((await exit)[0], 0);
  const sessions = log.trim().split(/\s+/);
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0], sessions[1]);
});

test('Las listas de ejemplo y AceStream conservan EPG, DRM, proxy, tipo y catch-up al exportar', async () => {
  const sample = await readFile(new URL('../sample/ejemplos.m3u', import.meta.url), 'utf8');
  const list = parseChannelList(sample + '\n#EXTINF:-1 group-title="A, B",Directo\n' + ace, 'https://example.org/lista.m3u');
  assert.equal(list.epg, 'https://example.org/guia.xml.gz');
  assert.equal(list.channels.length, 11);
  assert.equal(list.channels.at(-1).group, 'A, B');
  assert.equal(list.channels.at(-1).url, ace);
  assert.equal(list.channels[4].drm.system, 'clearkey');
  assert.equal(list.channels[7].drm.system, 'widevine');
  assert.equal(list.channels[1].catchup.days, 3);
  assert.equal(list.channels[9].proxy.url, 'socks5://127.0.0.1:1080');
  list.channels.push({ url: 'https://example.org/video', type: 'ts', headers: { Referer: 'https://example.org/' } });
  for (const copy of [parseChannelList(toM3U(list)), parseLibraryJSON(toJSON(list))]) {
    assert.equal(copy.epg, list.epg);
    assert.deepEqual(copy.channels.map(cleanChannel), list.channels.map(cleanChannel));
  }
});

test('Rechaza respuestas inválidas sin confundirlas con canales', () => {
  for (const text of ['', '#EXTM3U', 'Forbidden', '<html>error</html>', '#EXTM3U\n#EXT-X-TARGETDURATION:4\n1.ts']) {
    assert.throws(() => parseChannelList(text, 'https://example.org/list'));
  }
  assert.throws(() => parseLibraryJSON('[{"url":"  "}]'), /no contiene canales/);
  assert.throws(() => parseLibraryJSON('{mal'), /entrada válida/);
  assert.equal(parseLibraryJSON('#EXTM3U'), null);
});

test('Reconoce los formatos y tolera escapes incorrectos en una URL', () => {
  for (const [url, type] of [[ace, 'acestream'], ['x.mpd', 'dash'], ['x.m3u8', 'hls'], ['x.ism/Manifest', 'mss'],
    ['x.mp4', 'progressive'], ['x.ts', 'ts'], ['http://box/file?file=%ZZ', 'auto'],
    ['http://localhost:6878/ace/getstream?id=' + id, 'ts']]) {
    assert.equal(detectType(url), type);
  }
  assert.equal(detectType('x.ts', 'dash'), 'dash');
  const bouquet = '#SERVICE 4097:0:1:0:0:0:0:0:0:0:' + encodeURIComponent(ace);
  assert.equal(parseChannelList(bouquet).channels[0].url, ace);
  assert.equal(parseBoxAddress('[::1]:8080').host, '::1');
});

test('Solo la guía de ejemplo incluida se ajusta al día actual', async () => {
  const file = new URL('../sample/guia.xml.gz', import.meta.url);
  const data = await readFile(file);
  const xml = await decompressGzip(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  const original = parseXmltv(xml, 'https://example.org/sample/guia.xml.gz');
  assert.equal(original.programs.get('bbb-hls')[0].start, Date.UTC(2026, 10, 7));
  const guide = parseXmltv(xml, file.href);
  const now = Date.now();
  assert.ok(guide.programs.get('angel-dash').some(p => p.start <= now && p.stop > now));
});

test('El proxy conserva el puerto explícito y descarta puertos inválidos', () => {
  assert.equal(parseProxy('socks5://localhost:80').port, 80);
  assert.equal(parseProxy('https://localhost').port, 443);
  assert.throws(() => parseProxy('http://localhost:0'));
});

test('Un fallo de escritura no impide reintentar el guardado del texto M3U', async (t) => {
  const writes = [];
  globalThis.chrome = { storage: { local: { set: async (data) => {
    writes.push(data);
    if (writes.length === 1) throw new Error('storage');
  } } } };
  t.after(() => { delete globalThis.chrome; });
  const { savePlaylists } = await import('../js/storage.js');
  const list = [{ id: 'one', source: 'text', text: ace }];
  await assert.rejects(savePlaylists(list), /storage/);
  await savePlaylists(list);
  await savePlaylists(list);
  assert.equal(writes[1]['pltext:one'], ace);
  assert.equal(writes[2]['pltext:one'], undefined);
  assert.equal(writes[2].playlists[0].text, undefined);
});
