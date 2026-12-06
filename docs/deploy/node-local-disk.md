# Node + local disk

The simplest setup: one server process, with Updates in a directory on its disk. It runs anywhere Node.js 22+ or Docker does, such as a small VM or a container platform with a persistent volume. There's no cloud account to set up, but also no redundancy. The disk is the only copy of your Updates, so back it up.

## 1. Run the server

With Docker, from a clone of this repository:

```bash
docker build -t yota .
```

```bash
docker run -d --name yota --restart unless-stopped -p 3000:3000 -v yota-data:/data \
  -e YOTA_APPS=my-app \
  -e YOTA_APP_MY_APP_PRIVATE_KEY="$(cat keys/private-key.pem)" \
  -e YOTA_PUBLIC_URL=https://ota.example.com \
  yota
```

Without Docker, run `yota serve` with the same variables, plus `YOTA_STORE=fs` and `YOTA_STORE_ROOT=/var/lib/yota`. Keep it running with your init system.

## 2. Put HTTPS in front

Devices should reach the server over HTTPS. Put a reverse proxy that terminates TLS in front of port 3000, such as Caddy, nginx or your platform's load balancer. Set `YOTA_PUBLIC_URL` to the address devices use: the server builds Asset URLs from it, and without it they'd point at plain HTTP. The update URL is then `https://ota.example.com/my-app/manifest`.

## 3. Publish

`yota publish` writes to the same directory the server reads. Run it on the server, or on a machine that mounts that directory:

```bash
YOTA_APPS=my-app YOTA_STORE=fs YOTA_STORE_ROOT=/var/lib/yota \
  yota publish --app-dir ./my-app
```

With the Docker setup above, the directory is the `yota-data` volume. For publishing from elsewhere, such as CI, a bucket is easier: see [Node + S3 or R2](node-s3-r2.md).

## 4. Verify

```bash
yota verify --url https://ota.example.com --app my-app --platform ios \
  --runtime-version <rv> --certificate ./certs/certificate.pem
```

Then run the [release checklist](../app-setup.md#release-checklist-on-a-device) on a device.

## Going further

- **Bandwidth.** Every Asset byte leaves through this server, so check the VM's included transfer against [costs.md](../costs.md). Asset responses are immutable and cacheable, so a CDN in front of the server takes most of that traffic off it.
- **Health.** `GET /healthz` answers `200 ok`. The Docker image uses it as its healthcheck.
- **Shutdown.** On SIGTERM the server finishes requests in flight, then exits.

Settings for `yota serve` and the image are in [configuration.md](../configuration.md#the-node-host-and-yota-serve).
