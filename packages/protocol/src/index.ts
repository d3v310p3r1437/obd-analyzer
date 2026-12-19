export const PACKAGE_NAME = "@obda/protocol";

export {
  COMMANDS,
  COMMAND_CODES,
  SMS_CODES,
  commandToSmsCode,
  isSmsCode,
  smsCodeToCommand,
  type CommandCode,
  type SmsCode,
} from "./commands.js";
export { deriveUserKey } from "./keys.js";
export {
  SMS_MAX_LENGTH,
  SMS_REPLY_STATUSES,
  TS_WINDOW_S,
  encodeSms,
  encodeSmsReply,
  parseSms,
  parseSmsReply,
  verifySms,
  verifySmsReply,
  type KidRecord,
  type ParsedSms,
  type ParsedSmsReply,
  type SmsFields,
  type SmsRejectReason,
  type SmsReplyFields,
  type SmsReplyStatus,
  type SmsReplyVerifyResult,
  type SmsVerifyContext,
  type SmsVerifyResult,
} from "./sms.js";
export { CanonicalJsonError, canonicalJson } from "./canonical-json.js";
export {
  commandPayloadSchema,
  signCommand,
  verifyCommand,
  type CommandEnvelope,
  type CommandPayload,
  type CommandRejectReason,
  type CommandVerifyContext,
  type CommandVerifyResult,
} from "./mqtt.js";
export {
  STEP_UP_DOMAIN,
  STEP_UP_PUBLIC_KEY_BYTES,
  isStepUpPurpose,
  isValidStepUpPublicKey,
  signStepUp,
  stepUpCommandPurpose,
  stepUpMessage,
  stepUpPublicKey,
  stepUpSecretKeyFromSeed,
  stepUpSmsKeyPurpose,
  verifyStepUp,
  type StepUpFields,
} from "./step-up.js";
