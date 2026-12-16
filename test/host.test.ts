import { expect, it } from 'vitest';
import { detectHost, type HostDetectionInput } from '../src/server/host.js';

function detect(input: Partial<HostDetectionInput> = {}) {
  return detectHost({
    env: {},
    platform: 'linux',
    hostname: () => 'workstation',
    bindHost: '127.0.0.1',
    readFile: () => '',
    exec: () => 'none',
    ...input,
  });
}

it.each(['SSH_CONNECTION', 'SSH_CLIENT'])(
  'detects remote access from %s',
  (key) => {
    expect(detect({ env: { [key]: 'client server' } })).toMatchObject({
      kind: 'remote',
      hostname: 'workstation',
      reason: expect.stringContaining(key),
    });
  },
);

it.each(['0.0.0.0', '::', '192.168.1.2', 'example.test'])(
  'detects non-loopback binding %s',
  (bindHost) => {
    expect(detect({ bindHost })).toMatchObject({
      kind: 'remote',
      reason: expect.stringContaining(bindHost),
    });
  },
);

it.each([
  '127.0.0.1',
  '127.2.3.4',
  '::1',
  '[::1]',
  '::ffff:127.0.0.1',
  'localhost',
])('keeps loopback binding %s local', (bindHost) => {
  expect(detect({ bindHost }).kind).toBe('local');
});

it.each(['kvm', 'qemu', 'vmware', 'microsoft', 'oracle', 'xen', 'amazon'])(
  'detects Linux virtualization %s',
  (vm) => {
    expect(detect({ exec: () => vm })).toMatchObject({
      kind: 'remote',
      reason: expect.stringContaining(vm),
    });
  },
);

it.each([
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
])('does not treat the %s container alone as remote', (container) => {
  expect(detect({ exec: () => container }).kind).toBe('local');
});

it('falls back to the CPU hypervisor flag when the tool is unavailable', () => {
  expect(
    detect({
      exec: () => {
        throw new Error('ENOENT');
      },
      readFile: (path) =>
        path === '/proc/cpuinfo' ? 'flags : fpu sse hypervisor avx\n' : '',
    }),
  ).toMatchObject({
    kind: 'remote',
    reason: expect.stringContaining('hypervisor'),
  });
});

it.each([
  'Amazon EC2',
  'Google',
  'Microsoft Corporation',
  'Virtual Machine',
  'DigitalOcean',
  'Hetzner',
  'QEMU',
  'KVM',
  'VMware, Inc.',
  'VirtualBox',
  'Xen',
])('detects cloud/VM DMI identity %s even inside Docker', (vendor) => {
  for (const file of ['sys_vendor', 'product_name']) {
    expect(
      detect({
        exec: () => 'docker',
        readFile: (path) =>
          path === `/sys/class/dmi/id/${file}` ? vendor : '',
      }),
    ).toMatchObject({
      kind: 'remote',
      reason: expect.stringContaining(vendor),
    });
  }
});

it('checks CPU virtualization even inside Docker', () => {
  expect(
    detect({
      exec: () => 'docker',
      readFile: (path) =>
        path === '/proc/cpuinfo' ? 'flags : hypervisor' : '',
    }).kind,
  ).toBe('remote');
});

it('ignores empty SSH variables and ordinary physical hardware', () => {
  expect(
    detect({
      env: { SSH_CLIENT: '', SSH_CONNECTION: '' },
      readFile: () => 'Dell Inc.',
    }),
  ).toMatchObject({
    kind: 'local',
    hostname: 'workstation',
    reason: expect.any(String),
  });
});

it('continues to DMI when CPU access fails', () => {
  expect(
    detect({
      exec: () => {
        throw new Error('missing');
      },
      readFile: (path) => {
        if (path === '/proc/cpuinfo') throw new Error('EACCES');
        return path.endsWith('product_name') ? 'Virtual Machine' : '';
      },
    }).kind,
  ).toBe('remote');
});

it('never throws when every Linux probe fails', () => {
  expect(
    detect({
      exec: () => {
        throw new Error('missing');
      },
      readFile: () => {
        throw new Error('denied');
      },
    }).kind,
  ).toBe('local');
});

it('uses a fallback hostname when the OS hostname cannot be read', () => {
  expect(
    detect({
      hostname: () => {
        throw new Error('unavailable');
      },
    }),
  ).toMatchObject({
    kind: 'local',
    hostname: 'unknown host',
  });
});

it.each(['darwin', 'win32'])('does not run Linux probes on %s', (platform) => {
  expect(
    detect({
      platform,
      exec: () => {
        throw new Error('must not run');
      },
      readFile: () => 'Amazon EC2',
    }).kind,
  ).toBe('local');
});
