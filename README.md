<div align="center">

<img src="public/icon.svg" alt="" width="120" height="120">

# web2rtsp

**Turns web pages into RTSP and ONVIF cameras.**<br>
For Blue Iris, UniFi Protect, Synology Surveillance Station and other recorders. All in one container, for Unraid, Proxmox and Docker.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Tests](https://github.com/NightCrawler1016/web2rtsp/actions/workflows/docker.yml/badge.svg?branch=main)](https://github.com/NightCrawler1016/web2rtsp/actions/workflows/docker.yml)

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/dashboard-light.png">
  <img src="docs/screenshots/dashboard.png" alt="The web page of web2rtsp with six cameras: a harbor, a street, a mountain road, a TV channel, a dashboard and a beach" width="900">
</picture>

</div>

Give it the address of a page with a live camera, a dashboard or anything else, and your recorder can add it like a normal camera. One container runs many streams.

For every stream it does the cheapest thing that works:

1. **Direct feed.** It opens the page, looks for the site's own live video (HLS, DASH or MJPEG), closes the browser and passes that video on without re-encoding. This costs almost no CPU.
2. **Captured page.** When there is no usable feed, it keeps the page open in a hidden browser, makes the video fill the picture and encodes that, on your GPU if it has one.

It switches between the two by itself, and you can force either.

It also takes TV channels from an [HDHomeRun](#tv-channels-from-an-hdhomerun) on your network.

## Install on Unraid

<sub>Unraid® is a registered trademark of Lime Technology, Inc. This application is not affiliated with, endorsed, or sponsored by Lime Technology, Inc.</sub>

1. Open the **Apps** tab, search for **web2rtsp**, and install it. The settings it suggests are fine to start with.
2. Open `http://your-unraid-ip:8080` and choose a password.

If **Apps** does not find it, run this in the Unraid terminal, go to **Docker → Add Container**, and pick **web2rtsp** under Template:

```
wget -O /boot/config/plugins/dockerMan/templates-user/my-web2rtsp.xml https://raw.githubusercontent.com/NightCrawler1016/web2rtsp/main/web2rtsp.xml
```

### Updating

On the Docker page, press **Check for Updates**, then **apply update** under web2rtsp. Your streams and sign-ins are kept. The version is at the bottom of **Settings** in web2rtsp.

With Docker Compose, run `docker compose pull` and then `docker compose up -d` in the folder of `docker-compose.yml`. On Proxmox, [a few commands](docs/proxmox.md#updating) do it.

To try new versions first, change the repository to `ghcr.io/nightcrawler1016/web2rtsp:dev`.

### With Docker Compose

Download [docker-compose.yml](docker-compose.yml), which has the same settings as the Unraid template, and start it:

```
docker compose up -d
```

Then open `http://your-server-ip:8080` and choose a password.

### On Proxmox

Proxmox VE 9.2 and newer run the image without Docker, as a container of their own:

1. Click the storage **local**, then **CT Templates → Pull from OCI Registry**, and download `ghcr.io/nightcrawler1016/web2rtsp` with the tag `latest`.
2. Press **Create CT** and choose that image. Add a disk with the path `/config`, at least 2048 MiB of memory, and an address or DHCP.
3. Start it, open `http://address-of-the-container:8080` and choose a password.

The [guide for Proxmox](docs/proxmox.md) has every step, the same as commands to paste, and how to update, use a GPU and connect UniFi Protect.

### Raspberry Pi and other small computers

The image is made for Intel, AMD and 64-bit ARM processors, and Docker picks the right one. A Raspberry Pi 4 or 5 needs the 64-bit system.

Direct feeds cost almost nothing, so a small computer can pass on many. Captured pages are much heavier, because each is a full web browser plus a video encoder. Start with one at 854×480 and 10 frames per second, and see how busy the processor gets. The video chip of a Raspberry Pi is not used.

## Using it

**Add a stream:** paste the page address and save. The card shows a picture and says whether it is using a direct feed or a captured page.

**Connect a recorder:** press **Connect** on the card. It shows the exact values and steps for Blue Iris, UniFi Protect and Synology, with copy buttons.

<img src="docs/screenshots/connect.png" alt="The steps to add a stream to Blue Iris, with the address to copy" width="700">

**Rename a stream** with **⋯ → Edit**. The end of its RTSP address follows the name, and you can also type your own. Recorders then need the new address, so press **Keep the old one** if they should go on as before.

**Delete streams** with **⋯ → Delete**, or tick any number of them with **⋯ → Delete several**.

**Rearrange the cards** by dragging them. On a phone, hold a card for a moment first.

**Pictures on the cards** are new every minute. In **Settings** you can choose another time, only when a stream starts, reloads or is changed, or no pictures at all. Each new picture costs the server some work, so with many streams a longer time helps.

**Open live browser** shows the real browser behind the stream, and you can click and type in it. Use it to:

- sign in or close a pop-up
- open a camera that has no address of its own, such as one on a map. See below
- go to another page and press **Stream this address**
- press **Pick what fills the picture** and click a video, map or chart. That part is then made as large as the picture, and it is remembered

<img src="docs/screenshots/live-browser.png" alt="The live browser with a city map, where a click on a camera has opened its video" width="700">

**A camera on a map, or anything else that needs clicks:** open the live browser, click until the video shows, and press **Done**. Choose **Repeat every time** when it asks. The same places are then clicked whenever the page loads, so the camera comes back after reloads and restarts.

<img src="docs/screenshots/clicks.png" alt="The question whether to repeat two clicks, with a picture of each" width="700">

- The video fills the picture by itself. There is no need for the site's full-screen button.
- You can drag or zoom the map first, if the site keeps the position in its address, as most maps do.
- It shows a picture of every click before you save. Untick the ones you made by mistake.
- Only clicks are repeated, not typing, choosing from a drop-down list or scrolling inside an embedded part of the page.
- To remove a click later, choose **⋯ → Edit**, open **clicks are repeated**, and untick it. Clicks saved before version 1.2 have no picture there.
- To choose another camera later, press **Reload** in the live browser. The page then loads without the saved clicks, and your new ones replace them.
- For another camera on the same site, choose **⋯ → Duplicate** and **Leave them out** when it asks about your clicks. Save, then open the live browser of the new stream and click that camera.
- The clicks belong to one picture size and zoom. If you change those, press **Reload** and click again.

**Several pages in one stream:** choose **Add another page to rotate through** when editing. Useful for dashboards, and to save Synology licenses.

### YouTube and other videos

Paste the address of a live stream or of a normal video, as your browser shows it or as **Share** gives it. The video fills the picture by itself.

- **When a video ends:** choose it when editing. **Play it again** is the choice for YouTube, unless you change it. **Stop and keep the last picture** plays it once. **Leave it to the site** is for playlists, for sites that go on to the next clip by themselves, and for sites other than YouTube that show an advert first. That would be repeated instead of the video.
- **Pause, start over, back and forward:** click the picture on the card. The buttons are there for every captured video that has an end, and recorders see what you do. A paused video plays again when the page is loaded again, for example by **Reload the page**. Live video has no such buttons.
- **To begin later** in a YouTube video, tick **Start at** under **Share** there, and use the address it gives you.
- **For a playlist,** open its first video and use the address it has then.
- **Adverts** are shown and recorded like the video.
- **Live video can stay black for the first minute** of a new stream. YouTube often does not start it on a first visit, and the page is then loaded again.
- **If a video stops after about a minute** with "Something went wrong", look at the **Activity log** of the stream. YouTube then does not want to play it to this browser or connection. Signing in through the live browser may help.

### TV channels from an HDHomeRun

Choose **Add stream → Choose a TV channel from an HDHomeRun**, enter the address of the HDHomeRun, and pick a channel. The address is a number such as `192.168.1.50`, which your router shows. Reserve it there, so that it never changes. A name such as `hdhomerun.local` usually does not work inside Docker.

<img src="docs/screenshots/tv-channels.png" alt="The list of channels of an HDHomeRun to choose from" width="700">

- **Tuners:** every channel takes one tuner for as long as its stream is on, whether anyone watches or not. An HDHomeRun with two tuners has only one left for Plex and others. Turn the stream off when you do not need it. If no tuner is free, the card says so, and the stream starts when one is.
- **Fallback channel:** under **⋯ → Edit** you can choose a second channel. It is shown when the first one cannot be tuned in or keeps stopping within a minute. The first one is tried again every 10 minutes, and the stream goes back to it by itself. If the fallback has the last free tuner, that is only possible once an hour, with a break of about 20 seconds.
- **CPU:** TV is sent in a format that recorders do not take, so it is always re-encoded. That costs more than a direct feed: about one core of a recent processor for an HD channel at 1280×720 and 30 frames per second, and more on an older one. 15 frames per second save about a third, and a [GPU](#gpu) takes over about half.
- **ATSC 3.0:** the sound of these channels cannot be converted, so they are silent, HDR pictures look dull, and copy-protected channels do not work at all. Most stations also send a normal channel, which has none of these problems.

### Keeping streams alive

| Problem | What happens |
| --- | --- |
| The site pauses when nobody is active | The page sees mouse and keyboard activity every 45 seconds |
| "Are you still watching?" | The button is pressed |
| The player waits for its play button, or stops by itself after a while | The button is pressed |
| The video freezes or disappears for 45 seconds | The page is reloaded. Repeated freezes are retried less often, up to every 10 minutes |
| The page slowly breaks after hours | Set **Reload the page** to a fixed interval. The new page loads in the background and is swapped in without a white flash |
| The address of an HLS feed is only valid for some minutes | The page is opened shortly before that for a new address, and the video plays on without a gap. If the site is late, the picture stands still for up to 30 seconds, and then the page is captured until there is one. After three times in a row, it is captured for a day |
| The feed's address stops working without notice | A new one is fetched from the page. If that happens within an hour, the page is captured for a day instead, because the site's own player renews its address without a gap |
| The feed drops twice in a row within a minute | The page is captured instead, and the feed gets another chance after an hour |
| The feeds of many cameras fail together | Only as many of them are captured as the server can take, at least one. The others keep trying to get their feed back |
| A TV channel cannot be shown | Its [fallback channel](#tv-channels-from-an-hdhomerun) is shown, if you chose one |
| A page of a rotation stops working | It is skipped and retried while the other pages go on |
| The site, browser or HDHomeRun goes down | The stream is retried, and recorders stay connected meanwhile |

### Cookies and sign-ins

Every stream has its own browser profile, so sign-ins survive restarts and updates, and two streams can use two accounts on the same site. Cookie banners are declined, unless you choose otherwise. A banner that can only be accepted is accepted, but only on the site whose address you entered. If that address forwards to another site, enter the final one.

Some sites refuse sign-ins from an automated browser. In that case sign in on your own computer, export the cookies with a cookie extension, and paste them under **⋯ → Import sign-in cookies**.

## Backups

Every change to your streams or the camera login is backed up within ten minutes, and the newest 30 backups are kept. In **Settings → Backups** you can go back to any of them, back up at once, download a backup as a file, and restore from a file. Restoring backs up what you have now first, so you can undo it. Every stream gets the address and port back that it had then, so recorders keep working unless you changed an address since.

**Where they go:** to the **Backups** folder of the Unraid template, or `BACKUP_DIR` with Docker Compose. That can be a share of another computer, for example one connected with Unassigned Devices under `/mnt/remotes`. Without such a folder they go to `backups` inside App Data, which does not help when that disk fails. If you installed web2rtsp before version 1.2, Unraid does not show the new field. Add it yourself: edit the container, choose **Add another Path, Port, Variable, Label or Device**, type **Path**, container path `/backup`, your folder as host path, and access mode **Read/Write - Slave**. Give every installation of web2rtsp its own folder. If the folder cannot be used, the web page says so.

**What is in them:** all streams with their settings and clicks, and the camera login. So keep them private.

**What is not:** sign-ins to websites, because anyone with that file could use your accounts. The password of the web page and the pictures of your clicks are left out too. After restoring on a new server, sign in again in the live browser, and check **Address in links** in the settings. To keep the sign-ins as well, back up the whole App Data folder, for example with the Appdata Backup plugin.

## UniFi Protect

Protect needs a separate network address, with its own MAC, for every camera. web2rtsp can create them. On Proxmox this works [without preparation](docs/proxmox.md#unifi-protect). With Docker, the container has to be on a network of type **macvlan**:

1. In Unraid, go to **Settings → Docker** and look at **Docker custom network type**. New installs use ipvlan, which gives every address the same MAC.
2. If it says ipvlan, stop Docker there, choose **macvlan**, and start Docker again. Unraid recommends macvlan only together with **Settings → Network Settings → Enable bridging: No**, because it can crash the server otherwise. Turning bridging off affects the whole server, including virtual machines, so plan it. The network is then called `eth0` or `bond0` instead of `br0`.
3. Set the container's network to that custom network with a fixed address. The web page and RTSP then use that address instead of the server's, so change it in recorders you already connected.
4. Edit each stream and fill in **Own network address** under **Advanced** with a free address outside your router's DHCP range.

Each of those streams is then a camera on port 80 of its own address. Protect should find them by itself.

## GPU

Direct feeds need no GPU. For captured pages and TV channels:

- **Intel or AMD:** enter `/dev/dri` in the **Intel or AMD GPU** field.
- **NVIDIA:** install the Nvidia Driver plugin, add `--runtime=nvidia` to **Extra Parameters**, and enter `all` or the GPU id in the **NVIDIA GPU** field. GeForce cards limit how many videos they encode at once. Streams over the limit use the CPU.

On Proxmox, [pass the device through](docs/proxmox.md#gpu). The top of the page shows what is in use.

## Good to know

- **Copy-protected video** such as Netflix cannot be shown.
- **YouTube and similar** hide their feed, so they are [captured](#youtube-and-other-videos).
- **CPU and memory:** a direct feed uses about 1% of a CPU core. A captured 720p page at 15 frames per second uses roughly half a core of a recent processor without a GPU, more on an older one, and about 200 MB of memory. To use less:
  - Check the card. If it says "Captured page", set **Video source** back to automatic, unless you had a reason to change it.
  - Lower the frame rate to 10 and the size to 854×480. Many traffic cameras are not sharper than that anyway.
  - Many older Intel processors have a video chip that can do the encoding, without a separate graphics card. See [GPU](#gpu).
- **More than 20 streams:** RTSP works as it is. Recorders that add cameras by ONVIF need a port for each stream, so widen `8101-8120` in the container settings, for example to `8101-8140` on both sides.
- **Fixed after adding:** Protect reads the size, frame rate and sound only once. Remove and re-add the camera there if you change them.
- **Forgot the password:** set `UI_PASSWORD` in the container settings, and leave it set. Without it the old password applies again.

## Security

- The page has a password, and recorders need the camera login shown on the settings page. RTSP and the page are not encrypted, so keep both on your own network or a VPN, or put a reverse proxy with HTTPS in front of the page.
- `/config` holds browser sign-ins and the camera password. Treat it like a password file.
- The container runs as an ordinary user with a read-only system and without the usual Docker permissions. The one unusual permission it asks for, `NET_ADMIN`, is only used to give streams their own network address. Chromium's own sandbox cannot run under Docker's default rules, so the container is what separates pages from the server. On Proxmox the system is not read-only, but the container is unprivileged and Chromium's sandbox works. Only stream sites you trust.
- The image is rebuilt every week for browser security updates. [Update](#updating) now and then.
- Found a security problem? Please [report it privately](https://github.com/NightCrawler1016/web2rtsp/security/advisories/new) and not in an issue.

## Help and development

Something does not work, or you have an idea? [Open an issue](https://github.com/NightCrawler1016/web2rtsp/issues). For a problem with a stream, add its **⋯ → Activity log**, and remove anything private from it first.

`dev` builds `:dev` and `main` builds `:latest`. Nothing is pushed unless the tests pass.

```
npm ci                            # once, for the tests
npm test                          # logic and ONVIF, a few seconds
docker build -t web2rtsp:test .
node test/e2e/run.js              # real streams against test websites, about six minutes
```

## Credits

web2rtsp is made by [NightCrawler1016](https://github.com/NightCrawler1016) and [Claude Code](https://claude.com/claude-code). It stands on the work of these projects:

| Project | What it does here | License |
| --- | --- | --- |
| [Chromium](https://www.chromium.org) | Opens the web pages | BSD-3-Clause |
| [Puppeteer](https://pptr.dev) | Controls Chromium | Apache-2.0 |
| [FFmpeg](https://ffmpeg.org) | Reads, converts and encodes video and sound | GPL-2.0 or later |
| [MediaMTX](https://github.com/bluenviron/mediamtx) | Serves the streams to recorders over RTSP | MIT, with [parts under other licenses](https://mediamtx.org/docs/misc/license) |
| [noVNC](https://novnc.com) | Shows the live browser in the web page | MPL-2.0 |
| [TigerVNC](https://tigervnc.org) | The virtual screen each browser runs on | GPL-2.0 or later |
| [Matchbox](https://git.yoctoproject.org/matchbox-window-manager/) | Keeps the browser window filling that screen | GPL-2.0 or later |
| [PulseAudio](https://www.freedesktop.org/wiki/Software/PulseAudio/) | Carries the sound of a page | LGPL-2.1 or later |
| [Node.js](https://nodejs.org), [Express](https://expressjs.com) and [ws](https://github.com/websockets/ws) | Run the server and its web page | MIT |
| [Mesa](https://mesa3d.org) and Intel's [newer](https://github.com/intel/media-driver) and [older](https://github.com/intel/intel-vaapi-driver) video drivers | Encode video on AMD and Intel graphics | MIT, BSD-3-Clause, Apache-2.0, EPL-1.0 |
| [tini](https://github.com/krallin/tini) | Starts and stops everything cleanly | MIT |
| [Noto](https://fonts.google.com/noto), [Liberation](https://github.com/liberationfonts) and Droid fonts | Show text in many languages | OFL-1.1, Apache-2.0 |
| [Debian](https://www.debian.org) | The system in the image | [Various](https://www.debian.org/legal/licenses/) |

ONVIF® is a trademark of ONVIF, Inc. web2rtsp implements parts of the ONVIF specifications so that recorders can add its streams. It is not ONVIF conformant. The other names of products and companies belong to their owners too, and web2rtsp is not connected to or endorsed by any of them.

## License

[MIT](LICENSE) © NightCrawler1016. You may use, change and share web2rtsp, also in your own projects. The one condition: keep the text of [LICENSE](LICENSE), with NightCrawler1016's name, in every copy or larger part of it.

The programs in the Docker image keep their own licenses. Their texts are in the image under `/usr/share/doc`, `/usr/share/common-licenses` and `/app/node_modules`, except for the parts inside MediaMTX, which are listed on [its license page](https://mediamtx.org/docs/misc/license). The source code of the Debian packages, in exactly the versions of the image, is at [snapshot.debian.org](https://snapshot.debian.org). This lists the versions:

```
docker run --rm --entrypoint dpkg-query ghcr.io/nightcrawler1016/web2rtsp -W -f '${source:Package} ${source:Version}\n'
```

If you cannot find the source of a GPL or LGPL program there, [open an issue](https://github.com/NightCrawler1016/web2rtsp/issues).
