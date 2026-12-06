# yota

A self-hosted server for the Expo Updates protocol. It stores published Updates and answers Update checks from the stock `expo-updates` client, so apps get over-the-air updates without a hosted OTA service.

## Language

### Releases

**App**:
A mobile app served by a yota deployment, identified by a slug in its update URL. Each App owns one code signing key.
_Avoid_: project, tenant

**Update**:
An immutable, published JS bundle plus its Assets for one or both Platforms, produced from one `expo export`.
_Avoid_: release, build, bundle (a bundle is one file inside an Update)

**Platform**:
iOS or Android. Never a Host.
_Avoid_: OS, target

**Runtime version**:
The string that pairs an Update with the native binaries able to run it. Matching is exact.
_Avoid_: app version, build number

**Channel**:
A named stream of Updates that a binary subscribes to, fixed when the binary is built.
_Avoid_: branch, environment

**Release line**:
All Updates for one App, Channel and Runtime version. It is the unit that has a Head and a Release state.
_Avoid_: branch, track, pointer

**Head**:
The Update a Release line currently offers to devices.
_Avoid_: latest, current, pointer

**Embedded update**:
The bundle compiled into the store binary, which a device runs when it has no downloaded Update.
_Avoid_: bundled update, base build

**Release state**:
The status of a Release line: Live, Paused or Rolled back to embedded.

**Live**:
Release state where devices are offered the Head.

**Paused**:
Release state where devices are offered nothing new and keep whatever they run. Used to stop a bad Update from spreading.
_Avoid_: halted, frozen, disabled

**Rolled back to embedded**:
Release state where devices are told to discard downloaded Updates and run their Embedded update.

**Publish**:
Upload an Update and make it the Head of its Release line.
_Avoid_: deploy, push, release

**Republish**:
Publish an earlier Update again as a new Update, so that devices which ran later Updates still accept it.
_Avoid_: revert, re-point

**Rollback**:
Moving a Release line off a bad Head, either by Republishing an earlier Update or by setting it to Rolled back to embedded.

### Protocol

**Update check**:
One request from the `expo-updates` client asking what it should run.
_Avoid_: poll, ping, manifest request

**Manifest**:
The description of an Update for one Platform that answers an Update check. Lists the launch Asset and every other Asset.

**Directive**:
An answer to an Update check that is not a Manifest: "no update available" or "roll back to embedded".

**Asset**:
One file of an Update, addressed by its content hash. The **launch Asset** is the JS bundle the app starts from.

**Key ID**:
The name the client uses to pick the certificate that verifies a signed response. One per App.
_Avoid_: key name, cert id

### Deployment

**Host**:
The runtime that answers Update checks: AWS Lambda, a Cloudflare Worker, or a Node server.
_Avoid_: platform, backend, adapter

**Store**:
Where Updates and Release states are kept: local disk, an S3-compatible bucket, or a Cloudflare R2 binding.
_Avoid_: backend, storage provider, driver

**Asset delivery**:
How devices fetch Asset bytes: signed URLs into the Store, a public base URL in front of the Store, or proxied through the Host.

**Publisher**:
The yota tooling that writes Updates and Release states to the Store. Hosts never write.
_Avoid_: uploader, admin API
