# Rolling back to an earlier Update republishes it

To roll a Release line back to an earlier Update, yota Republishes it as a new Update with a fresh id and `createdAt` (reusing the stored Assets), instead of moving the Head back to the old Update. `expo-updates` only launches a downloaded Update whose commit time is newer than the one it is running, so a device that already has the bad Update would ignore an older Manifest served again. Moving the Head back would look correct on the server and change nothing on those devices.

## Consequences

- History shows the Republish as a new Update and records which Update it was copied from.
- Assets are stored content-addressed per App, so a Republish uploads nothing.
