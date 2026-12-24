import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../../../docs/specs/test-vectors/", import.meta.url));

function load<T>(name: string): T {
  return JSON.parse(readFileSync(dir + name, "utf8")) as T;
}

export interface SmsVectors {
  K_dev_hex: string;
  device_id: string;
  user_id: string;
  epoch: number;
  kid: string;
  K_user_hex: string;
  vectors: { cmd: string; ctr: number; ts: number; sms: string }[];
  key_derivation: { user_id: string; epoch: number; gen?: number; info?: string; K_user_hex: string }[];
  reply_vectors: { cmd: string; ctr: number; status: string; data: string; sms: string }[];
  negative_vectors: {
    name: string;
    sms: string;
    context: { last_ctr: number; revoked: boolean; clock_trusted: boolean; now: number };
    expect: string;
  }[];
  negative_reply_vectors: { name: string; sms: string; expect: string }[];
}

export interface MqttVectors {
  server_sk_hex: string;
  server_pk_hex: string;
  other_pk_hex: string;
  canonical_json: { input: unknown; canonical: string }[];
  vectors: { payload: Record<string, unknown>; canonical: string; sig: string; envelope: string }[];
  negative_vectors: {
    name: string;
    envelope: unknown;
    context: { device_id: string; last_ctr: number; clock_trusted: boolean; now: number };
    expect: string;
  }[];
}

export interface KidTableVectors {
  server_pk_hex: string;
  other_pk_hex: string;
  max_entries: number;
  max_envelope_bytes: number;
  vectors: {
    name: string;
    payload: Record<string, unknown>;
    canonical: string;
    sig: string;
    envelope: string;
  }[];
  negative_vectors: {
    name: string;
    envelope: unknown;
    context: { device_id: string; cur_ver: number; clock_trusted: boolean; now: number };
    expect: string;
  }[];
  as_command: {
    name: string;
    envelope: unknown;
    context: { device_id: string; last_ctr: number; clock_trusted: boolean; now: number };
    expect: string;
  };
  acks: { fields: Record<string, unknown>; json: string }[];
}

export const smsVectors = load<SmsVectors>("sms-v1.json");
export const mqttVectors = load<MqttVectors>("mqtt-v1.json");
export const kidTableVectors = load<KidTableVectors>("kid-table-v1.json");
