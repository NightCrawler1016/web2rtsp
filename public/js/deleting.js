import { getState, refresh } from './main.js';
import { $, call, h, openForm, toast } from './ui.js';

const several = $('#delete-several');
const choices = $('fieldset', several);
const all = $('#delete-all');
const boxes = () => [...several.querySelectorAll('.choices input')];
const chosen = () => boxes().filter(box => box.checked).map(box => box.value);

export function deleteStream(stream) {
  const dialog = $('#confirm-delete');
  $('h2', dialog).textContent = `Delete "${stream.name}"?`;
  openForm(dialog, async () => {
    await call('DELETE', `streams/${stream.id}`);
    refresh();
  });
}

/** Choose from all streams. The one it was opened from is ticked already. */
export function deleteSeveral(stream) {
  $('.choices', several).replaceChildren(...getState().streams.map(({ id, name }) =>
    h('label', { className: 'check' }, h('input', { type: 'checkbox', value: id, checked: id === stream.id }), h('span', {}, name))));
  choices.disabled = false;
  openForm(several, async () => {
    const ids = chosen();
    choices.disabled = true;
    await call('POST', 'delete', { ids }).finally(() => { choices.disabled = false; });
    toast(ids.length === 1 ? '1 stream deleted' : `${ids.length} streams deleted`);
    refresh();
  });
  count();
}

function count() {
  const { length } = chosen();
  const button = $('button.danger', several);
  button.textContent = length === 1 ? 'Delete 1 stream' : `Delete ${length} streams`;
  button.disabled = !length;
  all.checked = length === boxes().length;
  all.indeterminate = length > 0 && !all.checked;
}

// In a form, Enter on a box presses the button. This one deletes, so it takes a press of its own.
several.addEventListener('keydown', event => {
  if (event.key === 'Enter' && event.target.type === 'checkbox') event.preventDefault();
});
several.addEventListener('change', event => {
  if (event.target === all) for (const box of boxes()) box.checked = all.checked;
  count();
});
