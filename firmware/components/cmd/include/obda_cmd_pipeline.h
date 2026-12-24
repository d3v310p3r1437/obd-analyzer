/*
 * Remote command pipeline: SMS / MQTT message in -> verification -> replay protection -> per-kid
 * limits -> interlocks -> execution plan -> executor -> reply. SECURITY-REVIEW.
 *
 * Pure C, no I/O of its own. Everything outside the pipeline is a port (a struct of function
 * pointers): the store (keys, kid table, counters, cmd_id cache, limit history), the clocks, the
 * vehicle-state snapshot, the executor and the reply transport. The host tests drive it with an
 * in-memory store (obda_cmd_store_mem.h) and fakes; the device uses NVS + RTC memory
 * (obda_cmd_store_nvs.h) and the modem port.
 *
 * SMS (docs/specs/command-protocol.md section 3), per message:
 *   1. truncated or longer than 160 chars -> dropped;
 *   2. obda_sms_verify (format, kid, revoked, MAC in constant time, ctr > last_ctr, time window).
 *      Bad MACs are counted per sender number (obda_pipe_handle_sms_from; obda_cmd_limits.h), never per
 *      kid: a sender in its bad-MAC lockout, or an unproven sender while the global cap holds, is
 *      dropped before any MAC is computed. The kid is in clear text, so a per-kid lock would let anyone
 *      lock the owner out;
 *   3. ctr committed to the store before anything else (also for EXPIRED);
 *   4. per-kid rate limit (6 / 60 s, a refused command still counts), role, interlocks + plan;
 *   5. executor, interlock history, reply SMS to the kid's registered number (never the sender).
 *   No reply at all for FORMAT, UNKNOWN_KID, REVOKED, BAD_MAC, a locked kid and REPLAY: these
 *   are unauthenticated or already answered, and a reply would let anyone make the device spend
 *   SMS. Every other outcome is answered with the spec's status word; for a status other than OK
 *   the reply's data field carries the reason code (e.g. "1.R.LCK.150.PRECOND.SPEED_NOT_ZERO.<mac>").
 *
 * MQTT (section 4), per message on v1/dev/{device_id}/cmd:
 *   1. obda_mqtt_verify (signature against the pinned keys, schema, device, server counter,
 *      expiry). FORMAT, BAD_SIGNATURE and SCHEMA are dropped without a reply;
 *   2. REPLAY: the cmd_id is looked up in the cache of the last OBDA_PIPE_CMD_CACHE results and
 *      that result (command, counter, status and reason, no data) is published again with
 *      "replay":true; not found -> DENIED/REPLAY;
 *   3. a new counter is committed before anything else; a cmd_id already in the cache is never
 *      run twice (its result is published again);
 *   4. payload kid known and not revoked, then the ack, then rate limit, role, interlocks + plan,
 *      executor (params.garage_ack = true is the ENGINE_START garage acknowledgement);
 *   5. result on v1/dev/{device_id}/result, remembered in the cache.
 *
 * Kid table sync (section 9, proposal), per message on v1/dev/{device_id}/admin:
 *   1. obda_admin_verify (signature against the same pinned keys, kid_table schema, device,
 *      version, expiry). FORMAT, BAD_SIGNATURE and SCHEMA are dropped without an ack;
 *   2. STALE (older version), CURRENT (same version: nothing changes), WRONG_DEVICE and EXPIRED
 *      are answered and change nothing;
 *   3. before anything changes: a revoked kid listed as not revoked -> REJECTED/UNREVOKE, a known
 *      kid with another user_id, epoch or gen -> REJECTED/KID_CHANGED;
 *   4. the new table replaces the old one: a kid that stays keeps its SMS counter and rate window; a
 *      new kid starts at counter 0; a kid not listed is gone (UNKNOWN_KID). Every listed kid's SMS
 *      counter becomes max(its counter, ctr_floor) and the MQTT counter max(it, mqtt_ctr_floor), so a
 *      table re-sent after the counters were lost (NVS erased) does not make old messages valid again;
 *   5. stored as two commits, the kid table first, then its version (kid_table_ver): a power loss
 *      in between only lets the same version apply again. A failed store -> REJECTED/STORAGE, and
 *      RAM keeps what flash has;
 *   6. ack on v1/dev/{device_id}/admin_ack (obda_admin_ack_json, golden bytes in kid-table-v1.json).
 *   An admin message never runs a command and never reaches the bus.
 *   ack:    {"cmd":"LOCK","cmd_id":"<uuid>","ctr":N,"status":"RECEIVED","ts":N,"v":1}
 *   result: {"cmd":"LOCK","cmd_id":"<uuid>","ctr":N[,"data":{"key":int|bool,...}][,"reason":"CODE"]
 *            [,"replay":true],"status":"OK","ts":N,"v":1}
 *   Canonical JSON (docs/specs/command-protocol.md section 8, golden bytes in
 *   docs/specs/test-vectors/command-reply-v1.json): keys sorted, the data keys too, no spaces.
 *   cmd and ctr are the signed command's own values (for a cached result: those of the command
 *   it answered), so the backend can tie the reply to what it signed. status is one of the SMS
 *   status words (RECEIVED in the ack); data only with OK and at least one field, reason only
 *   without OK; ts is the device's unix time, 0 when its clock is not trusted (SECURITY-REVIEW).
 *
 * Time (section 10, SECURITY-REVIEW): the largest issued_at of any verified server message (command:
 * OK, EXPIRED, REPLAY; kid table: OK, CURRENT, STALE, EXPIRED) is kept on flash as time_floor. With
 * the monotonic time since it was seen it gives a lower bound of real time (obda_cmd_clock.h) that
 * makes every MQTT command and kid table past its expires_at EXPIRED, with or without a trusted
 * clock. The trusted clock (platform wall_s; ignored when it lags that bound by more than
 * OBDA_CLOCK_SLACK_S) is required for UNLOCK and ENGINE_START on both channels:
 * PRECOND/CLOCK_UNTRUSTED without it, after the role check and before the interlocks. An SMS UNL or
 * EST with ts = 0 is EXPIRED (obda_sms.h).
 *
 * Fail-safe: no keys, an unreadable kid table or a counter that could not be stored means nothing
 * runs. A counter that could not be stored stays in RAM and is noted in the volatile part
 * (unsaved_*): a warm restart puts it back, so a redelivery of that command is still a REPLAY. After a cold boot (RTC memory lost) the interlock history starts as lost (ENGINE_START
 * blocked for one start cooldown, no remote-start session) and the per-sender bad-MAC locks are gone
 * (they live in RTC memory only; a cold boot needs power to the device to be cut).
 *
 * Not thread-safe: call every function from one task (the modem task on the device).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "obda_admin.h"
#include "obda_cmd.h"
#include "obda_cmd_limits.h"
#include "obda_cmd_plan.h"
#include "obda_crypto.h"
#include "obda_err.h"
#include "obda_interlock.h"
#include "obda_mqtt_cmd.h"
#include "obda_profile.h"
#include "obda_sms.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OBDA_PIPE_MAX_KIDS 8u
#define OBDA_PIPE_CMD_CACHE 64u  /* spec section 4: the last 64 cmd_ids */
#define OBDA_PIPE_DATA_MAX 40u   /* reply data chars, [0-9A-Za-z.,:+_-] */
#define OBDA_PIPE_PHONE_MAX 16u  /* reply number for SMS, used only by the transport */
/* 2: cmd in the cmd_id cache (time_floor: absent = 0, same version). 3: kid gen, no lock_pending
 * (a version 2 kid table is converted on load: obda_pipe_kids_from_v2). */
#define OBDA_PIPE_STORE_VERSION 3u
#define OBDA_PIPE_SMS_REPLY_MAX OBDA_SMS_MAX_LEN
#define OBDA_PIPE_JSON_MAX 640u  /* ack / result payload */
#define OBDA_PIPE_FIELDS_MAX 8u  /* MQTT result data entries */
#define OBDA_PIPE_FIELD_KEY_MAX 32u /* [a-z0-9_]{1,32} */
#define OBDA_PIPE_TOPIC_MAX 96u

/*
 * Roles of the kid table (spec section 2 "role"). The numbers are a proposal (OWNER-ACTIONS,
 * P4-02 pipeline): anything else, including 0, may run nothing.
 */
#define OBDA_ROLE_NONE 0u
#define OBDA_ROLE_VIEWER 1u /* STATUS, LOCATE */
#define OBDA_ROLE_DRIVER 2u /* + LOCK, UNLOCK, MIRROR_FOLD, MIRROR_UNFOLD */
#define OBDA_ROLE_OWNER 3u  /* + ENGINE_START, ENGINE_STOP */

/* True when role may send cmd. False for NULL and unknown roles. */
bool obda_pipe_role_allows(uint8_t role, const obda_cmd_def_t *cmd);

/* ---- Persistent state ---- */

/* Keys provisioned at the factory (never in the repository): K_dev and the pinned server keys. */
typedef struct {
    uint8_t k_dev[OBDA_SMS_KEY_LEN];
    uint8_t server_pks[OBDA_MQTT_MAX_SERVER_KEYS][OBDA_CRYPTO_P256_PK_LEN];
    uint8_t server_pk_count; /* 1..OBDA_MQTT_MAX_SERVER_KEYS */
    char device_id[OBDA_SMS_ID_MAX + 1u];
} obda_pipe_keys_t;

/* One kid (spec section 2), changed only by signed admin messages (obda_pipe_handle_mqtt, admin topic). */
typedef struct {
    bool used;
    char kid[OBDA_SMS_KID_MAX + 1u];
    char user_id[OBDA_SMS_ID_MAX + 1u];
    uint32_t epoch;
    uint32_t gen;      /* key generation (spec section 2): K_user and the kid change when it is bumped */
    uint32_t last_ctr; /* SMS counter, strictly increasing */
    bool revoked;
    uint8_t role; /* OBDA_ROLE_* */
    char sms_to[OBDA_PIPE_PHONE_MAX + 1u]; /* where SMS replies go; personal data, never logged */
} obda_pipe_kid_t;

/* A kid table row as store version 2 kept it (NVS blob "kids"): only for the conversion on load. */
typedef struct {
    bool used;
    char kid[OBDA_SMS_KID_MAX + 1u];
    char user_id[OBDA_SMS_ID_MAX + 1u];
    uint32_t epoch;
    uint32_t last_ctr;
    bool revoked;
    uint8_t role;
    bool lock_pending;
    char sms_to[OBDA_PIPE_PHONE_MAX + 1u];
} obda_pipe_kid_v2_t;

/* Store version 2 rows -> version 3 rows: every field kept, gen = 0 (the derivation they were made with),
 * the old per-kid lock flag dropped. */
void obda_pipe_kids_from_v2(const obda_pipe_kid_v2_t in[OBDA_PIPE_MAX_KIDS], obda_pipe_kid_t out[OBDA_PIPE_MAX_KIDS]);

typedef struct {
    bool used;
    char cmd_id[OBDA_MQTT_CMD_ID_LEN + 1u];
    uint32_t ctr;      /* the answered command's server counter */
    uint8_t cmd;       /* obda_cmd_id_t of the answered command */
    uint8_t status;    /* obda_sms_status_t */
    uint8_t reason;    /* obda_pipe_reason_t */
    uint8_t il_reason; /* obda_il_reason_t, for OBDA_PIPE_R_INTERLOCK */
} obda_pipe_cache_entry_t;

/* Durable part (NVS): survives reboots and power loss. */
typedef struct {
    uint32_t version; /* OBDA_PIPE_STORE_VERSION */
    obda_pipe_kid_t kids[OBDA_PIPE_MAX_KIDS];
    uint32_t mqtt_last_ctr; /* last accepted server counter */
    obda_pipe_cache_entry_t cache[OBDA_PIPE_CMD_CACHE];
    uint8_t cache_next; /* ring position of the next insert */
    uint32_t kid_table_ver; /* version of the kid table (section 9); 0 = none synced yet */
    /* Largest issued_at of a verified server message (section 10); 0 = none yet. Only rises. */
    uint32_t time_floor;
} obda_pipe_durable_t;

/* save_durable parts (separate NVS entries: the counter is small and written before every run). */
#define OBDA_PIPE_SAVE_KIDS (1u << 0)  /* kid table with the SMS counters */
#define OBDA_PIPE_SAVE_MQTT (1u << 1)  /* mqtt_last_ctr */
#define OBDA_PIPE_SAVE_CACHE (1u << 2) /* cmd_id cache and cache_next */
#define OBDA_PIPE_SAVE_KVER (1u << 3)  /* kid_table_ver: saved only after the kid table it names */
#define OBDA_PIPE_SAVE_FLOOR (1u << 4) /* time_floor */
#define OBDA_PIPE_SAVE_ALL                                                                                             \
    (OBDA_PIPE_SAVE_KIDS | OBDA_PIPE_SAVE_MQTT | OBDA_PIPE_SAVE_CACHE | OBDA_PIPE_SAVE_KVER | OBDA_PIPE_SAVE_FLOOR)

/* Volatile part (RTC memory): survives deep sleep, lost on a cold boot. Times are the monotonic
 * millisecond clock, which restarts on a cold boot. Indexed like obda_pipe_durable_t.kids. */
typedef struct {
    uint32_t magic; /* written by the pipeline; anything else = lost */
    obda_rate_window_t rate[OBDA_PIPE_MAX_KIDS];
    obda_auth_senders_t senders; /* per-sender bad-MAC lockout and the global cap (SMS) */
    obda_il_history_t history;
    /* Counters that are in RAM but could not be stored (0 = none): put back by obda_pipe_init after
     * a warm restart, cleared by the next save of their part (section 10.7). */
    uint32_t unsaved_mqtt_ctr;
    uint32_t unsaved_sms_ctr[OBDA_PIPE_MAX_KIDS];
} obda_pipe_volatile_t;

#define OBDA_PIPE_VOLATILE_MAGIC 0x4F425033u /* "OBP3": 2 = unsaved counters, 3 = per-sender lockout */

typedef struct {
    void *user;
    /* OBDA_OK, or any error = no keys provisioned (the pipeline then refuses to start). */
    obda_err_t (*load_keys)(void *user, obda_pipe_keys_t *out);
    /* OBDA_OK; OBDA_ERR_NOT_FOUND = never written (empty kid table, counter 0, kid_table_ver 0;
     * a store written before the kid table sync has no kid_table_ver either: 0); any other
     * error = unreadable (the pipeline refuses to start rather than forget counters). */
    obda_err_t (*load_durable)(void *user, obda_pipe_durable_t *out);
    /* Must be on flash when it returns OBDA_OK (nvs_commit). parts = OBDA_PIPE_SAVE_* bits. */
    obda_err_t (*save_durable)(void *user, const obda_pipe_durable_t *state, uint32_t parts);
    /* True when the copy survived (deep-sleep wake), false after a cold boot. */
    bool (*load_volatile)(void *user, obda_pipe_volatile_t *out);
    void (*save_volatile)(void *user, const obda_pipe_volatile_t *state);
} obda_pipe_store_t;

/* ---- Other ports ---- */

typedef struct {
    void *user;
    /* Monotonic milliseconds, the clock of obda_power / obda_interlock (RTC, never wraps). */
    uint64_t (*mono_ms)(void *user);
    /* Unix seconds; returns true only when set from a trusted source (GNSS today; obda_cmd_clock.h). */
    bool (*wall_s)(void *user, uint32_t *now);
    /* Current vehicle-state snapshot. Leave a value zero (unknown) when it was not read. It may
     * read the car first (obda_vstate.h); mono_ms is read again after it returns, so readings
     * stamped during the call count as fresh. */
    void (*vehicle)(void *user, obda_il_vehicle_t *out);
} obda_pipe_platform_t;

typedef enum {
    OBDA_PIPE_CH_SMS = 0,
    OBDA_PIPE_CH_MQTT,
    OBDA_PIPE_CH_TIMER, /* the remote-start watchdog (obda_pipe_tick) */
} obda_pipe_channel_t;

typedef struct {
    const obda_cmd_def_t *cmd;
    const obda_cmd_plan_t *plan; /* NONE for STATUS/LOCATE, verified CAN steps otherwise */
    obda_pipe_channel_t channel;
} obda_pipe_exec_request_t;

/* One entry of the MQTT result's "data" object (an integer or a boolean). */
typedef struct {
    char key[OBDA_PIPE_FIELD_KEY_MAX + 1u]; /* [a-z0-9_]{1,32}, NUL-terminated, unique */
    bool is_bool;
    int64_t value; /* integer within +-(2^53 - 1); bool: 0 or 1 */
} obda_pipe_field_t;

typedef struct {
    /* OK, BUSY, UNSUPPORTED or ERROR; anything else counts as ERROR. */
    obda_sms_status_t status;
    /* SMS data of STATUS / LOCATE, e.g. "v12.6,L1,E0" or "47.9184,106.9177"; "" = none. Must
     * match [0-9A-Za-z.,:+_-]{0,40}, otherwise the reply is ERROR without data. */
    char data[OBDA_PIPE_DATA_MAX + 1u];
    /* The same data for the MQTT result, e.g. vbat_mv, locked, engine or lat_e7, lon_e7 (the
     * backend keeps location keys only with the user's consent). A bad entry makes it ERROR. */
    uint8_t field_count;
    obda_pipe_field_t fields[OBDA_PIPE_FIELDS_MAX];
} obda_pipe_exec_result_t;

typedef struct {
    void *user;
    /* Runs exactly the plan (the plan is the only way to reach the bus). out is zeroed first. */
    void (*execute)(void *user, const obda_pipe_exec_request_t *req, obda_pipe_exec_result_t *out);
} obda_pipe_executor_t;

typedef struct {
    void *user;
    /* Reply SMS to the kid's registered number (kid->sms_to), never to the sender. */
    obda_err_t (*send_sms)(void *user, const obda_pipe_kid_t *kid, const char *text, size_t len);
    /* QoS1 publish of a JSON payload. */
    obda_err_t (*publish)(void *user, const char *topic, const char *payload, size_t len);
} obda_pipe_reply_t;

/* ---- Outcome ---- */

typedef enum {
    OBDA_PIPE_R_NONE = 0,
    OBDA_PIPE_R_INTERLOCK,     /* see il_reason */
    OBDA_PIPE_R_EXPIRED,
    OBDA_PIPE_R_REPLAY,
    OBDA_PIPE_R_WRONG_DEVICE,
    OBDA_PIPE_R_UNKNOWN_KID,   /* MQTT: payload kid not in the table */
    OBDA_PIPE_R_REVOKED,       /* MQTT: payload kid revoked */
    OBDA_PIPE_R_ROLE,
    OBDA_PIPE_R_RATE_LIMITED,
    OBDA_PIPE_R_STORAGE,       /* the counter could not be stored: nothing ran */
    OBDA_PIPE_R_EXEC_FAILED,
    OBDA_PIPE_R_EXEC_BUSY,
    OBDA_PIPE_R_EXEC_UNSUPPORTED,
    OBDA_PIPE_R_CLOCK_UNTRUSTED, /* UNLOCK / ENGINE_START without a trusted clock (PRECOND) */
    OBDA_PIPE_R_COUNT
} obda_pipe_reason_t;

/* Reason code as sent in replies: the interlock reason name for OBDA_PIPE_R_INTERLOCK, "" for
 * NONE, otherwise e.g. "RATE_LIMITED". Never NULL. */
const char *obda_pipe_reason_code(obda_pipe_reason_t reason, obda_il_reason_t il_reason);

typedef enum {
    OBDA_PIPE_DROPPED = 0, /* nothing ran, nothing sent */
    OBDA_PIPE_REJECTED,    /* nothing ran, a reply with a non-OK status was sent (or attempted) */
    OBDA_PIPE_EXECUTED,    /* the plan was handed to the executor */
    OBDA_PIPE_RESENT,      /* MQTT duplicate: the cached result was published again */
    OBDA_PIPE_ADMIN,       /* verified admin message: answered on admin_ack (see admin_ack), nothing ran */
} obda_pipe_disposition_t;

typedef struct {
    obda_pipe_disposition_t disposition;
    obda_sms_status_t status;
    obda_pipe_reason_t reason;
    obda_il_reason_t il_reason;
    obda_sms_result_t sms_result;   /* verification result (SMS) */
    obda_mqtt_result_t mqtt_result; /* verification result (MQTT) */
    obda_admin_result_t admin_result; /* verification result (admin topic) */
    obda_admin_ack_t admin_ack;       /* ack status sent for an admin message (NONE = no ack) */
    obda_admin_reason_t admin_reason; /* reason of a REJECTED ack */
    bool reply_sent;                /* the reply port returned OBDA_OK */
} obda_pipe_outcome_t;

/* ---- Pipeline ---- */

typedef struct {
    obda_pipe_store_t store;
    obda_pipe_platform_t platform;
    obda_pipe_executor_t executor;
    obda_pipe_reply_t reply;
    const obda_il_config_t *config;   /* checked with obda_il_config_check */
    const obda_profile_t *profile;    /* NULL = no profile: body/engine commands UNSUPPORTED */
} obda_pipe_config_t;

typedef struct {
    bool ready;
    obda_pipe_config_t cfg;
    obda_pipe_keys_t keys;
    obda_pipe_durable_t durable;
    obda_pipe_volatile_t vol;
    bool cold_boot; /* the volatile part was lost at init */
    /* Lower-bound anchor (section 10.2): unix seconds and the monotonic ms when they were true. */
    uint32_t floor_anchor_s;
    uint64_t floor_anchor_ms;
    /* per-message scratch: one verification at a time */
    union {
        obda_mqtt_workspace_t cmd;
        obda_admin_workspace_t admin;
    } ws;
    obda_admin_table_t admin_table;
    obda_pipe_kid_t admin_kids[OBDA_PIPE_MAX_KIDS];
    obda_rate_window_t admin_rate[OBDA_PIPE_MAX_KIDS];
    /* HKDF(K_dev, "OBDA-v1", "sender-tag"): keys the 8-byte sender tags of the bad-MAC lockout. */
    uint8_t sender_key[OBDA_SMS_KEY_LEN];
    char text[OBDA_PIPE_JSON_MAX];
    char topic[OBDA_PIPE_TOPIC_MAX];
} obda_pipe_t;

/*
 * Loads keys, durable and volatile state. OBDA_ERR_INVALID_ARG for a missing port or a bad
 * config, OBDA_ERR_NOT_FOUND when no keys are provisioned, OBDA_ERR_PARSE when the stored
 * state is unreadable or inconsistent. On any error the pipeline stays not ready and every
 * message is dropped.
 */
obda_err_t obda_pipe_init(obda_pipe_t *pipe, const obda_pipe_config_t *cfg);

/* Wipes keys and state from RAM (the store keeps its copy). */
void obda_pipe_deinit(obda_pipe_t *pipe);

/*
 * One received SMS (text as the modem gave it, trimmed) from sender (the modem's originating address,
 * NUL-terminated; spoofable, so it is only the key of the bad-MAC lockout: never logged, stored or answered;
 * the device keeps a keyed 8-byte tag of it in RTC memory). NULL or "" = one shared "unknown sender"
 * bucket. out may be NULL.
 */
obda_pipe_disposition_t obda_pipe_handle_sms_from(obda_pipe_t *pipe, const char *sender, const char *text, size_t len,
                                                  bool truncated, obda_pipe_outcome_t *out);

/* obda_pipe_handle_sms_from with an unknown sender (tests and callers without the number). */
obda_pipe_disposition_t obda_pipe_handle_sms(obda_pipe_t *pipe, const char *text, size_t len, bool truncated,
                                             obda_pipe_outcome_t *out);

/* One received MQTT message: v1/dev/{device_id}/cmd (commands) or v1/dev/{device_id}/admin (kid
 * table sync, section 9). Other topics are dropped. */
obda_pipe_disposition_t obda_pipe_handle_mqtt(obda_pipe_t *pipe, const char *topic, size_t topic_len,
                                              const uint8_t *payload, size_t len, obda_pipe_outcome_t *out);

/*
 * Remote-start session watchdog (SECURITY.md section 2: ENGINE_START runs at most 15 min). Call
 * about once a second while the device is awake. Wraps obda_il_remote_tick: on STOP_NOW it builds
 * the profile's ENGINE_STOP plan, hands it to the executor and records ENGINE_STOP (no reply: the
 * server learns it from the state topic). OVERDUE_UNSAFE (standstill not confirmed) stops
 * nothing; the caller should raise an alert. *executed (may be NULL) tells whether the executor
 * ran. Returns OBDA_IL_RS_IDLE when the pipeline is not ready.
 */
obda_il_rs_action_t obda_pipe_tick(obda_pipe_t *pipe, bool *executed);

/*
 * Lower bound of real unix time at now_ms from the signed floor (section 10.2); 0 when no signed time
 * was seen or the pipeline is not ready. The device service passes it to obda_clock_set.
 */
uint32_t obda_pipe_time_lower_bound(const obda_pipe_t *pipe, uint64_t now_ms);

/*
 * Replaces the vehicle profile (NULL = none: body/engine commands UNSUPPORTED). The device
 * selects it after reading the VIN/CALID with the ignition on (obda_vident.h). Takes effect
 * with the next command or tick; works whether or not the pipeline is ready.
 */
void obda_pipe_set_profile(obda_pipe_t *pipe, const obda_profile_t *profile);

#ifdef __cplusplus
}
#endif
