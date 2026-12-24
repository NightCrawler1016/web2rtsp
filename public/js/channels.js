import { getState } from './main.js';
import { channelOf } from './tv.js';
import { $, call, showError } from './ui.js';

const dialog = $('#channels');
const [tuner, choice] = dialog.querySelectorAll('form');
const show = $('button.primary', tuner);
let latest = 0; // the question whose answer still matters

/** Let the user choose a channel of their HDHomeRun instead of the `current` address. `use` gets the chosen one. */
export function chooseChannel(current, use) {
  // Most likely it is the HDHomeRun of this stream, or the one asked last, or that of another stream.
  const known = channelOf(current) ? current : !tuner.address.value && getState().streams.map(({ pages }) => pages[0].url).find(url => channelOf(url));
  if (known) tuner.address.value = new URL(known).hostname;
  forget();
  choice.onsubmit = () => use(JSON.parse(choice.channel.value));
  dialog.showModal();
  if (tuner.address.value) tuner.requestSubmit();
}

/** Without this, a late answer could replace a newer one, or take the focus from someone who types. */
function forget() {
  latest += 1;
  show.textContent = 'Show channels';
  choice.hidden = true;
  showError(tuner, '');
}

const label = ({ number, name, isHd, isSilent, isProtected }) => [
  `${number} ${name}`, isHd && 'HD', isSilent && 'ATSC 3.0, no sound', isProtected && 'copy-protected',
].filter(Boolean).join(' · ');

tuner.address.oninput = forget;
tuner.onsubmit = async event => {
  event.preventDefault();
  forget();
  const mine = latest;
  show.textContent = 'Looking…';
  const answer = await call('POST', 'channels', { address: tuner.address.value }).catch(err => err);
  if (mine !== latest) return;
  show.textContent = 'Show channels';
  if (answer instanceof Error) return showError(tuner, answer.message);
  choice.channel.replaceChildren(...answer.map(channel => {
    const option = new Option(label(channel), JSON.stringify(channel));
    option.disabled = channel.isProtected;
    return option;
  }));
  choice.hidden = false;
  choice.channel.focus();
};
