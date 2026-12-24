import { readdirSync } from 'node:fs';
import { capture } from './process.js';

// Pages are drawn in RGB. Say explicitly that the video is BT.709, or players
// guess and the colours come out slightly wrong.
const TO_YUV = 'scale=out_color_matrix=bt709:out_range=tv';
const COLOR = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];

export const CPU = {
  id: 'cpu',
  label: 'CPU (x264)',
  init: [],
  filter: `${TO_YUV},format=yuv420p`,
  // superfast needs a third less CPU than veryfast, and pages look the same with it.
  // zerolatency normally cuts each frame into slices, and UniFi Protect only
  // decodes the first one, leaving the rest of the picture green.
  codec: ['-c:v', 'libx264', '-preset', 'superfast', '-tune', 'zerolatency', '-x264-params', 'sliced-threads=0', '-threads', '2', '-profile:v', 'main'],
};

const NVENC = {
  id: 'nvenc',
  label: 'NVIDIA NVENC',
  init: [],
  filter: `${TO_YUV},format=yuv420p`,
  codec: ['-c:v', 'h264_nvenc', '-preset', 'p3', '-tune', 'll', '-rc', 'vbr', '-profile:v', 'main'],
};

const vaapi = (device, lowPower) => ({
  id: 'vaapi',
  label: `Intel/AMD GPU (${device.split('/').at(-1)})`,
  init: ['-vaapi_device', device],
  filter: `${TO_YUV},format=nv12,hwupload`,
  codec: ['-c:v', 'h264_vaapi', '-profile:v', 'main', ...(lowPower ? ['-low_power', '1'] : [])],
});

function vaapiCandidates() {
  let nodes = [];
  try {
    nodes = readdirSync('/dev/dri').filter(name => name.startsWith('renderD')).sort();
  } catch { /* no GPU passed in */ }
  // Newer Intel chips only encode through the low-power path, older ones only without it.
  return nodes.flatMap(name => [vaapi(`/dev/dri/${name}`, false), vaapi(`/dev/dri/${name}`, true)]);
}

/**
 * Encoder arguments. One keyframe a second lets a recorder connect quickly and
 * suits Blue Iris, and B-frames are off because several recorders reject them.
 */
export function videoArgs(encoder, { fps, bitrate, prepare }) {
  return [
    '-vf', [prepare, encoder.filter].filter(Boolean).join(','), ...encoder.codec,
    '-b:v', `${bitrate}k`, '-maxrate', `${Math.round(bitrate * 1.5)}k`, '-bufsize', `${bitrate * 2}k`,
    '-g', String(fps), '-bf', '0', ...COLOR,
  ];
}

/** About 2 Mbit/s for 720p at 15 fps, growing with size and frame rate. */
export const autoBitrate = ({ width, height, fps }) => Math.max(500, Math.round(width * height * fps * 0.15 / 1000));

async function works(encoder) {
  try {
    await capture('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', ...encoder.init,
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=15', '-frames:v', '15',
      ...videoArgs(encoder, { fps: 15, bitrate: 2000 }), '-f', 'null', '-',
    ]);
    return true;
  } catch {
    return false;
  }
}

/** Find a GPU that really encodes, by encoding a second of video with it. */
export async function detectEncoder(log) {
  const wanted = (process.env.ENCODER || 'auto').toLowerCase();
  const candidates = {
    auto: () => [NVENC, ...vaapiCandidates()],
    nvenc: () => [NVENC],
    vaapi: vaapiCandidates,
    cpu: () => [],
  }[wanted];
  if (!candidates) log.warn(`ENCODER=${wanted} is not one of auto, nvenc, vaapi, cpu. Using auto.`);
  for (const encoder of (candidates ?? (() => [NVENC, ...vaapiCandidates()]))()) {
    if (await works(encoder)) {
      log.info(`Encoding with ${encoder.label}`);
      return encoder;
    }
  }
  log.info(wanted === 'cpu' ? 'Encoding with the CPU' : 'No working GPU encoder found, encoding with the CPU');
  return CPU;
}
