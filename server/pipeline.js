import { autoBitrate, videoArgs } from './encoder.js';
import { feedInputs } from './feeds.js';
import { PULSE_ENV } from './audio.js';
import { hideAddresses } from './log.js';
import { start, stop } from './process.js';

const BASE = ['-hide_banner', '-loglevel', 'warning', '-nostats', '-progress', 'pipe:1', '-stats_period', '1'];
const AUDIO = {
  // The one AAC format that UniFi Protect is known to play from other makers' cameras.
  aac: ['-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '64k'],
  // The only common codec Synology plays without an extra package.
  g711: ['-c:a', 'pcm_mulaw', '-ar', '8000', '-ac', '1'],
};
const SILENCE = ['-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono'];

// The short delay sends every bit of sound on its own. By default ffmpeg saves up
// to 0.7 seconds of it for one packet, and recorders then play it that much late.
const publish = url => ['-f', 'rtsp', '-rtsp_transport', 'tcp', '-muxdelay', '0.1', url];
const bitrateOf = cfg => cfg.bitrate || autoBitrate(cfg);

/** Record a virtual screen. */
export function captureArgs(cfg, session, encoder, url) {
  const audio = AUDIO[cfg.audio];
  // After a standstill the pictures it missed come all at once. Without this, all of them would be
  // converted and encoded, and gaps filled with copies, so a busy computer would get even more to do.
  const prepare = `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${0.25 / cfg.fps})'`;
  return [
    ...BASE, ...encoder.init,
    '-thread_queue_size', '64', '-f', 'x11grab', '-draw_mouse', '0',
    '-framerate', String(cfg.fps), '-video_size', `${cfg.width}x${cfg.height}`, '-i', `:${session.display}`,
    // -isync puts sound and picture on one clock. Without it ffmpeg believes the picture is
    // ahead by however much later the sound opened, and grabs only one picture per that time.
    ...(audio ? ['-isync', '0', '-thread_queue_size', '1024', '-f', 'pulse', '-i', session.speaker.source] : []),
    '-map', '0:v', ...videoArgs(encoder, { fps: cfg.fps, bitrate: bitrateOf(cfg), prepare }), '-fps_mode', 'vfr',
    ...(audio ? ['-map', '1:a', ...audio] : []),
    ...publish(url),
  ];
}

/** H.264 can be handed on untouched. Everything else has to be encoded, and so has TV, which is often interlaced. */
export const canCopy = (cfg, feed) => feed.codec === 'h264' && feed.type !== 'tv' && !cfg.reencode;

/** Pass a site's own feed on, untouched when possible. */
export function feedArgs(cfg, feed, encoder, url) {
  const audio = AUDIO[cfg.audio];
  const copy = canCopy(cfg, feed);
  const audioInput = feed.hasAudio && !feed.audioUrl ? `0:${feed.audioIndex}` : '1:a:0';
  const isTv = feed.type === 'tv';
  const { width: w, height: h, fps } = cfg;
  const prepare = [
    // One bit error can give a picture of a TV channel a time hours ahead, and the frame rate filter below
    // would fill all of them with copies. ffmpeg itself puts jumps of more than 10 seconds right.
    ...(['tv', 'hls'].includes(feed.type) ? ["select='isnan(prev_selected_t)+lt(abs(t-prev_selected_t),12)'"] : []),
    ...(isTv ? ['bwdif=send_frame:auto:interlaced'] : []),
    ...(feed.needsHdColors ? ['setparams=colorspace=bt709'] : []),
    // By the shape of the picture and not by its pixels, which are not square on many small TV channels.
    `fps=${fps}`, `scale='min(${w},${h}*dar)':'min(${h},${w}/dar)'`, 'setsar=1', `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`,
  ].join(',');
  return [
    ...BASE, ...(copy ? [] : encoder.init),
    ...feedInputs(audio ? feed : { ...feed, audioUrl: undefined }),
    // Recorders were promised a sound track, so a silent feed gets silence.
    ...(audio && !feed.hasAudio ? [...(isTv ? [] : ['-re']), ...SILENCE] : []),
    // Some recorders only find the picture settings when they come with every keyframe.
    '-map', `0:${feed.videoIndex}`, ...(copy ? ['-c:v', 'copy', '-bsf:v', 'h264_mp4toannexb'] : videoArgs(encoder, { fps, bitrate: bitrateOf(cfg), prepare })),
    // -shortest ends it when the picture ends. Sound from a second input would go on
    // forever, and the recorder would keep a frozen picture.
    ...(audio ? ['-map', audioInput, ...audio, '-shortest'] : []),
    // ffmpeg's clock runs while a channel is tuned in, and it would fill that time with copies of the first picture.
    ...(isTv ? ['-fps_mode', 'vfr'] : []),
    ...publish(url),
  ];
}

const BEHIND_MS = 15_000;

/**
 * Run ffmpeg until it ends, the signal aborts, or no new picture has come out
 * for a while. Always throws unless aborted, because a live stream never ends.
 *
 * `frozenSeconds` is how long the picture may stand still.
 * `cushionSeconds` is how far behind live a feed starts. Every hiccup at the
 * site uses some of it up. Once it is gone, video only arrives in bursts, and
 * starting over is the way to get it back.
 *
 * When the picture stood still, the error says in `stillFor` for how many milliseconds.
 */
export async function runFfmpeg(args, signal, onLive, { frozenSeconds = 30, cushionSeconds = Infinity } = {}) {
  let pictures = '';
  // Not Date.now(). When the clock of the computer is set, that would look like a standstill of all streams.
  let movedAt = performance.now();
  let liveAt = 0;
  let behindFrom = 0;
  let behindAt = -Infinity;
  let fault = '';
  const proc = start('ffmpeg', args, {
    env: PULSE_ENV,
    onStdout: chunk => {
      const count = /frame=\s*(\d+)/.exec(String(chunk))?.[1];
      const now = /out_time_us=(\d+)/.exec(String(chunk))?.[1];
      if (!now || count === pictures) return;
      pictures = count;
      movedAt = performance.now();
      if (!liveAt && Number(now) > 0) {
        liveAt = movedAt - Number(now) / 1000;
        onLive();
      }
      if (movedAt - liveAt - Number(now) / 1000 <= cushionSeconds * 1000) return;
      // Right after a standstill it is always behind, but ffmpeg makes up for that within seconds.
      if (movedAt - behindAt > BEHIND_MS) behindFrom = movedAt;
      behindAt = movedAt;
      if (movedAt - behindFrom > BEHIND_MS) end('The feed fell behind');
    },
  });
  const halt = () => stop(proc);
  const end = reason => {
    fault = reason;
    halt();
  };
  signal.addEventListener('abort', halt);
  // These get their times from the clock of the computer. After it was set forward by hours, ffmpeg
  // would fill all of them with copies, as fast as the processor can.
  const usesClock = args.includes('x11grab') || args.includes('-use_wallclock_as_timestamps');
  const clock = () => Date.now() - performance.now();
  const clockAtStart = clock();
  const watchdog = setInterval(() => {
    if (usesClock && Math.abs(clock() - clockAtStart) > 30_000) end('The clock of the computer was set');
    if (performance.now() - movedAt > frozenSeconds * 1000) end(`No new picture for ${frozenSeconds} seconds`);
  }, 2000);
  if (signal.aborted) halt();
  const { code, tail } = await proc.exited;
  clearInterval(watchdog);
  signal.removeEventListener('abort', halt);
  if (signal.aborted) return;
  // The site stopped accepting the address, which often has an end time in it. ffmpeg may go on
  // trying until the watchdog above ends it. Only the last lines count, the others can be hours old.
  if (/40[13] (Unauthorized|Forbidden)/.test(tail.split('\n').slice(-5).join())) {
    throw Object.assign(new Error('The site refused the address of the feed'), { refused: true });
  }
  if (fault) throw Object.assign(new Error(fault), { stillFor: performance.now() - movedAt });
  throw new Error(hideAddresses(`Video stopped (${code}): ${tail.split('\n').at(-1)}`));
}
