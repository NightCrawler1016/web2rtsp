# web2rtsp on Proxmox VE

Proxmox VE can run the image as a container of its own, without Docker and without a virtual machine. You need version 9.2 or newer. Proxmox still calls this a technology preview, and there is no update button for such containers, but [updating](#updating) takes only a few minutes.

If you prefer Docker, make a virtual machine and use [docker-compose.yml](../docker-compose.yml) there.

## Install

### In the web interface

**1. Get the image.** Click the storage **local** under your node, then **CT Templates → Pull from OCI Registry**. Enter this as **Reference**, press **Query Tags**, choose the tag **latest**, and press **Download**:

```
ghcr.io/nightcrawler1016/web2rtsp
```

If the storage has no **CT Templates**, go to **Datacenter → Storage**, edit **local**, and add **Container template** under **Content**.

**2. Create the container.** Press **Create CT** at the top right:

| Tab | What to enter |
| --- | --- |
| General | A **Hostname** such as `web2rtsp`, and any **Password**. Proxmox wants one, but it is not the password of web2rtsp. Leave **Unprivileged container** and **Nesting** ticked |
| Template | `web2rtsp_latest.tar` |
| Disks | Leave **rootfs** at 8 GiB. Then press **Add**, click the new **mp0**, and enter 4 GiB and the path `/config`. Leave **Backup** ticked. Your streams and sign-ins are kept there, and without it an update would lose them |
| CPU | 4 cores, or more for many captured pages |
| Memory | 2048 MiB, and 4096 for more than five captured pages |
| Network | Choose **DHCP** under IPv4, or enter a fixed address and gateway. If you leave it as it is, the container has no address. Do not choose SLAAC under IPv6 |
| DNS | Nothing with DHCP. With a fixed address, enter your router under **DNS servers** |

**3. Start it.** Open the new container, set **Options → Start at boot** to yes, and press **Start**.

**4. Open** `http://address-of-the-container:8080` and choose a password. With DHCP, your router shows the address, or this command in the shell of the node, with the number of your container:

```
pct exec 100 -- hostname -I
```

### Or with commands

This does the same. Paste it into the shell of the node. If your disks are not on `local-lvm`, change the first line.

```
storage=local-lvm
id=$(pvesh get /cluster/nextid)
pvesh create /nodes/$(hostname)/storage/local/oci-registry-pull --reference ghcr.io/nightcrawler1016/web2rtsp:latest
pct create $id local:vztmpl/web2rtsp_latest.tar --hostname web2rtsp --unprivileged 1 --features nesting=1 \
  --cores 4 --memory 2048 --rootfs $storage:8 --mp0 $storage:4,mp=/config,backup=1 \
  --net0 name=eth0,bridge=vmbr0,ip=dhcp --onboot 1
pct start $id
```

## Updating

An update is a new container that takes over the settings and the `/config` disk of the old one. The old one stays, switched off, until you remove it. Recorders only see a short break, because the address stays the same.

Delete snapshots of the container first, because Proxmox does not move a disk that is part of one. A backup does no harm.

Paste this into the shell of the node, with the number of your container in the second line:

```
(
  old=100
  set -e
  if grep -qE '^(snaptime:|protection: 1)' /etc/pve/lxc/$old.conf; then echo "Container $old has snapshots or is protected. Change that first."; exit 1; fi
  template=local:vztmpl/web2rtsp_latest.tar
  pveam remove $template || true
  pvesh create /nodes/$(hostname)/storage/local/oci-registry-pull --reference ghcr.io/nightcrawler1016/web2rtsp:latest
  new=$(pvesh get /cluster/nextid)
  storage=$(pct config $old | sed -n 's/^rootfs: \([^:]*\):.*/\1/p')
  mapfile -t settings < <(pct config $old | sed -nE 's/^(hostname|cores|cpulimit|cpuunits|memory|swap|net[0-9]+|dev[0-9]+|nameserver|searchdomain|features|onboot|startup|tags): (.*)/--\1\n\2/p; s/^(mp[0-9]+): (\/.*)/--\1\n\2/p')
  pct create $new $template --unprivileged 1 --rootfs $storage:8 "${settings[@]}"
  grep -E '^lxc\.(environment\.runtime|console\.logfile):' /etc/pve/lxc/$old.conf | grep -vE ': (PATH|NODE_ENV|APP_VERSION)=' >> /etc/pve/lxc/$new.conf || true
  cp /etc/pve/firewall/$old.fw /etc/pve/firewall/$new.fw 2>/dev/null || true
  pct shutdown $old || pct status $old | grep -q stopped
  pct set $old --onboot 0
  pct move-volume $old mp0 --target-vmid $new
  pct start $new
  echo "web2rtsp is now container $new"
)
```

Check that your streams play, and then remove the old container. If a backup job selects its containers by number or by resource pool, add the new one there.

If the commands stop with an error and the old container still has its **mp0** under **Resources**, nothing is lost: remove the new container, if there is one, and start the old one.

**To go back** to the old version, shut the new container down, move the disk back, and start the old one. Here 100 is the old container and 101 the new one:

```
pct shutdown 101
pct set 101 --onboot 0
pct move-volume 101 mp0 --target-vmid 100
pct set 100 --onboot 1
pct start 100
```

**Without commands:** remove `web2rtsp_latest.tar` under **CT Templates** and pull it again. Create a container as above, but without **mp0**, and with the **MAC address** or the fixed address of the old one. Do not start it. Shut the old one down and set its **Start at boot** to no. In the old one, select **Mount Point (mp0)** under **Resources**, press **Volume Action → Reassign Owner**, and choose the new one. Enter your own variables, the GPU, firewall settings and **Start at boot** again, connect your [backup folder](#backups) if you had one, and start it.

Never remove the old container before its disk has moved. Proxmox deletes all disks of a container together with it.

## UniFi Protect

Protect needs a separate network address for every camera. On Proxmox this works without any preparation: edit a stream and fill in **Own network address** under **Advanced**, with a free address outside your router's DHCP range. Give the container itself a fixed address too.

If such an address does not answer, look at the firewall of Proxmox. It is off unless you switched it on. When it is on, it blocks every address but the one of the container, until you set **Firewall → Options → MAC filter** of the container to **No**.

## GPU

Direct feeds need no GPU. For captured pages and TV channels, Intel and AMD graphics work when the node itself uses them, and not a virtual machine:

1. Sign in as `root`, open the container, and choose **Resources → Add → Device Passthrough**.
2. Enter `/dev/dri/renderD128`, tick **Advanced**, and enter `100` as **GID in CT**.
3. Restart the container. The top of the web2rtsp page shows whether the GPU is in use.

NVIDIA cards do not work this way. Use Docker in a virtual machine for them.

## Settings

The variables in [docker-compose.yml](../docker-compose.yml), such as `TZ` for the time zone or `UI_PASSWORD` for a forgotten password, go under **Options → Environment**. Leave the ones that are there, and restart the container afterwards. Do not use `=` in a password, because Proxmox cuts it off there.

## Backups

A backup of the container in Proxmox includes `/config`, and so everything web2rtsp knows. The [backups of web2rtsp](../README.md#backups) work too, and are kept in `/config/backups`. To keep them somewhere else, connect a folder of the node:

```
mkdir -p /mnt/web2rtsp-backups
chown 100099:100100 /mnt/web2rtsp-backups
pct set 100 --mp1 /mnt/web2rtsp-backups,mp=/backup
```

## When something does not work

- **"refusing to override existing file":** the image was pulled before. Remove `web2rtsp_latest.tar` under **CT Templates** first.
- **The log** is in the **Console** of the container, but only from the moment you open it. To keep it in a file, add this line to `/etc/pve/lxc/100.conf` and restart the container. The file is never shortened, so remove the line when you are done:

  ```
  lxc.console.logfile: /var/log/web2rtsp.log
  ```

- **The container does not start:** `pct start 100 --debug` shows why.
- **A shell inside the container:** `pct enter 100`
