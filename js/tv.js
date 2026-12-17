import { t } from './i18n.js';

// El navegador gestiona el receptor y la reproducción del mismo <video>.
export function bindTv(video, controls, syncMini) {
  const app = document.getElementById('app');
  const dialog = document.getElementById('tvDialog');
  const prompt = document.getElementById('tvPrompt');
  const status = document.getElementById('tvStatus');
  const only = document.getElementById('tvOnly');
  const exit = document.getElementById('exitTv');
  const remote = video.remote;
  let available;

  function update() {
    const connected = remote?.state === 'connected';
    const connecting = remote?.state === 'connecting';
    app.dataset.remote = remote?.state || 'disconnected';
    prompt.hidden = !remote?.prompt || video.disableRemotePlayback;
    prompt.disabled = connecting;
    prompt.textContent = t(connected ? 'Gestionar envío' : 'Elegir dispositivo');
    status.textContent = t(connected ? 'Reproduciendo en la TV' : connecting ? 'Conectando…'
      : prompt.hidden ? 'El envío directo no está disponible. Comparte esta pestaña desde Chrome.'
      : available === false ? 'No se encontró ninguna TV. Comprueba la red Wi-Fi y que Google Cast esté activo.'
      : 'Conecta el ordenador y una TV con Google Cast a la misma red Wi-Fi.');
    only.querySelector('span').textContent = t(app.dataset.tv ? 'Salir de solo vídeo' : 'Solo vídeo');
  }

  for (const event of ['connecting', 'connect', 'disconnect']) remote?.addEventListener(event, update);
  remote?.addEventListener('connect', () => dialog.close());
  for (const button of document.querySelectorAll('[data-tv-open]')) {
    button.addEventListener('click', () => {
      controls.closeMenu();
      available = undefined;
      update();
      dialog.showModal();
      if (!remote?.watchAvailability || prompt.hidden) return;
      const watch = remote.watchAvailability(found => {
        available = found;
        if (!prompt.disabled) update();
      });
      watch.catch(() => {}); // Algunos navegadores solo ofrecen el selector.
      dialog.addEventListener('close', () => {
        watch.then(id => remote.cancelWatchAvailability(id)).catch(() => {});
      }, { once: true });
    });
  }
  prompt.addEventListener('click', async () => {
    prompt.disabled = true;
    try {
      await remote.prompt();
      update();
    } catch (err) {
      update();
      if (err.name === 'NotFoundError') {
        status.textContent = t('No se encontró ninguna TV. Comprueba la red Wi-Fi y que Google Cast esté activo.');
      } else if (err.name !== 'NotAllowedError' && err.name !== 'AbortError') {
        status.textContent = t('El envío directo no está disponible. Comparte esta pestaña desde Chrome.');
      }
    }
  });

  function videoOnly(on) {
    if (dialog.open) dialog.close();
    app.dataset.tv = on ? '1' : '';
    exit.hidden = !on;
    syncMini();
    controls.wake();
  }
  only.addEventListener('click', () => videoOnly(!app.dataset.tv));
  exit.addEventListener('click', () => videoOnly(false));
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && app.dataset.tv && !document.fullscreenElement && !document.querySelector('dialog[open]')) {
      videoOnly(false);
    }
  });
  return () => {
    dialog.close();
    if (app.dataset.tv) videoOnly(false);
  };
}
