import { $, h } from './ui.js';

const KINDS = { a: 'Link', button: 'Button', iframe: 'Embedded page', input: 'Field', label: 'Option', summary: 'Section' };

function nameOf({ what, on }) {
  const [, tag, name] = /^(\S*) ?(.*)$/.exec(what);
  const kind = on == null ? KINDS[tag] ?? (name ? '' : 'A place on the page') : 'Switch';
  return `${kind} ${name && `“${name}”`}`.trim();
}

/**
 * Clicks with a picture of the page at that moment, a mark where it was, and a box to choose
 * whether to keep it. Those from an older version or a backup have no picture, only the mark.
 */
export function clickList(clicks, { width, height, pages }) {
  return h('ol', { className: 'clicks' }, ...clicks.map((click, index) => {
    const { shot, picture, page = 0 } = click;
    const mark = h('i');
    mark.style.left = `${click.x / width * 100}%`;
    mark.style.top = `${click.y / height * 100}%`;
    const view = h('span', { className: 'shot' }, mark);
    view.style.aspectRatio = `${width} / ${height}`;
    const src = shot ?? (picture && `api/clicks/${picture}`);
    const none = h('small', {}, 'There is no picture of this click');
    view.prepend(src ? h('img', { src, alt: '', onerror: event => event.target.replaceWith(none) }) : none);
    const where = pages.length > 1 && h('small', {}, `Page ${page + 1}`);
    return h('li', {}, h('label', {}, view, h('input', { type: 'checkbox', checked: true }), h('span', {}, `${index + 1}. ${nameOf(click)}`), where || ''));
  }));
}

/** Which clicks of a list are ticked, in order. */
export const keptOf = list => [...list.children].map(item => $('input', item).checked);
