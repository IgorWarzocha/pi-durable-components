# Sandbox for Pi Durable

Give the agent a named Linux VM for builds, service experiments and previews. Stop a VM to save its disk, or prepare a template and clone independent instances from it.

## Start a sandbox

```sh
npm install @howaboua/pi-durable-sandbox@0.14.0
```

Sandbox needs Node.js 24 or later, QEMU with KVM on Linux or HVF on macOS, and a Gondolin image with Python 3. It is opt-in. Installing the package does not grant VM access or start a controller.

The host supplies `howaboua.sandbox.host.v1` through the package's `/component` entry. Use `createSandboxHost` with the VM host's execution environment ID and a short, private state directory. The capability selects a host for each authorised conversation. Grant access only to conversations permitted to create and destroy VMs, configure their resources and outbound access, and use all instances in that state directory. Use distinct directories for distinct trust scopes.

Write a YAML file in the conversation's execution environment:

```yaml
profile: tiny
diskGiB: 4
services:
  web:
    command: python3 -m http.server $PORT --bind 127.0.0.1
    health: /
    preview: true
```

Call `sandbox({})` for actions, or ask the agent to create a named sandbox from that file. `inspect` shows service links. Previews use unauthenticated localhost ports on the VM host.

Custom `image` paths require the host's `resolveImage` approval. Only return trusted asset directories. Model-supplied YAML and guest commands do not grant host mounts or credential forwarding. To offer a human guest terminal, use `SandboxHost.terminal` with an image that includes OpenSSH and the Gondolin SSH helper.

## Stop, resume and recover

VMs keep running when the conversation closes. `stop` saves a disk checkpoint. `start` reopens that disk and reruns resume hooks and declared services. Processes and command handles do not survive a restart. `destroy` requires the instance or template name as confirmation and removes its disk and logs.

A cancelled call stops waiting, not the detached controller or guest command. Inspect the VM or use `exec-status` before retrying. Use `exec-kill` to stop a guest command with a known handle. After a controller crash, only the last completed checkpoint is recoverable.
