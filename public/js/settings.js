import { showBackups } from './backups.js';
import { getState, refresh } from './main.js';
import { $, call, showError, toast } from './ui.js';

const dialog = $('#settings');
const settingsForm = $('#settings-form');
const passwordForm = $('#password-form');

export function openSettings() {
  const { settings, passwordFromEnv, version, encoder } = getState();
  for (const [key, value] of Object.entries(settings)) settingsForm.elements[key].value = value;
  passwordForm.reset();
  $('#password-env').hidden = !passwordFromEnv;
  $('.fields', passwordForm).hidden = passwordFromEnv;
  $('[value=save]', passwordForm).hidden = passwordFromEnv;
  $('#about').textContent = `Version ${version}. Video is encoded with ${encoder.label}.`;
  showError(settingsForm, '');
  showError(passwordForm, '');
  showBackups();
  dialog.showModal();
}

settingsForm.onsubmit = event => save(event, async () => {
  await call('PUT', 'settings', Object.fromEntries(new FormData(settingsForm)));
  toast('Saved. Recorders need the new login if you changed it.');
  refresh();
});

passwordForm.onsubmit = event => save(event, async ({ current, next }) => {
  await call('POST', 'password', { current: current.value, next: next.value });
  toast('Password changed. Other devices are signed out.');
});

async function save(event, task) {
  event.preventDefault();
  const form = event.target;
  showError(form, '');
  try {
    await task(form.elements);
    dialog.close();
  } catch (err) {
    showError(form, err.message);
  }
}

$('#sign-out').onclick = async () => {
  await call('POST', 'logout', {});
  location.reload();
};
