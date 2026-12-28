import { getStream } from './main.js';
import { $, attempt, call } from './ui.js';

const dialog = $('#preview');
const bar = $('#player');
let id = null;

export function openPreview(stream) {
  ({ id } = stream);
  $('h2', dialog).textContent = stream.name;
  const img = $('img', dialog);
  img.src = `api/streams/${id}/preview.mjpeg`;
  dialog.onclose = () => {
    id = null;
    // Without this the server would keep encoding the preview.
    img.removeAttribute('src');
  };
  showPlayer(stream.status.video);
  dialog.showModal();
}

/** Called whenever there is news about the streams. */
export const updatePreview = () => { if (id) showPlayer(getStream(id)?.status.video); };

const clock = seconds => {
  const [h, m, s] = [seconds / 3600, seconds / 60 % 60, seconds % 60].map(Math.floor);
  return [...(h ? [h, String(m).padStart(2, '0')] : [m]), String(s).padStart(2, '0')].join(':');
};

/** The buttons are for videos that have an end. A live camera has none. */
function showPlayer(video) {
  bar.hidden = !video;
  if (!video) return;
  const toggle = $('[data-toggle]', bar);
  toggle.dataset.video = video.isPaused ? 'play' : 'pause';
  toggle.textContent = video.isPaused ? 'Play' : 'Pause';
  $('span', bar).textContent = `${clock(video.time)} of ${clock(video.length)}`;
}

bar.addEventListener('click', event => {
  const action = event.target.closest('[data-video]')?.dataset.video;
  if (action) attempt(async () => showPlayer(await call('POST', `streams/${id}/video/${action}`, {})));
});
