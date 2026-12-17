// Ace Stream Engine se encarga de la conexión P2P. Solo le pasamos el ID.
import { t } from './i18n.js';

const ENGINE = 'http://127.0.0.1:6878';

export const isAceStream = (url) => /^acestream:/i.test(url);

export function aceStreamId(url) {
  // El enlace HTTP del motor también puede necesitar la conversión con FFmpeg.
  if (/^http:\/\/(?:127\.0\.0\.1|localhost):6878\/ace\/(?:manifest\.m3u8|getstream)\?/i.test(url)) {
    const params = new URL(url).searchParams;
    const id = params.get('content_id') || params.get('id') || '';
    return /^[a-f0-9]{40}$/i.test(id) ? id.toLowerCase() : '';
  }
  return /^acestream:\/\/([a-f0-9]{40})\/?$/i.exec(url)?.[1].toLowerCase() || '';
}

export function invalidAceStreamMessage() {
  return t('Usa acestream:// seguido de un ID de 40 caracteres hexadecimales.');
}

async function engineVersion() {
  try {
    const res = await fetch(ENGINE + '/webui/api/service?method=get_version', {
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(4000)
    });
    const version = res.ok && (await res.json()).result?.version;
    return typeof version === 'string' ? version : '';
  } catch {
    return '';
  }
}

export async function checkAceStream() {
  const [version, host] = await Promise.all([engineVersion(), connectConverter(true).catch(() => null)]);
  return { version, installed: !!version || !!host?.installed, ffmpeg: host?.ffmpeg };
}

export async function aceStreamUrl(url, type = 'hls') {
  const id = aceStreamId(url);
  if (!id) throw new Error(invalidAceStreamMessage());
  if (!await engineVersion()) {
    throw new Error(t('No se pudo conectar con Ace Stream Engine. Inícialo en este equipo (127.0.0.1:6878) y pulsa «Reintentar».'));
  }
  if (type === 'ts') return ENGINE + '/ace/getstream?content_id=' + id;
  // Chrome no admite AC-3 en muchos equipos. El motor puede convertirlo a AAC.
  return ENGINE + '/ace/manifest.m3u8?content_id=' + id + '&transcode_ac3=1';
}

let converter;

export function stopConverter() {
  const port = converter;
  converter = null;
  // El proceso puede haber terminado antes de que Chrome entregue onDisconnect.
  try { port?.postMessage('stop'); } catch { /* ya desconectado */ }
}

export async function convertAceStream(id) {
  const { port, path } = await connectConverter(false);
  return `http://127.0.0.1:${port}${path}${id}`;
}

// La comprobación tiene su propio puerto para no cortar el canal en reproducción.
function connectConverter(probe) {
  return new Promise((resolve, reject) => {
    if (typeof globalThis.chrome?.runtime?.connectNative !== 'function') {
      throw new Error(t('Chrome no puede iniciar FFmpeg. Abre chrome://extensions, recarga IP Player y vuelve a abrir el reproductor.'));
    }
    const port = chrome.runtime.connectNative('org.ipplayer.acestream');
    if (!probe) converter = port;
    const fail = (disconnected = false) => {
      if (converter === port) converter = null;
      if (!disconnected) port.disconnect();
      reject(new Error(t('{name} no está disponible.', { name: 'IP Player · FFmpeg' })));
    };
    const timer = setTimeout(fail, 5000);
    let ready = false;
    port.onDisconnect.addListener(() => {
      clearTimeout(timer);
      const error = chrome.runtime.lastError;
      if (!ready) {
        if (error && converter === port) console.warn('FFmpeg:', error.message);
        return fail(true);
      }
      // Tras el arranque, mpegts.js detecta el cierre de la respuesta HTTP.
      if (converter === port) converter = null;
    });
    port.onMessage.addListener((message) => {
      clearTimeout(timer);
      const { port: number, path, ffmpeg } = message;
      if (!Number.isInteger(number) || number < 1 || number > 65535 || !/^\/[0-9a-f-]{36}\/$/.test(path)) return fail();
      if (probe) port.disconnect();
      else if (ffmpeg === false) return fail();
      ready = true;
      resolve(message);
    });
  });
}
