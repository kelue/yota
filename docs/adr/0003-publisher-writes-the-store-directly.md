# The Publisher writes the Store directly; Hosts are read-only

The Publisher (the yota CLI) writes Updates and Release states straight to the Store using the operator's own credentials, and Hosts run with read-only access. There is no admin HTTP API in v1. We rejected an authenticated upload API on the Host because it adds an internet-facing write path and an auth system to secure, on a service whose whole job is to be trusted by devices.

## Consequences

- With the local-disk Store, the Publisher has to run on the machine that owns the disk, for example as a step in a deploy over SSH. Teams that want to publish from a laptop or CI to a VM should use an S3-compatible Store with that VM.
- Concurrent publishes are guarded in the Store with a compare-and-swap on the Release state, not by a server-side lock.
