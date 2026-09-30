// Command whitelist — docs/specs/command-protocol.md §1.
// Adding a command requires changing the spec, SECURITY.md, the firmware whitelist and the vectors together.

export const COMMANDS = [
  { code: "STATUS", sms: "STA" },
  { code: "LOCATE", sms: "GPS" },
  { code: "LOCK", sms: "LCK" },
  { code: "UNLOCK", sms: "UNL" },
  { code: "MIRROR_FOLD", sms: "MFD" },
  { code: "MIRROR_UNFOLD", sms: "MUF" },
  { code: "ENGINE_START", sms: "EST" },
  { code: "ENGINE_STOP", sms: "ESP" },
] as const;

export type CommandCode = (typeof COMMANDS)[number]["code"];
export type SmsCode = (typeof COMMANDS)[number]["sms"];

export const COMMAND_CODES = COMMANDS.map((c) => c.code) as unknown as readonly [
  CommandCode,
  ...CommandCode[],
];
export const SMS_CODES = COMMANDS.map((c) => c.sms) as unknown as readonly [SmsCode, ...SmsCode[]];

export function isSmsCode(value: string): value is SmsCode {
  return (SMS_CODES as readonly string[]).includes(value);
}

export function smsCodeToCommand(sms: SmsCode): CommandCode {
  return (COMMANDS.find((c) => c.sms === sms) as (typeof COMMANDS)[number]).code;
}

export function commandToSmsCode(code: CommandCode): SmsCode {
  return (COMMANDS.find((c) => c.code === code) as (typeof COMMANDS)[number]).sms;
}
