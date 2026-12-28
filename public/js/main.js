import { showCards } from './cards.js';
import { openEditor } from './editor.js';
import { updatePreview } from './preview.js';
import { openSettings } from './settings.js';
import { $, call, showError } from './ui.js';

const POLL_MS = 2000;
let state = null;
let timer;

export const getState = () => state;
export const getStream = id => state.streams.find(stream => stream.id === id);

export async function refresh() {
  clearTimeout(timer);
  try {
    state = await call('GET', 'state');
    $('#offline').hidden = true;
    render();
  } catch {
    if ($('#dashboard').hidden) return;
    $('#offline').hidden = false;
  }
  timer = setTimeout(refresh, POLL_MS);
}

function render() {
  const { streams, settings, encoder, backupProblem } = state;
  const on = streams.filter(stream => stream.enabled);
  const live = on.filter(stream => stream.status.state === 'live');
  const problems = on.filter(stream => stream.status.state === 'retrying');
  $('#summary').textContent = [
    streams.length && `${live.length} of ${on.length} live`,
    problems.length && `${problems.length} with a problem`,
    `Encoding on ${encoder.label}`,
  ].filter(Boolean).join(' · ');
  $('#empty').hidden = streams.length > 0;
  $('#backup-problem').hidden = !backupProblem;
  $('#backup-problem').textContent = backupProblem;
  showCards(streams, settings.previews);
  updatePreview();
}

// ---- Signing in -----------------------------------------------------------

async function showGate() {
  clearTimeout(timer);
  const { signedIn, needsSetup } = await call('GET', 'session');
  if (signedIn) return showDashboard();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  $('#dashboard').hidden = true;
  $('#sign-in').hidden = false;
  $('#gate-repeat').hidden = !needsSetup;
  $('#gate-text').textContent = needsSetup
    ? 'Choose a password for this page. It protects your streams and any site you sign in to.'
    : 'Enter the password for this page.';
  const form = $('#sign-in form');
  form.password.autocomplete = needsSetup ? 'new-password' : 'current-password';
  form.repeat.required = needsSetup;
  form.password.focus();
  form.onsubmit = async event => {
    event.preventDefault();
    if (needsSetup && form.password.value !== form.repeat.value) return showError(form, 'The two passwords are different');
    try {
      await call('POST', needsSetup ? 'setup' : 'login', { password: form.password.value });
      form.reset();
      showError(form, '');
      showDashboard();
    } catch (err) {
      showError(form, err.message);
    }
  };
}

function showDashboard() {
  $('#sign-in').hidden = true;
  $('#dashboard').hidden = false;
  refresh();
}

document.addEventListener('signed-out', () => {
  if ($('#sign-in').hidden) showGate();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !$('#dashboard').hidden) refresh();
});
$('#add-stream').onclick = () => openEditor();
$('#open-settings').onclick = () => openSettings();
$('#restore-first').onclick = () => {
  openSettings();
  $('#backups').scrollIntoView();
};
$('#first-stream').onsubmit = async event => {
  event.preventDefault();
  const form = event.target;
  try {
    await call('POST', 'streams', { pages: [{ url: form.url.value }] });
    form.reset();
    refresh();
  } catch (err) {
    showError(form, err.message);
  }
};

showGate().catch(() => {
  $('#dashboard').hidden = false;
  $('#offline').hidden = false;
  setTimeout(() => location.reload(), 5000);
});
