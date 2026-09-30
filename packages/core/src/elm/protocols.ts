/** ELM327 protocol numbers (ATSP / ATDPN). */
export interface ProtocolInfo {
  id: number;
  name: string;
  can: boolean;
  /** CAN identifier size; undefined for non-CAN protocols. */
  idBits?: 11 | 29;
}

const PROTOCOLS: readonly ProtocolInfo[] = [
  { id: 1, name: "SAE J1850 PWM (41.6 kbaud)", can: false },
  { id: 2, name: "SAE J1850 VPW (10.4 kbaud)", can: false },
  { id: 3, name: "ISO 9141-2 (5 baud init, 10.4 kbaud)", can: false },
  { id: 4, name: "ISO 14230-4 KWP (5 baud init, 10.4 kbaud)", can: false },
  { id: 5, name: "ISO 14230-4 KWP (fast init, 10.4 kbaud)", can: false },
  { id: 6, name: "ISO 15765-4 CAN (11 bit ID, 500 kbaud)", can: true, idBits: 11 },
  { id: 7, name: "ISO 15765-4 CAN (29 bit ID, 500 kbaud)", can: true, idBits: 29 },
  { id: 8, name: "ISO 15765-4 CAN (11 bit ID, 250 kbaud)", can: true, idBits: 11 },
  { id: 9, name: "ISO 15765-4 CAN (29 bit ID, 250 kbaud)", can: true, idBits: 29 },
  { id: 0xa, name: "SAE J1939 CAN (29 bit ID, 250 kbaud)", can: true, idBits: 29 },
  { id: 0xb, name: "USER1 CAN (11 bit ID, 125 kbaud)", can: true, idBits: 11 },
  { id: 0xc, name: "USER2 CAN (11 bit ID, 50 kbaud)", can: true, idBits: 11 },
];

export function getProtocol(id: number): ProtocolInfo | undefined {
  return PROTOCOLS.find((p) => p.id === id);
}

/** Parses an ATDPN answer ("A6", "6", "A0"). Returns undefined for "not yet determined"/garbage. */
export function parseDpn(text: string): { protocol: ProtocolInfo; auto: boolean } | undefined {
  const m = /^(A?)([0-9A-C])$/i.exec(text.trim());
  if (!m) return undefined;
  const protocol = getProtocol(parseInt(m[2] as string, 16));
  return protocol ? { protocol, auto: m[1] !== "" } : undefined;
}
