// Small helpers shared by every part of the page.
export const $ = (selector, root = document) => root.querySelector(selector);

/** Call the server. Throws an Error whose message can be shown to the user. */
export async function call(method, path, body) {
  const res = await fetch(`api/${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body && JSON.stringify(body),
  }).catch(() => { throw new Error('The server does not answer. Wait a moment and try again.'); });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== 'login') document.dispatchEvent(new Event('signed-out'));
  if (!res.ok) throw new Error(data.error ?? `The server answered with error ${res.status}`);
  return data;
}

// Not submit buttons, because Enter would press the first one of a form.
document.addEventListener('click', event => event.target.closest('[data-close]')?.closest('dialog').close());

let toastTimer;
export function toast(message) {
  const box = $('#toast');
  box.textContent = message;
  // Shown again each time, so it lands above a dialog that opened later.
  if (box.matches(':popover-open')) box.hidePopover();
  box.showPopover();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.hidePopover(), 4000);
}

/** Run something the user asked for, and say so when it fails. */
export async function attempt(task) {
  try {
    await task();
  } catch (err) {
    toast(err.message);
  }
}

/** Create an element: h('p', { className: 'note' }, 'text', child) */
export function h(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/**
 * Open a dialog holding a form. `save` runs when the user confirms, and a
 * failure is shown inside the dialog, which then stays open.
 */
export function openForm(dialog, save) {
  const form = $('form', dialog);
  showError(form, '');
  // The user can close a dialog that is still saving, and open it again for something else.
  form.release?.();
  const submit = async event => {
    event.preventDefault();
    const button = event.submitter ?? $('button.primary, button.danger', form);
    const label = button.textContent;
    const isOpen = () => dialog.open && form.onsubmit === submit;
    form.release = () => {
      button.disabled = false;
      button.textContent = label;
    };
    button.disabled = true;
    button.textContent = button.dataset.busy ?? label;
    showError(form, '');
    try {
      await save(form);
      if (isOpen()) dialog.close();
    } catch (err) {
      if (isOpen()) showError(form, err.message);
      else toast(err.message);
    } finally {
      if (form.onsubmit === submit) form.release();
    }
  };
  form.onsubmit = submit;
  dialog.showModal();
}

export function showError(form, message) {
  const box = $('.error', form);
  if (!box) return message && toast(message);
  box.textContent = message;
  if (message) box.scrollIntoView({ block: 'nearest' });
}

/** A value with a Copy button. */
export function copyRow(label, value) {
  const code = h('code', {}, value);
  const button = h('button', { type: 'button' }, 'Copy');
  button.setAttribute('aria-label', `Copy ${label}`);
  button.onclick = () => {
    // The Clipboard API only exists on https pages, and this one is normally http.
    getSelection().selectAllChildren(code);
    toast(document.execCommand('copy') ? `${label} copied` : 'Press Ctrl+C to copy');
  };
  return h('div', { className: 'copy' }, h('span', {}, label), code, button);
}
