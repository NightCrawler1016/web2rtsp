import { getState, refresh } from './main.js';
import { $, attempt, call, h, openForm, toast } from './ui.js';

const section = $('#backups');
const confirm = $('#confirm-restore');
const file = $('input[type=file]', section);

const timeOf = savedAt => new Date(savedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const namesOf = streams => streams.map(({ name }) => name).join(', ');

/** Fill in the list. The folder can be on a slow share, so the rest of the page does not wait. */
export async function showBackups() {
  const note = $('#backup-folder');
  const list = $('ul', section);
  note.textContent = 'Looking for backups';
  list.replaceChildren();
  try {
    const { folder, keep, items } = await call('GET', 'backups');
    note.textContent = `Changes are also backed up by themselves within ten minutes, to ${folder}. The newest ${keep} are kept.`;
    list.replaceChildren(...items.map(backup => {
      const button = h('button', { type: 'button', onclick: () => ask(backup, { name: backup.name }) }, 'Restore');
      button.setAttribute('aria-label', `Restore the backup of ${timeOf(backup.savedAt)}`);
      return h('li', {}, h('span', {}, timeOf(backup.savedAt)), h('small', {}, namesOf(backup.streams)), button);
    }));
  } catch (err) {
    note.textContent = err.message;
  }
}

function ask({ savedAt, streams }, source) {
  const now = getState().streams;
  const lost = now.filter(({ id }) => !streams.some(stream => stream.id === id));
  $('h2', confirm).textContent = `Go back to ${timeOf(savedAt)}?`;
  $('#restore-has').textContent = `The backup has ${streams.length === 1 ? '1 stream' : `${streams.length} streams`}: ${namesOf(streams)}.`;
  $('#restore-deletes').hidden = !lost.length;
  $('#restore-deletes').textContent = `Not in it, so deleted together with their website sign-ins: ${namesOf(lost)}.`;
  $('#restore-undo').hidden = !now.length;
  openForm(confirm, async () => {
    const { savedAside } = await call('POST', 'restore', source);
    toast(savedAside ? `Restored. The backup folder has a problem, so the streams you had are saved in ${savedAside}` : 'Restored');
    $('#settings').close();
    refresh();
  });
}

$('#restore-file').onclick = () => file.click();
file.onchange = () => attempt(async () => {
  const text = await file.files[0].text();
  // Or choosing the same file again would do nothing.
  file.value = '';
  let backup;
  try {
    backup = JSON.parse(text);
  } catch { /* said below */ }
  if (!Array.isArray(backup?.streams)) throw new Error('That file is not a web2rtsp backup');
  ask(backup, { backup });
});

$('#backup-now').onclick = () => attempt(async () => {
  const { isNew } = await call('POST', 'backups', {});
  toast(isNew ? 'Backed up' : 'There is nothing new to back up');
  await showBackups();
});
