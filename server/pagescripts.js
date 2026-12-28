// Functions that run inside the web page, through puppeteer's evaluate().
// Each one must be self-contained: nothing outside its own body exists there.

/** Handle cookie banners and "still watching?" prompts, and look active. Returns what was clicked. */
export function tidyPage({ banners, prompts, nudge, home }) {
  const roots = [document];
  for (let i = 0; i < roots.length && roots.length < 50; i += 1) {
    for (const el of roots[i].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  }
  const visible = el => {
    const box = el.getBoundingClientRect();
    return box.width > 4 && box.height > 4 && getComputedStyle(el).visibility !== 'hidden';
  };
  const buttons = roots
    .flatMap(root => [...root.querySelectorAll('button, a, [role=button], input[type=button], input[type=submit]')])
    .map(el => ({ el, label: (el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim() }))
    .filter(b => b.label && b.label.length < 45 && visible(b.el));
  // The nearest surrounding box small enough to be a banner or dialog, not the page.
  const surroundings = el => {
    let text = '';
    for (let node = el, depth = 0; node && depth < 9; depth += 1) {
      const next = node.innerText ?? '';
      if (next.length > 4000) break;
      text = next || text;
      node = node.parentElement ?? node.getRootNode().host;
    }
    return text;
  };
  const click = (pattern, context) => {
    const hit = buttons.find(b => pattern.test(b.label) && context.test(surroundings(b.el)));
    hit?.el.click();
    return hit?.label;
  };

  if (banners !== 'leave') {
    const cookies = /cookie|consent|privacy|gdpr/i;
    const decline = /^(no,? thanks|(i )?(reject|decline|refuse|deny|disagree)( (all|optional|non-essential))?( cookies)?|do not consent|(use |accept |allow )?(only )?(strictly )?(necessary|essential|required)( cookies)?( only)?|continue without (accepting|agreeing))$/i;
    const accept = /^((yes,? )?(i )?(accept|agree|allow|consent)( and (continue|close|proceed))?( (to )?all)?( (the )?cookies)?|got it!?|ok(ay)?|i understand)$/i;
    const clicked = (banners === 'decline' && click(decline, cookies)) || (home && click(accept, cookies));
    if (clicked) return `Cookie banner: clicked "${clicked}"`;
  }

  if (prompts) {
    const direct = /still (watching|there)|(continue|keep) watching|i['’]?m (still )?(here|watching)|resume (the )?(live|stream|video|playback|watching)|stay (signed|logged) in|(extend|continue) (my |your )?session/i;
    const clicked = click(direct, /./)
      || click(home ? /^(yes|ok(ay)?|continue|resume)\b/i : /^(yes|ok(ay)?)\b/i, /(are|were) you still|(still|continue) watching\?|session (is about to|will) (expire|end|time)|(video|stream) (was |has been )?(paused|stopped)/i);
    if (clicked) return `Still-watching prompt: clicked "${clicked}"`;
    // Some players print this over the video, without a button.
    const request = /^(click|tap|press)( here| anywhere)? to (continue|keep|resume) (watching|viewing|playing|the (live|video|stream))/i;
    const text = home && roots.flatMap(root => [...root.querySelectorAll('div, span, p')])
      .find(el => !el.children.length && request.test(el.textContent.trim()) && !el.closest('a, button, [role=button]') && visible(el));
    if (text) {
      text.click();
      return `Still-watching prompt: clicked "${text.textContent.trim().slice(0, 45)}"`;
    }
  }

  if (nudge) {
    // Sent to the document rather than the player, so idle timers reset without
    // the player popping up its control bar in the picture.
    const at = { bubbles: false, clientX: 1 + Math.random() * 5, clientY: 1 + Math.random() * 5 };
    for (const target of [document, window]) {
      for (const type of ['mousemove', 'pointermove']) target.dispatchEvent(new MouseEvent(type, at));
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
      target.dispatchEvent(new Event('scroll'));
    }
  }
  return null;
}

/** The video most likely to be the main one in this frame: playing first, then largest. */
export function findVideo() {
  const roots = [document];
  for (let i = 0; i < roots.length && roots.length < 50; i += 1) {
    for (const el of roots[i].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  }
  const score = v => {
    const box = v.getBoundingClientRect();
    return (v.matches(':popover-open') ? 1 : box.width * box.height) * (v.paused || v.readyState < 2 ? 0.001 : 1);
  };
  const videos = roots.flatMap(root => [...root.querySelectorAll('video')]).filter(v => {
    const box = v.getBoundingClientRect();
    return box.width >= 160 && box.height >= 90;
  });
  return videos.sort((a, b) => score(b) - score(a))[0] ?? null;
}

/** Press the big play button that many players show instead of starting by themselves. Returns whether there was one. */
export function pressPlay() {
  // Some sites name the whole player after its button, such as "vjs-big-play-centered".
  const button = [...document.querySelectorAll([
    '.vjs-big-play-button', '.jw-icon-display', '.jw-display-icon-container', '.ytp-large-play-button',
    '.plyr__control--overlaid', '.fp-play', '.mejs__overlay-button', '.play-wrapper', '.shaka-play-button',
    '[class*="bigplay" i]:not(:has(video))', '[class*="big-play" i]:not(:has(video))', '[id*="bigplay" i]:not(:has(video))',
    'button[aria-label="Play" i]', 'button[title="Play" i]', 'button[aria-label="Play video" i]',
  ].join(','))].find(el => el.click && el.getBoundingClientRect().width >= 5);
  button?.click();
  return Boolean(button);
}

/** Start a video directly, without its player. */
export function playVideo(video) {
  if (!video.paused || video.ended) return;
  video.play().catch(() => {
    video.muted = true;
    video.play().catch(() => {});
  });
}

/** What a video is doing, so the server can start one that is paused and spot a frozen one. */
export function videoState(video) {
  const box = video.getBoundingClientRect();
  // Some players only give the video its source on a click. Until then it can say it is playing.
  const useless = video.ended || video.networkState === HTMLMediaElement.NETWORK_EMPTY;
  // Some players give live videos a length of more than a hundred years, and YouTube one of some hours.
  const isLive = !(video.duration < 2 ** 32) || video.closest('#movie_player')?.getVideoData?.().isLive;
  return {
    paused: video.paused || useless, useless, time: video.currentTime, length: isLive ? 0 : video.duration,
    connected: video.isConnected, area: box.width * box.height,
  };
}

/**
 * Let a video do at its end what the user chose: 'loop' plays it again, 'stop' holds its last picture,
 * and 'site' leaves it alone. Returns whether it stands still on purpose, for that or because it is paused.
 */
export function keepVideo(video, ending, isPaused) {
  // YouTube's player starts a video again that was paused without it.
  const player = video.closest('#movie_player, #shorts-player');
  const pause = () => (player?.pauseVideo ? player.pauseVideo() : video.pause());
  const isAdvert = () => Boolean(video.closest('.ad-showing'));
  // A moment before the end, because there many sites go on to another video.
  const isOver = () => !isAdvert() && video.duration - video.currentTime < 1;
  if (ending !== 'site' && !video.web2rtspKept) {
    video.web2rtspKept = true;
    video.addEventListener('timeupdate', () => {
      if (ending === 'loop') video.loop = !isAdvert();
      else if (isOver() && !video.paused) pause();
    });
  }
  // It was over before anyone looked.
  if (ending === 'loop' && video.ended && !isAdvert()) video.play().catch(() => {});
  if (isPaused && !video.paused) pause();
  return video.paused && (isPaused || (ending === 'stop' && isOver()));
}

/** Do what a button for the video says. YouTube's player is asked where there is one, because it has to load the new place. */
export function steerVideo(video, action, isPaused) {
  const player = video.closest('#movie_player, #shorts-player');
  const { currentTime: now, duration } = video;
  const isOver = duration - now < 1;
  const to = { restart: 0, play: isOver ? 0 : now, back: now - 30, forward: now + 30 }[action] ?? now;
  if (to !== now) {
    const time = Math.max(0, Math.min(to, duration - 2));
    if (player?.seekTo) player.seekTo(time, true);
    else video.currentTime = time;
  }
  if (player?.playVideo) player[isPaused ? 'pauseVideo' : 'playVideo']();
  else if (isPaused) video.pause();
  else video.play().catch(() => {});
}

/** What YouTube shows in place of a video that it does not play. */
export function videoMessage() {
  return document.querySelector('.ytp-error-content')?.innerText.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * Make one element fill the whole picture. The popover "top layer" is used
 * because it ignores clipping, transforms and stacking in the page, and unlike
 * real full screen it needs no permission, so it also works in embedded players.
 * Done again and again, because players like to set their own size.
 */
export function fillFrame(el) {
  const before = JSON.stringify(el.getBoundingClientRect());
  let saved = JSON.parse(el.dataset.web2rtsp ?? 'null');
  if (!saved) {
    const color = getComputedStyle(el).color;
    let background = '#000';
    if (!/^(VIDEO|CANVAS|IMG|IFRAME)$/.test(el.tagName)) {
      for (let node = el; node; node = node.parentElement) {
        background = getComputedStyle(node).backgroundColor;
        if (!/^rgba\(.*, 0\)$|transparent/.test(background)) break;
        background = '#fff';
      }
    }
    saved = { style: el.getAttribute('style'), popover: el.getAttribute('popover'), controls: el.hasAttribute('controls'), background, color };
    el.dataset.web2rtsp = JSON.stringify(saved);
  }
  const style = {
    position: 'fixed', inset: '0', width: '100%', height: '100%', 'max-width': 'none', 'max-height': 'none',
    'min-width': '0', 'min-height': '0', margin: '0', padding: '0', border: '0', 'border-radius': '0', transform: 'none',
    opacity: '1', visibility: 'visible', 'object-fit': 'contain', overflow: 'hidden', 'box-sizing': 'border-box',
    background: saved.background, color: saved.color,
  };
  for (const [name, value] of Object.entries(style)) el.style.setProperty(name, value, 'important');
  // A player that sets its own size replaces those. It cannot replace these, so the page never shows around it.
  const root = el.getRootNode();
  if (!root.web2rtspFill) {
    root.web2rtspFill = new CSSStyleSheet();
    root.web2rtspFill.replaceSync(`[data-web2rtsp] { ${Object.entries(style).map(([name, value]) => `${name}: ${value} !important`).join('; ')} }`);
    root.adoptedStyleSheets.push(root.web2rtspFill);
  }
  el.removeAttribute('controls');
  if (!el.matches(':popover-open')) {
    el.setAttribute('popover', 'manual');
    el.showPopover();
  }
  // Maps and canvas players only redraw at the new size when told about it.
  if (JSON.stringify(el.getBoundingClientRect()) !== before) window.dispatchEvent(new Event('resize'));
}

/** Undo fillFrame everywhere in this frame. */
export function unfillFrame() {
  const roots = [document];
  for (let i = 0; i < roots.length && roots.length < 50; i += 1) {
    for (const el of roots[i].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  }
  for (const el of roots.flatMap(root => [...root.querySelectorAll('[data-web2rtsp]')])) {
    const saved = JSON.parse(el.dataset.web2rtsp);
    if (el.matches(':popover-open')) el.hidePopover();
    for (const [name, value] of [['style', saved.style], ['popover', saved.popover]]) {
      if (value === null) el.removeAttribute(name);
      else el.setAttribute(name, value);
    }
    if (saved.controls) el.setAttribute('controls', '');
    delete el.dataset.web2rtsp;
  }
  window.dispatchEvent(new Event('resize'));
}

/**
 * What is at a point, in a few words such as "button Close", whether it is switched on if it
 * is a switch, and how far the page and a panel in it are scrolled there.
 */
export function describePoint(x, y) {
  let el = null;
  // Web components show themselves as one element, so look inside those.
  for (let next = document.elementFromPoint(x, y); next && next !== el; next = el.shadowRoot?.elementFromPoint(x, y)) el = next;
  let control = null;
  for (let node = el; node && !control; node = node.getRootNode().host) {
    control = node.closest('button, a, input, select, label, summary, [role=button], [role=link], [role=tab], [role=checkbox], [role=switch]');
  }
  // The text inside a frame's tag is only for browsers without frames.
  const isLeaf = el && !el.children.length && el.localName !== 'iframe';
  const name = control
    ? control.getAttribute('aria-label') || control.title || control.innerText || ''
    : (isLeaf && el.textContent) || '';
  // Times and viewers change all the time. Other numbers are often what tells one camera from the next.
  const label = name.replace(/\d+:\d+(:\d+)?( ?[ap]m)?|\d[\d.,]*k? ?(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|viewers?|watching)\b/gi, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const input = control?.control ?? control;
  const state = /^(checkbox|radio)$/.test(input?.type) ? input.checked
    : ['aria-checked', 'aria-pressed', 'aria-expanded'].map(name => control?.getAttribute(name)).find(Boolean);
  let panel = el;
  while (panel && (panel === document.scrollingElement || !panel.scrollTop)) panel = panel.parentElement ?? panel.getRootNode().host;
  return {
    what: `${(control ?? el)?.localName.replace(/^frame$/, 'iframe') ?? ''} ${label}`.trim(),
    on: state === undefined ? null : String(state) === 'true',
    scroll: [window.scrollX, window.scrollY, panel?.scrollTop ?? 0],
  };
}

/** Scroll the page, and the panel under a point, to where they were. Safe to repeat while a list still grows. */
export function scrollPlace({ x, y, scroll: [left, top, panelTop] }) {
  window.scrollTo({ left, top, behavior: 'instant' });
  if (!panelTop) return;
  for (let node = document.elementFromPoint(x, y); node; node = node.parentElement) {
    // Script can also scroll a box that only cuts off its picture or title a little.
    const isCut = getComputedStyle(node).overflowY === 'hidden' && node.scrollHeight - node.clientHeight < panelTop - 1;
    if (isCut || node === document.scrollingElement) continue;
    node.scrollTo({ top: panelTop, behavior: 'instant' });
    if (node.scrollTop) return;
  }
}

/**
 * Tell the server about every click, so it can do the same when the page loads again, and
 * with null about the start of dragging and scrolling, which it cannot repeat.
 */
export function reportClicks(describe) {
  const isTop = window === window.top;
  let down = null;
  // The close button of a message that covers the page.
  const findCloser = () => {
    const message = [...document.querySelectorAll('dialog:modal, [aria-modal=true]')].find(el => el.checkVisibility());
    for (const button of message?.querySelectorAll('button, [role=button]') ?? []) {
      const box = button.getBoundingClientRect();
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
      const place = describe(x, y);
      if (/^\S+ (close|dismiss|[x×✕✖])(?![\w-])/i.test(place.what)) return { x, y, ...place };
    }
    return null;
  };
  const listen = (type, react) => window.addEventListener(type, event => event.isTrusted && react(event), { capture: true, passive: true });
  listen('wheel', () => window.web2rtspClick(null));
  listen('pointerdown', ({ screenX, screenY, clientX, clientY }) => {
    // Looked up now, because a dialog may be gone by the time the click is complete.
    down = { x: screenX, y: screenY, dragged: false, ...describe(clientX, clientY), closer: isTop ? findCloser() : null };
  });
  listen('pointermove', ({ screenX, screenY, buttons }) => {
    if (!down || down.dragged || !buttons || Math.hypot(screenX - down.x, screenY - down.y) < 8) return;
    down.dragged = true;
    window.web2rtspClick(null);
  });
  listen('click', ({ detail }) => {
    const click = down;
    down = null;
    // The keyboard makes clicks too, without a place. The list of a select is not part of the page.
    // Playing the video and filling the picture is the server's own job, and a second click would pause it.
    if (!click || click.dragged || !detail || /^(video|select)\b|full.?screen/i.test(click.what)) return;
    // The browser fills its screen, so a place on the screen is the same place in the page, also from
    // inside a frame. Only the page around a frame knows its own scale.
    const scale = isTop ? devicePixelRatio : 1;
    window.web2rtspClick({ ...click, x: click.x / scale, y: click.y / scale, double: detail > 1, framed: !isTop });
  });
}

/** The element under a point, preferring a video, canvas or picture hidden beneath a control layer. */
export function elementAt(x, y) {
  const stack = document.elementsFromPoint(x, y);
  return stack.find(el => /^(VIDEO|CANVAS|IFRAME)$/.test(el.tagName)) ?? stack.find(el => el.tagName === 'IMG') ?? stack[0] ?? null;
}

/** A CSS selector that finds this element again after the page reloads. */
export function selectorFor(el) {
  const only = selector => document.querySelectorAll(selector).length === 1;
  const parts = [];
  for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
    // Ids with several digits are usually generated and change on every load.
    if (node.id && !/\d{3,}/.test(node.id) && only(`#${CSS.escape(node.id)}`)) {
      parts.unshift(`#${CSS.escape(node.id)}`);
      return parts.join(' > ');
    }
    const tag = CSS.escape(node.localName);
    if (node === el && only(tag)) return tag;
    const twins = [...(node.parentElement?.children ?? [])].filter(c => c.localName === node.localName);
    parts.unshift(twins.length > 1 ? `${tag}:nth-of-type(${twins.indexOf(node) + 1})` : tag);
  }
  return parts.join(' > ');
}
