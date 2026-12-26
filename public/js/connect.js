import { getState } from './main.js';
import { $, copyRow, h } from './ui.js';

const dialog = $('#connect');

/** Where the video of a stream is. A new stream has no network address of its own yet. */
export function rtspServer({ network }) {
  const [publicHost, publicPort] = getState().settings.publicAddress.split(':');
  const ownIp = network && !network.error ? network.ip : '';
  return { ownIp, host: ownIp || publicHost || location.hostname, port: (!ownIp && publicPort) || 8554 };
}

/** Every address and login a recorder could need for one stream. */
function addresses(stream) {
  const { cameraUser: user, cameraPassword: password } = getState().settings;
  const { ownIp, host, port } = rtspServer(stream);
  const login = user && `${encodeURIComponent(user)}:${encodeURIComponent(password)}@`;
  const onvifPort = ownIp ? 80 : stream.onvifPort;
  return {
    user, password, port, ownIp, onvifPort,
    rtsp: `rtsp://${login}${host}:${port}/${stream.path}`,
    synology: `${user && `${user}:${password}@`}${host}:${port}/${stream.path}`,
    onvif: ownIp || `${host}:${onvifPort}`,
  };
}

const steps = (...items) => h('ol', {}, ...items.map(item => h('li', {}, item)));
const note = text => h('p', { className: 'note' }, text);
const loginRows = a => (a.user ? [copyRow('User', a.user), copyRow('Password', a.password)] : []);
const soundNote = (stream, codec, name) => (stream.audio !== 'off' && stream.audio !== codec
  ? [note(`For sound in ${name}, edit this stream and set Sound to ${codec === 'aac' ? 'AAC' : 'G.711'}.`)] : []);

const GUIDES = {
  'Blue Iris': (a, stream) => [
    copyRow('Address', a.rtsp),
    steps(
      'Right-click in Blue Iris, choose New camera, and pick Network IP as the type.',
      'Paste the address above into the address box and press Tab. Blue Iris splits it into the other fields.',
      'Check that Make is Generic/ONVIF and Model is RTSP H.264/H.265/MJPG/MPEG4.',
      `Check that Media/video/RTSP port is ${a.port}, and set Discovery/ONVIF port to ${a.onvifPort}.`,
      'Tick "Skip initial MAC, HTTP, DNS reachability tests", then press OK.',
    ),
    ...soundNote(stream, 'g711', 'Blue Iris'),
    note('For plain dashboards, open the camera\'s Watchdog tab and untick "Interpret monochrome video as a loss of signal".'),
  ],
  'UniFi Protect': (a, stream) => [
    ...(a.ownIp ? [] : [note('Protect tells cameras apart by their network address. One stream works like this, but for several, edit each stream and give it its own network address under Advanced.')]),
    ...(stream.network?.sharedMac ? [note('Your Docker network is ipvlan, so all streams share one MAC address and Protect may merge them. The README explains how to switch to macvlan.')] : []),
    ...(stream.status.mode === 'feed' && stream.status.bFrames ? [note('The site\'s own video uses B-frames, which Protect does not show properly. Edit this stream and turn on "Re-encode the direct feed" under Advanced.')] : []),
    copyRow('Address', a.onvif), ...loginRows(a),
    steps(
      'In Protect, open Settings, then System, and turn on Discover Third-Party Cameras.',
      'Go to UniFi Devices. The camera may appear on its own. If not, choose the option to add a camera by IP address and enter the address above, including the port if one is shown.',
      'Enter the user and password above.',
    ),
    ...soundNote(stream, 'aac', 'Protect'),
    ...(stream.audio === 'off' ? [note('This stream has no sound, so leave audio recording off in Protect. With it on, Protect may not record at all.')] : []),
    note('If you later change the size, frame rate or sound of this stream, remove the camera from Protect and add it again. Protect only reads these once.'),
  ],
  Synology: (a, stream) => [
    copyRow('Path', a.synology),
    steps(
      'In Surveillance Station, open IP Camera, choose Add, then Add Manually.',
      'Set Brand to [User Define] and Type to Streaming-RTSP.',
      'Paste the path above. Synology wants it without rtsp:// in front.',
      'If it does not connect, set Transport protocol to TCP in the camera\'s Advanced tab.',
    ),
    ...soundNote(stream, 'g711', 'Surveillance Station'),
    note('Each stream uses one Synology camera license. A NAS comes with two.'),
  ],
  'Anything else': a => [
    copyRow('RTSP address', a.rtsp), copyRow('ONVIF address', `http://${a.onvif}/onvif/device_service`), ...loginRows(a),
    h('p', {}, 'Video is H.264. Paste the RTSP address into VLC (Media, Open Network Stream) to test it. Use TCP if the recorder asks for a transport.'),
  ],
};

export function openConnect(stream) {
  $('h2', dialog).textContent = `Connect a recorder to ${stream.name}`;
  const panel = $('.panel', dialog);
  const tabs = Object.keys(GUIDES).map(name => {
    const tab = h('button', { type: 'button' }, name);
    tab.setAttribute('role', 'tab');
    tab.onclick = () => {
      for (const other of tabs) other.setAttribute('aria-selected', other === tab);
      panel.replaceChildren(...GUIDES[name](addresses(stream), stream));
      localStorage.recorder = name;
    };
    return tab;
  });
  $('.tabs', dialog).replaceChildren(...tabs);
  (tabs.find(tab => tab.textContent === localStorage.recorder) ?? tabs[0]).click();
  dialog.showModal();
}
