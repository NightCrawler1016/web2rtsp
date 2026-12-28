import { isIPv4 } from 'node:net';
import { BadRequest } from './config.js';
import { inspectFeed } from './feeds.js';
import { sleep } from './process.js';

// Until a tuner is free again after someone let go of it. It may be the only one left.
const PAUSE_MS = 1000;

// What the tuner says in its X-HDHomeRun-Error header.
const REASONS = {
  801: 'The HDHomeRun does not know this channel. Edit the stream and choose a channel from the list again',
  803: 'The HDHomeRun is busy, probably because it is scanning for channels',
  804: 'This tuner of the HDHomeRun is in use',
  805: 'All tuners of the HDHomeRun are in use',
  806: 'The HDHomeRun could not tune to this channel',
  807: 'The HDHomeRun gets no video for this channel. The signal may be too weak, or the station is off the air',
  811: 'This channel is copy-protected',
};

/** Every channel an HDHomeRun has found, for the user to choose from. */
export async function listChannels(address) {
  const host = URL.parse(`http://${String(address ?? '').trim().replace(/^https?:\/\//i, '')}`)?.hostname;
  if (!host) throw new BadRequest('Enter the address of your HDHomeRun, such as 192.168.1.50');
  const lineup = await fetch(`http://${host}/lineup.json`, { signal: AbortSignal.timeout(8000) }).then(res => res.json()).catch(() => null);
  if (!Array.isArray(lineup)) {
    // Names such as hdhomerun.local are often only known to other computers and not inside Docker.
    const advice = isIPv4(host) ? `Open http://${host} in your browser to check the address.` : 'Enter its number instead of a name, such as 192.168.1.50.';
    throw new BadRequest(`No HDHomeRun answered at ${host}. ${advice}`);
  }
  if (!lineup.length) throw new BadRequest(`This HDHomeRun has no channels yet. Open http://${host} in your browser and scan for channels.`);
  return lineup.map(({ GuideNumber, GuideName, HD, DRM, Tags, ATSC3, AudioCodec }) => ({
    number: String(GuideNumber),
    name: String(GuideName ?? ''),
    // Not the address in the list. It can have a name in it that only computers outside of Docker know.
    url: `http://${host}:5004/auto/v${GuideNumber}`,
    isHd: Boolean(HD),
    isProtected: Boolean(DRM) || /\bdrm\b/i.test(Tags),
    // ffmpeg cannot decode the AC-4 sound of the newer ATSC 3.0 channels.
    isSilent: Boolean(ATSC3) || AudioCodec === 'AC4',
  }));
}

/** Tune in for a few seconds to see what a channel sends. Throws with the reason when it cannot be shown. */
export async function tuneIn(url, signal) {
  // The stream itself may have had the tuner until now.
  await sleep(PAUSE_MS, signal);
  const found = await inspectFeed({ type: 'tv', url, headers: {} }, async () => [], signal).catch(err => err);
  await sleep(PAUSE_MS, signal);
  if (!(found instanceof Error)) return found;
  const refusal = await refusalOf(url, signal);
  throw Object.assign(new Error(refusal ?? `This channel cannot be shown: ${found.message}`), { noTuner: [REASONS[804], REASONS[805]].includes(refusal) });
}

/** Why the tuner does not send a channel, or null when it does. */
async function refusalOf(url, signal) {
  const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }).catch(() => null);
  if (!res) return `The HDHomeRun at ${new URL(url).hostname} does not answer`;
  await res.body?.cancel();
  if (res.ok) return null;
  const error = res.headers.get('x-hdhomerun-error') ?? res.status;
  return REASONS[parseInt(error, 10)] ?? `The HDHomeRun answered with error ${error}`;
}
