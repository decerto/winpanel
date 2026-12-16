import { BlockList, isIPv4 } from 'node:net';
import { eq } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/index.js';
import { settings } from '../db/schema.js';
import { localAddresses } from '../tls/panel-certificate.js';
import { readPanelHostname } from '../tls/panel-hostname.js';

const PREFERRED_IPV4_KEY = 'network.preferredIpv4';

const carrierGradeNat = new BlockList();
carrierGradeNat.addSubnet('100.64.0.0', 10);

const linkLocal = new BlockList();
linkLocal.addSubnet('169.254.0.0', 16);

const nonPublic = new BlockList();
nonPublic.addSubnet('0.0.0.0', 8);
nonPublic.addSubnet('10.0.0.0', 8);
nonPublic.addSubnet('127.0.0.0', 8);
nonPublic.addSubnet('172.16.0.0', 12);
nonPublic.addSubnet('192.0.0.0', 24);
nonPublic.addSubnet('192.0.2.0', 24);
nonPublic.addSubnet('192.168.0.0', 16);
nonPublic.addSubnet('198.18.0.0', 15);
nonPublic.addSubnet('198.51.100.0', 24);
nonPublic.addSubnet('203.0.113.0', 24);
nonPublic.addSubnet('224.0.0.0', 3);

function suggestedServerIpv4(addresses: readonly string[]): string | null {
  const ipv4 = addresses.filter(isIPv4);
  const usable = ipv4.filter((address) => !linkLocal.check(address));
  const nonOverlay = usable.filter((address) => !carrierGradeNat.check(address));
  return nonOverlay.find((address) => !nonPublic.check(address))
    ?? nonOverlay[0]
    ?? usable[0]
    ?? ipv4[0]
    ?? null;
}

export function serverAddressInfo(db: DatabaseHandle, addresses = localAddresses()) {
  const row = db.db.select({ value: settings.value })
    .from(settings).where(eq(settings.key, PREFERRED_IPV4_KEY)).get();
  const preferredIpv4 = typeof row?.value === 'string' && isIPv4(row.value) ? row.value : null;
  const suggestedIpv4 = preferredIpv4 && addresses.includes(preferredIpv4)
    ? preferredIpv4
    : suggestedServerIpv4(addresses);
  return { preferredIpv4, suggestedIpv4 };
}

export function storePreferredServerIpv4(db: DatabaseHandle, ipv4: string | null): void {
  if (ipv4 === null) {
    db.db.delete(settings).where(eq(settings.key, PREFERRED_IPV4_KEY)).run();
    return;
  }

  db.db.insert(settings)
    .values({ key: PREFERRED_IPV4_KEY, value: ipv4 })
    .onConflictDoUpdate({ target: settings.key, set: { value: ipv4, updatedAt: new Date() } })
    .run();
}

export function advertisedServerHost(db: DatabaseHandle): string | null {
  return readPanelHostname(db) ?? serverAddressInfo(db).suggestedIpv4;
}