import { isIP } from 'node:net';
import type { HostInfo } from '../core/types.js';

export interface HostDetectionInput {
  env: Readonly<Record<string, string | undefined>>;
  platform: string;
  hostname: () => string;
  bindHost: string;
  readFile: (path: string) => string;
  exec: (file: string, args: string[]) => string;
}

function probe(read: () => string): string {
  try {
    return read().trim();
  } catch {
    return '';
  }
}

function loopback(host: string): boolean {
  const address = host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/^::ffff:/, '');
  return (
    address === 'localhost' ||
    address === '::1' ||
    (isIP(address) === 4 && address.startsWith('127.'))
  );
}

// All observations are supplied by the caller. A failed probe is inconclusive,
// and must never prevent startup or hide evidence from another probe.
export function detectHost(input: HostDetectionInput): HostInfo {
  const hostname = probe(input.hostname) || 'unknown host';
  const remote = (reason: string): HostInfo => ({
    kind: 'remote',
    hostname,
    reason,
  });
  for (const key of ['SSH_CONNECTION', 'SSH_CLIENT']) {
    if (input.env[key]?.trim()) return remote(`${key} is set on the server.`);
  }
  if (!loopback(input.bindHost))
    return remote(`Server is bound to non-loopback host ${input.bindHost}.`);

  if (input.platform === 'linux') {
    const virtual = probe(() => input.exec('systemd-detect-virt', []));
    const containers = new Set([
      'docker',
      'podman',
      'lxc',
      'lxc-libvirt',
      'systemd-nspawn',
      'openvz',
      'rkt',
      'proot',
      'pouch',
      'container-other',
    ]);
    if (virtual && virtual !== 'none' && !containers.has(virtual))
      return remote(`Linux virtualization detected: ${virtual}.`);

    // Container output can conceal the VM underneath, so also check hardware.
    const cpu = probe(() => input.readFile('/proc/cpuinfo'));
    if (/^flags\s*:.*\bhypervisor\b/im.test(cpu))
      return remote('Linux CPU reports the hypervisor flag.');

    for (const name of ['sys_vendor', 'product_name']) {
      const identity = probe(() => input.readFile(`/sys/class/dmi/id/${name}`));
      if (
        /amazon ec2|google|microsoft corporation|virtual machine|digitalocean|hetzner|qemu|\bkvm\b|vmware|virtualbox|xen/i.test(
          identity,
        )
      )
        return remote(`Linux VM/cloud hardware detected: ${identity}.`);
    }
  }
  return {
    kind: 'local',
    hostname,
    reason: 'Loopback binding; no SSH or VM/cloud indicators detected.',
  };
}
