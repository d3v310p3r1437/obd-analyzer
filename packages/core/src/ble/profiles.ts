import type { BleCharacteristicInfo, BleDeviceInfo } from "./link.js";

const BASE_SUFFIX = "-0000-1000-8000-00805f9b34fb";

/** Normalises a UUID: 16/32-bit short forms are expanded to the Bluetooth base UUID, all lower case. */
export function expandUuid(uuid: string): string {
  const u = uuid.trim().toLowerCase().replace(/^0x/, "");
  if (/^[0-9a-f]{4}$/.test(u)) return `0000${u}${BASE_SUFFIX}`;
  if (/^[0-9a-f]{8}$/.test(u)) return `${u}${BASE_SUFFIX}`;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(u)) return u;
  throw new RangeError(`invalid BLE UUID ${JSON.stringify(uuid)}`);
}

export interface KnownAdapterProfile {
  id: string;
  service: string;
  notify: string;
  write: string;
  note: string;
  /** False until confirmed with a real adapter (CLAUDE.md rule 5; P0-07). */
  verified: false;
}

/**
 * GATT layouts of common BLE ELM327/STN adapters, from public community knowledge.
 * Unknown adapters fall back to a heuristic, so a wrong entry here only affects ordering.
 */
export const KNOWN_ADAPTER_PROFILES: readonly KnownAdapterProfile[] = [
  {
    id: "fff0",
    service: "fff0",
    notify: "fff1",
    write: "fff2",
    note: "Common on vLinker / clone BLE adapters",
    verified: false,
  },
  {
    id: "ffe0",
    service: "ffe0",
    notify: "ffe1",
    write: "ffe1",
    note: "HM-10 style UART (single characteristic)",
    verified: false,
  },
  {
    id: "vgate-icar",
    service: "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
    notify: "bef8d6c9-9c21-4c9e-b632-bd58c1009f9f",
    write: "bef8d6c9-9c21-4c9e-b632-bd58c1009f9f",
    note: "Vgate iCar Pro BLE",
    verified: false,
  },
];

export interface GattProfile {
  serviceUuid: string;
  notifyUuid: string;
  writeUuid: string;
  writeWithResponse: boolean;
  source: "known" | "heuristic";
  profileId?: string;
  verified: false;
}

const canWrite = (c: BleCharacteristicInfo) => c.writeWithResponse || c.writeWithoutResponse;
const canNotify = (c: BleCharacteristicInfo) => c.notify || c.indicate;

/** Bluetooth SIG standard services (0x1800–0x18FF: GAP, GATT, device info, battery, ...). */
function isStandardService(uuid: string): boolean {
  return /^000018[0-9a-f]{2}-0000-1000-8000-00805f9b34fb$/.test(uuid);
}

function profileFrom(
  service: string,
  notify: BleCharacteristicInfo,
  write: BleCharacteristicInfo,
  source: GattProfile["source"],
  profileId?: string,
): GattProfile {
  return {
    serviceUuid: service,
    notifyUuid: expandUuid(notify.uuid),
    writeUuid: expandUuid(write.uuid),
    // Acknowledged writes when available: slower but no silently dropped commands.
    writeWithResponse: write.writeWithResponse,
    source,
    ...(profileId && { profileId }),
    verified: false,
  };
}

/** Chooses the serial-like characteristics of an ELM327/STN adapter, or null if none fit. */
export function selectGattProfile(chars: readonly BleCharacteristicInfo[]): GattProfile | null {
  const norm = chars.map((c) => ({ ...c, serviceUuid: expandUuid(c.serviceUuid), uuid: expandUuid(c.uuid) }));

  for (const p of KNOWN_ADAPTER_PROFILES) {
    const service = expandUuid(p.service);
    const notify = norm.find(
      (c) => c.serviceUuid === service && c.uuid === expandUuid(p.notify) && canNotify(c),
    );
    const write = norm.find(
      (c) => c.serviceUuid === service && c.uuid === expandUuid(p.write) && canWrite(c),
    );
    if (notify && write) return profileFrom(service, notify, write, "known", p.id);
  }

  const services = [...new Set(norm.map((c) => c.serviceUuid))].filter((s) => !isStandardService(s));
  for (const service of services) {
    const inService = norm.filter((c) => c.serviceUuid === service);
    const notify = inService.find(canNotify);
    const write = inService.find(canWrite);
    if (notify && write) return profileFrom(service, notify, write, "heuristic");
  }
  return null;
}

const NAME_RE = /obd|elm|v-?link|vgate|icar|viecar|konnwei|veepeak|carista|kiwi/i;
const KNOWN_SERVICES = new Set(KNOWN_ADAPTER_PROFILES.map((p) => expandUuid(p.service)));

/** Scan filter: shows likely OBD adapters first (the user can still pick any device). */
export function isLikelyObdAdapter(device: BleDeviceInfo): boolean {
  if (device.name && NAME_RE.test(device.name)) return true;
  return device.serviceUuids.some((u) => {
    try {
      return KNOWN_SERVICES.has(expandUuid(u));
    } catch {
      return false;
    }
  });
}
