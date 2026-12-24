// Uses the live browser like a person would: a real mouse, over the same VNC connection as the page.

/** Open the live browser of a stream. Resolves once it takes clicks. */
export async function openLiveBrowser(appUrl, cookie, id) {
  const socket = new WebSocket(`${appUrl.replace('http', 'ws')}/api/streams/${id}/vnc`, { headers: { cookie, origin: appUrl } });
  socket.binaryType = 'arraybuffer';
  let received = Buffer.alloc(0);
  let wake = () => {};
  socket.onmessage = ({ data }) => {
    received = Buffer.concat([received, Buffer.from(data)]);
    wake();
  };
  const closed = new Promise(resolve => { socket.onclose = resolve; });
  const read = async bytes => {
    while (received.length < bytes) {
      const more = new Promise(resolve => { wake = () => resolve(true); });
      if (await Promise.race([more, closed]) !== true) throw new Error('The live browser closed');
    }
    const part = received.subarray(0, bytes);
    received = received.subarray(bytes);
    return part;
  };
  const send = (...bytes) => socket.send(Uint8Array.from(bytes));

  // The RFB 3.8 greeting: version, "no password", shared screen.
  socket.send(await read(12));
  await read((await read(1))[0]);
  send(1);
  await read(4);
  send(1);
  await read((await read(24)).readUInt32BE(20));

  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const mouse = async (buttons, x, y) => {
    send(5, buttons, x >> 8, x & 255, y >> 8, y & 255);
    await pause(60);
  };
  return {
    async click(x, y) {
      for (const buttons of [0, 1, 0]) await mouse(buttons, x, y);
    },
    async drag(x, y, toX, toY) {
      await mouse(0, x, y);
      for (let step = 0; step <= 5; step += 1) await mouse(1, Math.round(x + (toX - x) * step / 5), Math.round(y + (toY - y) * step / 5));
      await mouse(0, toX, toY);
    },
    async scrollDown(x, y, steps) {
      for (let step = 0; step < steps; step += 1) for (const buttons of [0, 16, 0]) await mouse(buttons, x, y);
    },
    async close() {
      socket.close();
      await closed;
    },
  };
}
