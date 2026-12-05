#ifndef RTMS_H
#define RTMS_H

#include "rtms_sdk.h"
#include "rtms_log.h"
#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <sstream>
#include <thread>
#include <mutex>
#include <vector>

// ============================================================================
// SDK API generation.
// RTMS_SDK_HAS_OPTIONS=1 when built against an options-API SDK, which
// adds rtms_sdk::set_option() (SRT transport, protobuf, application-layer
// encryption), on_chat_data(), rtms_metadata::channel_id and per-target AI
// interpreter user ids, and removes the 'ale' argument from config().
// CMake detects this from the headers; the fallback below covers IDEs and
// other build systems (MAX_AI_TARGET_NUM was introduced in the same release).
// ============================================================================
#ifndef RTMS_SDK_HAS_OPTIONS
#  if defined(MAX_AI_TARGET_NUM)
#    define RTMS_SDK_HAS_OPTIONS 1
#  else
#    define RTMS_SDK_HAS_OPTIONS 0
#  endif
#endif

using namespace std;
namespace rtms {

class Exception : public runtime_error {
public:
    Exception(int error_code, const string& message);

    int code() const noexcept;

private:
    int error_code_;
};

class Session {
public:
    explicit Session(const session_info& info);
    string sessionId() const;
    string streamId() const;
    string meetingId() const;

    int statTime() const;
    int status() const;
    bool isActive() const;
    bool isPaused() const;

private:
    string session_id_;
    string stream_id_;
    string meeting_id_;
    int stat_time_;
    int status_;
};

class Participant {
public:
    explicit Participant(const participant_info& info);
    Participant(int id, string name);

    int id() const;
    string name() const;

private:
    int id_;
    string name_;
};

class AiTargetLanguage {
public:
    explicit AiTargetLanguage(const ai_target_lan& atl);

    int lid() const;
    int toneId() const;
    string voiceId() const;
    string engine() const;
    // Participants this target language applies to (options-API SDK; empty otherwise).
    const vector<uint32_t>& userIds() const;

private:
    int lid_;
    int tone_id_;
    string voice_id_;
    string engine_;
    vector<uint32_t> user_ids_;
};

class AiInterpreter {
public:
    explicit AiInterpreter(const ai_interpreter& aii);

    int lid() const;
    uint64_t timestamp() const;
    int channelNum() const;
    int sampleRate() const;
    // Voice-clone consent flag reported by the SDK (options-API SDK; 0 otherwise).
    int voiceCloneConsent() const;
    const vector<AiTargetLanguage>& targets() const;

private:
    int lid_;
    uint64_t timestamp_;
    int channel_num_;
    int sample_rate_;
    int voice_clone_consent_;
    vector<AiTargetLanguage> targets_;
};

class Metadata {
public:
    // Builds from SDK metadata. Pointer fields are read defensively (bounded and,
    // on Linux, fault-safe).
    explicit Metadata(const rtms_metadata& metadata);

    string userName() const;
    int userId() const;
    // ZCC channel identifier (options-API SDK). ZCC audio/transcript carry no
    // user id; use channelId() to attribute speech. Empty when not provided.
    string channelId() const;
    uint64_t startTs() const;
    uint64_t endTs() const;
    const AiInterpreter& aiInterpreter() const;

private:
    string user_name_;
    int user_id_;
    string channel_id_;
    uint64_t start_ts_;
    uint64_t end_ts_;
    AiInterpreter ai_interpreter_;
};

// Copies a NUL-terminated C string from SDK-provided memory without crashing
// on invalid pointers. Returns "" for NULL/low addresses or unreadable memory
// and truncates at max_len bytes. Exposed for tests.
string safeCopyCString(const char* p, size_t max_len = 4096);

class BaseMediaParams {
public:
    BaseMediaParams();
    virtual ~BaseMediaParams() = default;

    void setContentType(int content_type);
    void setCodec(int codec);
    void setDataOpt(int data_opt);
    int contentType() const;
    int codec() const;
    int dataOpt() const;

protected:
    int content_type_;
    int codec_;
    int data_opt_;
};

// ============================================================================
// Protocol-level enums — single source of truth for all bindings.
// Values sourced from https://developers.zoom.us/docs/rtms/data-types/
// and verified against rtms_common.h where applicable.
// ============================================================================

// MEDIA_CONTENT_TYPE — shared by audio, video, deskshare, transcript
enum class MEDIA_CONTENT_TYPE {
    UNDEFINED   = 0,
    RTP         = 1,
    RAW_AUDIO   = 2,
    RAW_VIDEO   = 3,
    FILE_STREAM = 4,
    TEXT        = 5,
};

// MEDIA_PAYLOAD_TYPE — codec identifiers (shared by audio and video)
enum class MEDIA_PAYLOAD_TYPE {
    UNDEFINED = 0,
    L16       = 1,
    G711      = 2,
    G722      = 3,
    OPUS      = 4,
    JPG       = 5,
    PNG       = 6,
    H264      = 7,
};

// AUDIO_SAMPLE_RATE
enum class AUDIO_SAMPLE_RATE {
    SR_8K  = 0,
    SR_16K = 1,
    SR_32K = 2,
    SR_48K = 3,
};

// AUDIO_CHANNEL
enum class AUDIO_CHANNEL {
    MONO   = 1,
    STEREO = 2,
};

// MEDIA_RESOLUTION — for video and deskshare
enum class MEDIA_RESOLUTION {
    SD  = 1,
    HD  = 2,
    FHD = 3,
    QHD = 4,
};

// MEDIA_DATA_OPTION — audio and video stream delivery modes
// Note: VIDEO_SINGLE_INDIVIDUAL_STREAM is also known as VIDEO_MIXED_SPEAKER_VIEW in older SDK docs.
enum class MEDIA_DATA_OPTION {
    UNDEFINED                      = 0,
    AUDIO_MIXED_STREAM             = 1,
    AUDIO_MULTI_STREAMS            = 2,
    VIDEO_SINGLE_ACTIVE_STREAM     = 3,
    VIDEO_SINGLE_INDIVIDUAL_STREAM = 4,
    VIDEO_MIXED_GALLERY_VIEW       = 5,
};

// MEDIA_DATA_TYPE — bitmask of media stream types
// SDK_ALL = 0x1<<5 = 32 (matches rtms_common.h sdk_type::SDK_ALL)
enum class MEDIA_DATA_TYPE {
    UNDEFINED  = 0,
    AUDIO      = 1,
    VIDEO      = 2,
    DESKSHARE  = 4,
    TRANSCRIPT = 8,
    CHAT       = 16,
    ALL        = 32,
};

// SESSION_STATE
enum class SESSION_STATE {
    INACTIVE   = 0,
    INITIALIZE = 1,
    STARTED    = 2,
    PAUSED     = 3,
    RESUMED    = 4,
    STOPPED    = 5,
};

// STREAM_STATE
enum class STREAM_STATE {
    INACTIVE    = 0,
    ACTIVE      = 1,
    INTERRUPTED = 2,
    TERMINATING = 3,
    TERMINATED  = 4,
    PAUSED      = 5,
    RESUMED     = 6,
};

// EVENT_TYPE — standard meeting events for subscribeEvent
enum class EVENT_TYPE {
        UNDEFINED                    = 0,
        FIRST_PACKET_TIMESTAMP       = 1,
        ACTIVE_SPEAKER_CHANGE        = 2,
        PARTICIPANT_JOIN             = 3,
        PARTICIPANT_LEAVE            = 4,
        SHARING_START                = 5,
        SHARING_STOP                 = 6,
        MEDIA_CONNECTION_INTERRUPTED = 7,
        PARTICIPANT_VIDEO_ON         = 8,
        PARTICIPANT_VIDEO_OFF        = 9,
        // ZCC voice events (kept here for backward compatibility).
        // Deprecated: these overlap meeting events numerically (event types are
        // only unique within a product). Use ZCC_VOICE_EVENT_TYPE or EVENT_CODE.
        CONSUMER_ANSWERED            = 8,
        CONSUMER_END                 = 9,
        USER_ANSWERED                = 10,
        USER_END                     = 11,
        USER_HOLD                    = 12,
        USER_UNHOLD                  = 13,
        // Private chat group events (meeting chat, options-API SDK). Declared after
        // the ZCC entries so existing name lookups by value are unchanged.
        CHAT_GROUP_CREATE               = 10,
        CHAT_GROUP_DELETE               = 11,
        CHAT_GROUP_MEMBERS_ADD          = 12,
        CHAT_GROUP_MEMBERS_DELETE       = 13,
        CHAT_GROUP_MEMBER_STATUS_UPDATE = 14,
};


// ZCC_VOICE_EVENT_TYPE — Zoom Contact Center voice events
enum class ZCC_VOICE_EVENT_TYPE {
    UNDEFINED                      = 0,
    CONSUMER_ANSWERED              = 8,
    CONSUMER_END                   = 9,
    USER_ANSWERED                  = 10,
    USER_END                       = 11,
    USER_HOLD                      = 12,
    USER_UNHOLD                    = 13,
    MONITOR_STARTED                = 14,
    MONITOR_TRANSITIONED           = 15,
    MONITOR_ENDED                  = 16,
    TAKEOVER_STARTED               = 17,
    TRANSFER_INITIATED             = 18,
    TRANSFER_CANCELED              = 19,
    TRANSFER_ACCEPTED              = 20,
    TRANSFER_COMPLETED             = 21,
    TRANSFER_REJECTED              = 22,
    TRANSFER_TIMEOUT               = 23,
    CONFERENCE_CANCELED            = 24,
    CONFERENCE_PARTICIPANT_CANCELED = 25,
    CONFERENCE_PARTICIPANT_INVITED = 26,
    CONFERENCE_PARTICIPANT_REJECTED = 27,
    CONFERENCE_PARTICIPANT_TIMEOUT = 28,
    CONFERENCE_PARTICIPANT_LEFT    = 29,
    FLOW_ENTER                     = 30,
    FLOW_EXIT                      = 31,
    DTMF_STARTED                   = 32,
    DTMF_ENDED                     = 33,
    QUEUE_WAITING                  = 34,
};

// EVENT_CODE — globally unique event codes.
// Unlike EVENT_TYPE / ZCC_VOICE_EVENT_TYPE (unique only within a product),
// codes are namespaced by range: common 0-999, meeting 1000-1999, ZCC voice
// 2000-2999, Zoom Phone 3000-3999.
// ZCC: code = ZCC_VOICE_EVENT_TYPE value + 1992.
enum class EVENT_CODE {
    UNDEFINED                                   = 0,
    FIRST_PACKET_TIMESTAMP                      = 1,
    MEDIA_CONNECTION_INTERRUPTED                = 2,
    VIDEO_SUBSCRIPTION_TERMINATED_BY_USER_LEAVE = 3,
    MEDIA_DATA_USER_INFO                        = 4,
    MEETING_ACTIVE_SPEAKER_CHANGE               = 1000,
    MEETING_PARTICIPANT_JOIN                    = 1001,
    MEETING_PARTICIPANT_LEAVE                   = 1002,
    MEETING_SHARING_START                       = 1003,
    MEETING_SHARING_STOP                        = 1004,
    MEETING_PARTICIPANT_VIDEO_ON                = 1005,
    MEETING_PARTICIPANT_VIDEO_OFF               = 1006,
    MEETING_CHAT_GROUP_CREATE                   = 1007,
    MEETING_CHAT_GROUP_DELETE                   = 1008,
    MEETING_CHAT_GROUP_MEMBERS_ADD              = 1009,
    MEETING_CHAT_GROUP_MEMBERS_DELETE           = 1010,
    MEETING_CHAT_GROUP_MEMBER_STATUS_UPDATE     = 1011,
    ZCC_VOICE_CONSUMER_ANSWERED                 = 2000,
    ZCC_VOICE_CONSUMER_END                      = 2001,
    ZCC_VOICE_USER_ANSWERED                     = 2002,
    ZCC_VOICE_USER_END                          = 2003,
    ZCC_VOICE_USER_HOLD                         = 2004,
    ZCC_VOICE_USER_UNHOLD                       = 2005,
    ZCC_VOICE_MONITOR_STARTED                   = 2006,
    ZCC_VOICE_MONITOR_TRANSITIONED              = 2007,
    ZCC_VOICE_MONITOR_ENDED                     = 2008,
    ZCC_VOICE_TAKEOVER_STARTED                  = 2009,
    ZCC_VOICE_TRANSFER_INITIATED                = 2010,
    ZCC_VOICE_TRANSFER_CANCELED                 = 2011,
    ZCC_VOICE_TRANSFER_ACCEPTED                 = 2012,
    ZCC_VOICE_TRANSFER_COMPLETED                = 2013,
    ZCC_VOICE_TRANSFER_REJECTED                 = 2014,
    ZCC_VOICE_TRANSFER_TIMEOUT                  = 2015,
    ZCC_VOICE_CONFERENCE_CANCELED               = 2016,
    ZCC_VOICE_CONFERENCE_PARTICIPANT_CANCELED   = 2017,
    ZCC_VOICE_CONFERENCE_PARTICIPANT_INVITED    = 2018,
    ZCC_VOICE_CONFERENCE_PARTICIPANT_REJECTED   = 2019,
    ZCC_VOICE_CONFERENCE_PARTICIPANT_TIMEOUT    = 2020,
    ZCC_VOICE_CONFERENCE_PARTICIPANT_LEFT       = 2021,
    ZCC_VOICE_FLOW_ENTER                        = 2022,
    ZCC_VOICE_FLOW_EXIT                         = 2023,
    ZCC_VOICE_DTMF_STARTED                      = 2024,
    ZCC_VOICE_DTMF_ENDED                        = 2025,
    ZCC_VOICE_QUEUE_WAITING                     = 2026,
    ZP_CALL_INFO_UPDATED                        = 3000,
    ZP_CALL_HOLD                                = 3001,
    ZP_CALL_RESUME                              = 3002,
    ZP_CALL_TRANSFER_COMPLETED                  = 3003,
};

// TRANSPORT_PROTOCOL — media/data transport (set_option).
// The SDK accepts only WEBSOCKET and SRT.
enum class TRANSPORT_PROTOCOL {
    WEBSOCKET = 1,
    SRT       = 5,
};

// MESSAGE_FORMAT — SDK <-> server message encoding (set_option).
enum class MESSAGE_FORMAT {
    JSON     = 1,
    PROTOBUF = 2,
};

#if RTMS_SDK_HAS_OPTIONS
// Keep wrapper enums in lock-step with the SDK header.
static_assert((int)EVENT_CODE::UNDEFINED == (int)::RTMS_EVENT_CODE_UNDEFINED);
static_assert((int)EVENT_CODE::FIRST_PACKET_TIMESTAMP == (int)::RTMS_EVENT_CODE_FIRST_PACKET_TIMESTAMP);
static_assert((int)EVENT_CODE::MEDIA_CONNECTION_INTERRUPTED == (int)::RTMS_EVENT_CODE_MEDIA_CONNECTION_INTERRUPTED);
static_assert((int)EVENT_CODE::VIDEO_SUBSCRIPTION_TERMINATED_BY_USER_LEAVE == (int)::RTMS_EVENT_CODE_VIDEO_SUBSCRIPTION_TERMINATED_BY_USER_LEAVE);
static_assert((int)EVENT_CODE::MEDIA_DATA_USER_INFO == (int)::RTMS_EVENT_CODE_MEDIA_DATA_USER_INFO);
static_assert((int)EVENT_CODE::MEETING_ACTIVE_SPEAKER_CHANGE == (int)::RTMS_EVENT_CODE_MEETING_ACTIVE_SPEAKER_CHANGE);
static_assert((int)EVENT_CODE::MEETING_PARTICIPANT_JOIN == (int)::RTMS_EVENT_CODE_MEETING_PARTICIPANT_JOIN);
static_assert((int)EVENT_CODE::MEETING_PARTICIPANT_LEAVE == (int)::RTMS_EVENT_CODE_MEETING_PARTICIPANT_LEAVE);
static_assert((int)EVENT_CODE::MEETING_SHARING_START == (int)::RTMS_EVENT_CODE_MEETING_SHARING_START);
static_assert((int)EVENT_CODE::MEETING_SHARING_STOP == (int)::RTMS_EVENT_CODE_MEETING_SHARING_STOP);
static_assert((int)EVENT_CODE::MEETING_PARTICIPANT_VIDEO_ON == (int)::RTMS_EVENT_CODE_MEETING_PARTICIPANT_VIDEO_ON);
static_assert((int)EVENT_CODE::MEETING_PARTICIPANT_VIDEO_OFF == (int)::RTMS_EVENT_CODE_MEETING_PARTICIPANT_VIDEO_OFF);
static_assert((int)EVENT_CODE::MEETING_CHAT_GROUP_CREATE == (int)::RTMS_EVENT_CODE_MEETING_CHAT_GROUP_CREATE);
static_assert((int)EVENT_CODE::MEETING_CHAT_GROUP_DELETE == (int)::RTMS_EVENT_CODE_MEETING_CHAT_GROUP_DELETE);
static_assert((int)EVENT_CODE::MEETING_CHAT_GROUP_MEMBERS_ADD == (int)::RTMS_EVENT_CODE_MEETING_CHAT_GROUP_MEMBERS_ADD);
static_assert((int)EVENT_CODE::MEETING_CHAT_GROUP_MEMBERS_DELETE == (int)::RTMS_EVENT_CODE_MEETING_CHAT_GROUP_MEMBERS_DELETE);
static_assert((int)EVENT_CODE::MEETING_CHAT_GROUP_MEMBER_STATUS_UPDATE == (int)::RTMS_EVENT_CODE_MEETING_CHAT_GROUP_MEMBER_STATUS_UPDATE);
static_assert((int)EVENT_CODE::ZCC_VOICE_CONSUMER_ANSWERED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_CONSUMER_ANSWERED);
static_assert((int)EVENT_CODE::ZCC_VOICE_CONSUMER_END == (int)::RTMS_EVENT_CODE_ZCC_VOICE_CONSUMER_END);
static_assert((int)EVENT_CODE::ZCC_VOICE_USER_ANSWERED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_USER_ANSWERED);
static_assert((int)EVENT_CODE::ZCC_VOICE_USER_END == (int)::RTMS_EVENT_CODE_ZCC_VOICE_USER_END);
static_assert((int)EVENT_CODE::ZCC_VOICE_USER_HOLD == (int)::RTMS_EVENT_CODE_ZCC_VOICE_USER_HOLD);
static_assert((int)EVENT_CODE::ZCC_VOICE_USER_UNHOLD == (int)::RTMS_EVENT_CODE_ZCC_VOICE_USER_UNHOLD);
static_assert((int)EVENT_CODE::ZCC_VOICE_MONITOR_STARTED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_MONITOR_STARTED);
static_assert((int)EVENT_CODE::ZCC_VOICE_MONITOR_TRANSITIONED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_MONITOR_TRANSITIONED);
static_assert((int)EVENT_CODE::ZCC_VOICE_MONITOR_ENDED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_MONITOR_ENDED);
static_assert((int)EVENT_CODE::ZCC_VOICE_TAKEOVER_STARTED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_TAKEOVER_STARTED);
static_assert((int)EVENT_CODE::ZCC_VOICE_TRANSFER_INITIATED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_TRANSFER_INITIATED);
static_assert((int)EVENT_CODE::ZCC_VOICE_TRANSFER_CANCELED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_TRANSFER_CANCELED);
static_assert((int)EVENT_CODE::ZCC_VOICE_TRANSFER_ACCEPTED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_TRANSFER_ACCEPTED);
static_assert((int)EVENT_CODE::ZCC_VOICE_TRANSFER_COMPLETED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_TRANSFER_COMPLETED);
static_assert((int)EVENT_CODE::ZCC_VOICE_TRANSFER_REJECTED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_TRANSFER_REJECTED);
static_assert((int)EVENT_CODE::ZCC_VOICE_TRANSFER_TIMEOUT == (int)::RTMS_EVENT_CODE_ZCC_VOICE_TRANSFER_TIMEOUT);
static_assert((int)EVENT_CODE::ZCC_VOICE_CONFERENCE_CANCELED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_CONFERENCE_CANCELED);
static_assert((int)EVENT_CODE::ZCC_VOICE_CONFERENCE_PARTICIPANT_CANCELED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_CONFERENCE_PARTICIPANT_CANCELED);
static_assert((int)EVENT_CODE::ZCC_VOICE_CONFERENCE_PARTICIPANT_INVITED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_CONFERENCE_PARTICIPANT_INVITED);
static_assert((int)EVENT_CODE::ZCC_VOICE_CONFERENCE_PARTICIPANT_REJECTED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_CONFERENCE_PARTICIPANT_REJECTED);
static_assert((int)EVENT_CODE::ZCC_VOICE_CONFERENCE_PARTICIPANT_TIMEOUT == (int)::RTMS_EVENT_CODE_ZCC_VOICE_CONFERENCE_PARTICIPANT_TIMEOUT);
static_assert((int)EVENT_CODE::ZCC_VOICE_CONFERENCE_PARTICIPANT_LEFT == (int)::RTMS_EVENT_CODE_ZCC_VOICE_CONFERENCE_PARTICIPANT_LEFT);
static_assert((int)EVENT_CODE::ZCC_VOICE_FLOW_ENTER == (int)::RTMS_EVENT_CODE_ZCC_VOICE_FLOW_ENTER);
static_assert((int)EVENT_CODE::ZCC_VOICE_FLOW_EXIT == (int)::RTMS_EVENT_CODE_ZCC_VOICE_FLOW_EXIT);
static_assert((int)EVENT_CODE::ZCC_VOICE_DTMF_STARTED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_DTMF_STARTED);
static_assert((int)EVENT_CODE::ZCC_VOICE_DTMF_ENDED == (int)::RTMS_EVENT_CODE_ZCC_VOICE_DTMF_ENDED);
static_assert((int)EVENT_CODE::ZCC_VOICE_QUEUE_WAITING == (int)::RTMS_EVENT_CODE_ZCC_VOICE_QUEUE_WAITING);
static_assert((int)EVENT_CODE::ZP_CALL_INFO_UPDATED == (int)::RTMS_EVENT_CODE_ZP_CALL_INFO_UPDATED);
static_assert((int)EVENT_CODE::ZP_CALL_HOLD == (int)::RTMS_EVENT_CODE_ZP_CALL_HOLD);
static_assert((int)EVENT_CODE::ZP_CALL_RESUME == (int)::RTMS_EVENT_CODE_ZP_CALL_RESUME);
static_assert((int)EVENT_CODE::ZP_CALL_TRANSFER_COMPLETED == (int)::RTMS_EVENT_CODE_ZP_CALL_TRANSFER_COMPLETED);
static_assert((int)TRANSPORT_PROTOCOL::WEBSOCKET == (int)::WEBSOCKET);
static_assert((int)TRANSPORT_PROTOCOL::SRT == (int)::SRT);
static_assert((int)MESSAGE_FORMAT::JSON == (int)::RTMS_MESSAGE_FORMAT_JSON);
static_assert((int)MESSAGE_FORMAT::PROTOBUF == (int)::RTMS_MESSAGE_FORMAT_PROTOBUF);
static_assert((int)EVENT_TYPE::CHAT_GROUP_CREATE == (int)::CHAT_GROUP_CREATE);
static_assert((int)EVENT_TYPE::CHAT_GROUP_MEMBER_STATUS_UPDATE == (int)::CHAT_GROUP_MEMBER_STATUS_UPDATE);
static_assert((int)EVENT_TYPE::PARTICIPANT_VIDEO_OFF == (int)::PARTICIPANT_VIDEO_OFF);
#endif

// MESSAGE_TYPE — WebSocket protocol message types
enum class MESSAGE_TYPE {
    UNDEFINED                = 0,
    SIGNALING_HAND_SHAKE_REQ = 1,
    SIGNALING_HAND_SHAKE_RESP = 2,
    DATA_HAND_SHAKE_REQ      = 3,
    DATA_HAND_SHAKE_RESP     = 4,
    EVENT_SUBSCRIPTION       = 5,
    EVENT_UPDATE             = 6,
    CLIENT_READY_ACK         = 7,
    STREAM_STATE_UPDATE      = 8,
    SESSION_STATE_UPDATE     = 9,
    SESSION_STATE_REQ        = 10,
    SESSION_STATE_RESP       = 11,
    KEEP_ALIVE_REQ           = 12,
    KEEP_ALIVE_RESP          = 13,
    MEDIA_DATA_AUDIO         = 14,
    MEDIA_DATA_VIDEO         = 15,
    MEDIA_DATA_SHARE         = 16,
    MEDIA_DATA_TRANSCRIPT    = 17,
    MEDIA_DATA_CHAT          = 18,
    STREAM_STATE_REQ         = 19,
    STREAM_STATE_RESP        = 20,
    STREAM_CLOSE_REQ         = 21,
    STREAM_CLOSE_RESP        = 22,
    META_DATA_AUDIO          = 23,
    META_DATA_VIDEO          = 24,
    META_DATA_SHARE          = 25,
    META_DATA_TRANSCRIPT     = 26,
    META_DATA_CHAT           = 27,
    VIDEO_SUBSCRIPTION_REQ   = 28,
    VIDEO_SUBSCRIPTION_RESP  = 29,
};

// STOP_REASON — reasons for stream termination
enum class STOP_REASON {
    UNDEFINED                              = 0,
    HOST_TRIGGERED                         = 1,
    USER_TRIGGERED                         = 2,
    USER_LEFT                              = 3,
    USER_EJECTED                           = 4,
    HOST_DISABLED_APP                      = 5,
    MEETING_ENDED                          = 6,
    STREAM_CANCELED                        = 7,
    STREAM_REVOKED                         = 8,
    ALL_APPS_DISABLED                      = 9,
    INTERNAL_EXCEPTION                     = 10,
    CONNECTION_TIMEOUT                     = 11,
    INSTANCE_CONNECTION_INTERRUPTED        = 12,
    SIGNAL_CONNECTION_INTERRUPTED          = 13,
    DATA_CONNECTION_INTERRUPTED            = 14,
    SIGNAL_CONNECTION_CLOSED_ABNORMALLY    = 15,
    DATA_CONNECTION_CLOSED_ABNORMALLY      = 16,
    EXIT_SIGNAL                            = 17,
    AUTHENTICATION_FAILURE                 = 18,
    AWAIT_RECONNECTION_TIMEOUT             = 19,
    RECEIVER_REQUEST_CLOSE                 = 20,
    CUSTOMER_DISCONNECTED                  = 21,
    AGENT_DISCONNECTED                     = 22,
    ADMIN_DISABLED_APP                     = 23,
    KEEP_ALIVE_TIMEOUT                     = 24,
    MANUAL_API_TRIGGERED                   = 25,
    STREAMING_NOT_SUPPORTED                = 26,
};

// TRANSCRIPT_LANGUAGE — source language IDs for transcript configuration.
// Use NONE (-1) to enable automatic language detection (LID).
enum class TRANSCRIPT_LANGUAGE {
    NONE                = -1,
    ARABIC              = 0,
    BENGALI             = 1,
    CANTONESE           = 2,
    CATALAN             = 3,
    CHINESE_SIMPLIFIED  = 4,
    CHINESE_TRADITIONAL = 5,
    CZECH               = 6,
    DANISH              = 7,
    DUTCH               = 8,
    ENGLISH             = 9,
    ESTONIAN            = 10,
    FINNISH             = 11,
    FRENCH_CANADA       = 12,
    FRENCH_FRANCE       = 13,
    GERMAN              = 14,
    HEBREW              = 15,
    HINDI               = 16,
    HUNGARIAN           = 17,
    INDONESIAN          = 18,
    ITALIAN             = 19,
    JAPANESE            = 20,
    KOREAN              = 21,
    MALAY               = 22,
    PERSIAN             = 23,
    POLISH              = 24,
    PORTUGUESE          = 25,
    ROMANIAN            = 26,
    RUSSIAN             = 27,
    SPANISH             = 28,
    SWEDISH             = 29,
    TAGALOG             = 30,
    TAMIL               = 31,
    TELUGU              = 32,
    THAI                = 33,
    TURKISH             = 34,
    UKRAINIAN           = 35,
    VIETNAMESE          = 36,
};

class TranscriptParams : public BaseMediaParams {
public:
    TranscriptParams();

    void setSrcLanguage(int src_language);
    void setEnableLid(bool enable_lid);
    int srcLanguage() const;
    bool enableLid() const;

    transcript_parameters toNative() const;

private:
    int src_language_;
    bool enable_lid_;
};

class DeskshareParams : public BaseMediaParams {
public:
        DeskshareParams();
        DeskshareParams(int content_type, int codec, int resolution, int fps);
        void setResolution(int resolution);
        void setFps(int fps);
        int resolution() const;
        int fps() const;

        /**
         * Validate deskshare parameters for consistency
         * Throws std::invalid_argument if parameters are invalid or incompatible
         */
        void validate() const;

        ds_parameters toNative() const;

private:
        int resolution_;
        int fps_;
};


class AudioParams : public BaseMediaParams {
public:
    /**
     * Default constructor with sensible defaults:
     * - contentType: RAW_AUDIO (2)
     * - codec: OPUS (4)
     * - sampleRate: SR_48K (3)
     * - channel: STEREO (2)
     * - dataOpt: AUDIO_MULTI_STREAMS (2) - enables per-participant audio with userId
     * - duration: 20 ms
     * - frameSize: 960 samples (48kHz × 20ms)
     */
    AudioParams();
    AudioParams(int content_type, int codec, int sample_rate, int channel, int data_opt, int duration, int frame_size);

    void setSampleRate(int sample_rate);
    void setChannel(int channel);
    void setDuration(int duration);
    void setFrameSize(int frame_size);
    int sampleRate() const;
    int channel() const;
    int duration() const;
    int frameSize() const;

    /**
     * Validate audio parameters for consistency
     * Throws std::invalid_argument if parameters are invalid or incompatible
     */
    void validate() const;

    audio_parameters toNative() const;

private:
    int sample_rate_;
    int channel_;
    int duration_;
    int frame_size_;
};

class VideoParams : public BaseMediaParams {
public:
    VideoParams();
    VideoParams(int content_type, int codec, int resolution, int data_opt, int fps);
    void setResolution(int resolution);
    void setFps(int fps);
    int resolution() const;
    int fps() const;

    /**
     * Validate video parameters for consistency
     * Throws std::invalid_argument if parameters are invalid or incompatible
     * - JPG/PNG codecs require fps <= 5
     * - H264 codec allows fps up to 30
     */
    void validate() const;

    video_parameters toNative() const;

private:
    int resolution_;
    int fps_;
};

class MediaParams {
    public:
        MediaParams();
        ~MediaParams();

        MediaParams& operator=(const MediaParams& other) {
            if (this != &other) {
                if (other.hasAudioParams()) {
                    audio_params_ = std::make_unique<AudioParams>(other.audioParams());
                } else {
                    audio_params_.reset();
                }

                if (other.hasVideoParams()) {
                    video_params_ = std::make_unique<VideoParams>(other.videoParams());
                } else {
                    video_params_.reset();
                }

                if (other.hasDeskshareParams()) {
                    ds_params_ = std::make_unique<DeskshareParams>(other.deskshareParams());
                } else {
                    ds_params_.reset();
                }

                if (other.hasTranscriptParams()) {
                    transcript_params_ = std::make_unique<TranscriptParams>(other.transcriptParams());
                } else {
                    transcript_params_.reset();
                }
            }
            return *this;
        }

        void setDeskshareParams(const DeskshareParams& ds_params);
        void setAudioParams(const AudioParams& audio_params);
        void setVideoParams(const VideoParams& video_params);
        void setTranscriptParams(const TranscriptParams& transcript_params);

        const DeskshareParams& deskshareParams() const;
        const AudioParams& audioParams() const;
        const VideoParams& videoParams() const;
        const TranscriptParams& transcriptParams() const;

        bool hasDeskshareParams() const;
        bool hasAudioParams() const;
        bool hasVideoParams() const;
        bool hasTranscriptParams() const;

        media_parameters toNative() const;

    private:
        std::unique_ptr<DeskshareParams> ds_params_;
        std::unique_ptr<AudioParams> audio_params_;
        std::unique_ptr<VideoParams> video_params_;
        std::unique_ptr<TranscriptParams> transcript_params_;
    };

class Client : public rtms_sdk_sink {

public:
    using JoinConfirmFn = function<void(int)>;
    using SessionUpdateFn = function<void(int, const Session&)>;
    using UserUpdateFn = function<void(int, const Participant&)>;
    using DsDataFn = function<void(const vector<uint8_t>&, uint64_t,  const Metadata&)>;
    using AudioDataFn = function<void(const vector<uint8_t>&, uint64_t, const Metadata&)>;
    using VideoDataFn = function<void(const vector<uint8_t>&, uint64_t,  const Metadata&)>;
    using TranscriptDataFn = function<void(const vector<uint8_t>&, uint64_t, const Metadata&)>;
    using ChatDataFn = function<void(const vector<uint8_t>&, uint64_t, const Metadata&)>;
    using AudioDataJsonFn = function<void(const vector<uint8_t>&, uint64_t, const string&)>;
    using ChatDataJsonFn = function<void(const vector<uint8_t>&, uint64_t, const string&)>;
    using LeaveFn = function<void(int)>;
    using EventExFn = function<void(const string&)>;
    using ParticipantVideoFn = function<void(const vector<int>&, bool)>;
    using VideoSubscribedFn = function<void(int, int, const string&)>;

    // Media type bitmask constants (matches SDK media_type enum in rtms_common.h)
    // ALL = SDK_ALL = 0x1<<5 = 32
    enum MediaType {
        AUDIO      = 1,
        VIDEO      = 2,
        DESKSHARE  = 4,
        TRANSCRIPT = 8,
        CHAT       = 16,
        ALL        = 32,
    };



    Client();
    ~Client();

    static void initialize(const string& ca, int is_verify_cert = 1, const char* agent = nullptr);
    static void uninitialize();
    // Store media params/types; applied to the SDK at join() (or immediately if
    // already joined), filling defaults for enabled types without params.
    void configure(const MediaParams& params, int media_types);

    void enableVideo(bool enable);
    void enableAudio(bool enable);
    void enableTranscript(bool enable);
    void enableDeskshare(bool enable);
    void enableChat(bool enable);

    // ---- Connection options (must be set before join()) --------------------
    // Applied via rtms_sdk::set_option(). On the darwin-arm64 SDK only the
    // default values are accepted;
    // SRT/PROTOBUF throw RTMS_SDK_NOT_EXIST "not supported on this platform".
    // Application-layer encryption works on both SDK generations.
    void setTransportProtocol(int protocol);          // TRANSPORT_PROTOCOL
    void setMessageFormat(int format);                // MESSAGE_FORMAT
    void setApplicationLayerEncryption(bool enable);
    void setJsonMode(bool enable);
    int transportProtocol() const;                    // 0 = SDK default (WEBSOCKET)
    int messageFormat() const;                        // 0 = SDK default (JSON)
    bool applicationLayerEncryption() const;
    bool jsonMode() const;

    // Validation helpers shared by all bindings (no SDK handle needed), so
    // bindings that defer SDK allocation can still fail fast with the same
    // error text. Throw rtms::Exception on invalid/unsupported values.
    static void validateTransportProtocol(int protocol);
    static void validateMessageFormat(int format);
    static void validateJsonMode(bool enable);
    static void validateProxyCompatibility(int protocol, const string& proxy_type);

    // Capabilities of the SDK this module was built against.
    static bool sdkSupportsOptions();     // set_option, SRT, protobuf
    static bool sdkSupportsChat();        // on_chat_data
    static bool sdkSupportsChannelId();   // rtms_metadata::channel_id
    static const char* platformName();    // "linux-x64", "darwin-arm64", ...

    void setOnJoinConfirm(JoinConfirmFn callback);
    void setOnSessionUpdate(SessionUpdateFn callback);
    void setOnUserUpdate(UserUpdateFn callback);
    void setOnDeskshareData(DsDataFn callback);
    void setOnAudioData(AudioDataFn callback);
    void setOnVideoData(VideoDataFn callback);
    void setOnTranscriptData(TranscriptDataFn callback);
    // Meeting chat messages (options-API SDK). Returns false and logs a warning
    // when the SDK does not support chat (callback is stored but never fires).
    bool setOnChatData(ChatDataFn callback);
    bool setOnAudioDataJson(AudioDataJsonFn callback);
    bool setOnChatDataJson(ChatDataJsonFn callback);
    void setOnLeave(LeaveFn callback);
    void setOnEventEx(EventExFn callback);

    void subscribeEvent(const std::vector<int>& events);
    void unsubscribeEvent(const std::vector<int>& events);
    // Events delivered without a subscription (FIRST_PACKET_TIMESTAMP,
    // MEDIA_CONNECTION_INTERRUPTED). subscribeEvent accepts them and lists them
    // as subscribed, but never sends them: the server rejects a whole request
    // that includes them.
    static bool isImplicitEvent(int event);
    // Signalling protocol V2 (used by SRT and protobuf) identifies events by
    // event_code instead of event_type. Returns the event_type for a meeting
    // event code, or -1 when the code has no event_type equivalent.
    static int eventTypeForCode(int code);
    // The inverse: the protocol V2 event code for a meeting event type, or -1.
    static int eventCodeForType(int type);

    // Event subscription introspection (diagnostics).
    std::vector<int> subscribedEvents() const;     // accepted by the SDK
    std::vector<int> pendingEvents() const;        // queued until join confirm
    std::vector<int> failedSubscriptions() const;  // SDK rejected the flush

    void setDeskshareParams(const DeskshareParams& ds_params);
    void setVideoParams(const VideoParams& video_params);
    void setAudioParams(const AudioParams& audio_params);
    void setTranscriptParams(const TranscriptParams& transcript_params);
    void setProxy(const string& proxy_type, const string& proxy_url);
    void subscribeVideo(int user_id, bool subscribe);

    void setOnParticipantVideo(ParticipantVideoFn callback);
    void setOnVideoSubscribed(VideoSubscribedFn callback);

    void join(const string& meeting_uuid, const string& rtms_stream_id, const string& signature, const string& server_url, int timeout = -1);

    void poll();
    void markClosed();   // mark sdk_opened_=false before teardown so configure() becomes a no-op
    void release();

    string uuid() const;
    string streamId() const;

    // rtms_sdk_sink overrides — called by the SDK from within poll()
    void on_join_confirm(int reason) override;
    void on_session_update(int op, struct session_info* sess) override;
    void on_user_update(int op, struct participant_info* pi) override;
    void on_audio_data(unsigned char* data_buf, int size, uint64_t timestamp, struct rtms_metadata* md) override;
    void on_video_data(unsigned char* data_buf, int size, uint64_t timestamp, struct rtms_metadata* md) override;
    void on_ds_data(unsigned char* data_buf, int size, uint64_t timestamp, struct rtms_metadata* md) override;
    void on_transcript_data(unsigned char* data_buf, int size, uint64_t timestamp, struct rtms_metadata* md) override;
#if RTMS_SDK_HAS_OPTIONS
    void on_chat_data(unsigned char* data_buf, int size, uint64_t timestamp, struct rtms_metadata* md) override;
    void on_audio_data_json(unsigned char* data_buf, int size, uint64_t timestamp, const char* json, int json_len) override;
    void on_chat_data_json(unsigned char* data_buf, int size, uint64_t timestamp, const char* json, int json_len) override;
#endif
    void on_leave(int reason) override;
    void on_event_ex(const std::string& compact_str) override;
    void on_participant_video(std::vector<int> users, bool is_on) override;
    void on_video_subscript_resp(int user_id, int status, std::string error) override;

private:
    // onUserUpdate: one call per participant in a participant join/leave event.
    void deliverUserUpdates(const std::string& compact_str, const UserUpdateFn& callback);
    // SRT and protobuf run on signalling protocol V2, which subscribes by
    // event_code; V1 subscribes by event_type.
    bool usesProtocolV2() const;
    std::vector<int> wireEventIds(const std::vector<int>& events) const;
    mutable mutex mutex_;
    rtms_sdk* sdk_;

    string meeting_uuid_;
    string rtms_stream_id_;

    int enabled_media_types_;
    bool media_params_updated_;
    bool sdk_opened_;
    bool closing_ = false;   // set by markClosed(): teardown in progress, no new SDK subscriptions
    MediaParams media_params_;

    JoinConfirmFn join_confirm_callback_;
    SessionUpdateFn session_update_callback_;
    UserUpdateFn user_update_callback_;
    DsDataFn ds_data_callback_;
    AudioDataFn audio_data_callback_;
    VideoDataFn video_data_callback_;
    TranscriptDataFn transcript_data_callback_;
    ChatDataFn chat_data_callback_;
    AudioDataJsonFn audio_data_json_callback_;
    ChatDataJsonFn chat_data_json_callback_;
    LeaveFn leave_callback_;
    EventExFn event_ex_callback_;
    ParticipantVideoFn participant_video_callback_;
    VideoSubscribedFn video_subscribed_callback_;

    std::vector<int> subscribed_events_;

    // Event subscription timing: subscriptions must be deferred until after join is confirmed
    bool join_confirmed_;
    std::vector<int> pending_event_subscriptions_;
    std::vector<int> failed_event_subscriptions_;
    void processPendingSubscriptions();

    // Connection options (0 = not set; SDK default applies)
    int transport_protocol_;
    int message_format_;
    bool ale_;
    bool ale_set_;
    bool json_mode_;
    string proxy_type_;
    void applyConnectionOptions();

    // Copy of the stream id for log records (avoids taking mutex_ to log).
    string log_stream_id_;

    // TRACE "first frame" markers, per client so every stream logs its own.
    std::atomic<bool> seen_audio_{false}, seen_video_{false}, seen_ds_{false},
                      seen_transcript_{false}, seen_chat_{false};

    // Set when the SDK rejected the CHAT bit this session (other media kept
    // streaming); later reconfigures skip CHAT instead of failing again.
    bool chat_rejected_ = false;

    void applyMediaConfig(bool apply_defaults);
    void throwIfError(int result, const std::string& operation) const;
    void requireSdk(const char* operation) const;
    void requireNotJoined(const char* operation) const;
    void updateMediaConfiguration(int mediaType, bool enable = true);
};
}

#endif // RTMS_H
