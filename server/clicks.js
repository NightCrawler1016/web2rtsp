// Which of the user's clicks are worth repeating on a fresh page.

/**
 * Whether a click was on something with a name, which can be recognised wherever a map was
 * moved to. Not the zoom buttons of a map, since the new position has that in it already.
 */
export const isControl = ({ what }) => / |^(button|a|input)$/.test(what) && !/zoom| [+−-]$/i.test(what);

/**
 * Whether a click only cleared the way: it put a message away, signed in, or started a player.
 * Many sites ask only once, and many players also start by themselves.
 */
export const isPreparation = ({ what, on }) => (on == null && /^input\b/.test(what)) || [
  /^\S+ (x|×|✕|✖|ok|okay)(?!\w)/i, // only at the start, because places are called "Springfield, OK"
  / (got it|close|dismiss|hide|skip|no,? thanks|not now|later|cancel|deny|understand|accept|agree|allow|reject|decline|continue)(?!\w)/i,
  / (sign in|log ?in|remember me|stay signed in|keep me|play|pause|mute|unmute)(?!\w)/i,
].some(pattern => pattern.test(what));

/** Whether the page may do fine without a click. Messages are often in a frame, or have a button without a name. */
export const isOptional = click => /^(button|iframe)$/.test(click.what) || isPreparation(click);

export const sameStart = (a, b) => JSON.stringify([a?.url, a?.clicks]) === JSON.stringify([b?.url, b?.clicks]);

/**
 * How to get from a fresh page to where the user got it. `url` is the address at the time of
 * a click, and `from` the one before the user dragged or scrolled on the way to it. When these
 * differ, a map was moved and its new position is in the address, so the page starts from
 * there. Earlier clicks then hit something else, except those that only cleared the way and
 * those on buttons that did not move the map themselves. A message that covers the page may
 * have been put away by such a button too, and is then closed with its own close button.
 */
export function stepsFrom(start, clicks) {
  const first = clicks.findLastIndex(({ from, url }) => from !== url);
  return {
    url: clicks[first]?.url ?? start,
    clicks: clicks.flatMap((click, i) => {
      if (i >= first || isOptional(click) || (isControl(click) && clicks[i + 1].from === click.url)) return click;
      if (!click.closer || clicks[i + 1].closer) return [];
      const { x, y, what, on, scroll } = click.closer;
      return { ...click, x, y, what, on, scroll };
    }),
  };
}
