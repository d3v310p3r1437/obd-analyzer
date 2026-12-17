import { DTC_CODE_RE } from "@obda/dtc-kb";
import { z } from "zod";
import { POWER_STATES } from "../ports/devices.js";

/**
 * Device → server MQTT payloads, v1 (docs/specs/device-provisioning.md §5). JSON, snake_case keys like the
 * command protocol; integers only (no floats), so the firmware never formats a float. Unknown keys are
 * refused so a firmware/server mismatch is noticed instead of silently dropped.
 */

/** Device time, Unix seconds (u32 as in the command protocol), 2020-01-01 … 2100-01-01. */
const unixSeconds = z.number().int().min(1_577_836_800).max(4_102_444_800);
/** Battery voltage in millivolts; the hardware accepts 6–36 V input (PLAN §5.2), 0 = not measured. */
const batteryMv = z.number().int().min(0).max(40_000);

/** v1/dev/{device_id}/telemetry (QoS 0). */
export const telemetryMessageSchema = z
  .strictObject({
    v: z.literal(1),
    ts: unixSeconds,
    pwr: z.enum(POWER_STATES),
    vbat_mv: batteryMv,
    ign: z.boolean(),
    /** GNSS position in 1e-7 degrees (firmware `obda_gnss_fix_t`); both or neither. */
    lat_e7: z.number().int().min(-900_000_000).max(900_000_000).optional(),
    lon_e7: z.number().int().min(-1_800_000_000).max(1_800_000_000).optional(),
    spd_kmh: z.number().int().min(0).max(400).optional(),
    /** Stored DTCs read in this sample; absent = not read. */
    dtc: z.array(z.string().regex(DTC_CODE_RE)).max(64).optional(),
    /** LIS2DH12 motion wake since the previous sample. */
    motion: z.boolean().optional(),
    /** Engine coolant temperature (OBD PID 05 range). */
    coolant_c: z.number().int().min(-40).max(215).optional(),
  })
  .refine((m) => (m.lat_e7 === undefined) === (m.lon_e7 === undefined), {
    message: "lat_e7 and lon_e7 go together",
    path: ["lat_e7"],
  });
export type TelemetryMessage = z.output<typeof telemetryMessageSchema>;

export const DEVICE_EVENT_TYPES = ["last_gasp"] as const;

/** v1/dev/{device_id}/event (QoS 1). */
export const deviceEventSchema = z.strictObject({
  v: z.literal(1),
  ts: unixSeconds,
  type: z.enum(DEVICE_EVENT_TYPES),
  vbat_mv: batteryMv.optional(),
});
export type DeviceEvent = z.output<typeof deviceEventSchema>;
