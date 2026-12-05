#include "rtms.h"
#include <cstring>
#include <iostream>
#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstdlib>
#include <filesystem>
#include <iterator>

#if defined(__linux__)
#include <sys/uio.h>
#include <unistd.h>
#endif

namespace rtms {

Exception::Exception(int error_code, const string& message)
    : runtime_error(message), error_code_(error_code) {}

int Exception::code() const noexcept {
    return error_code_;
}

// ============================================================================
// Defensive reads of SDK-provided memory
// ============================================================================

namespace {

constexpr uintptr_t kMinValidAddress = 0xFFFF;

#if defined(__linux__)
// 0 = not yet known, 1 = process_vm_readv works, -1 = unavailable (seccomp etc.)
std::atomic<int> g_vm_read_state{0};

// Reads a C string through process_vm_readv on our own process: an invalid
// address yields EFAULT instead of SIGSEGV. Returns false when the syscall is
// unavailable so the caller can fall back to a direct read.
bool faultSafeCopy(const char* p, size_t max_len, string& out) {
    if (g_vm_read_state.load(std::memory_order_relaxed) < 0) return false;

    long page_size = sysconf(_SC_PAGESIZE);
    if (page_size <= 0) page_size = 4096;
    const pid_t self = getpid();
    uintptr_t addr = reinterpret_cast<uintptr_t>(p);
    char buf[256];

    out.clear();
    while (out.size() < max_len) {
        // Never cross a page boundary in one read: a partial failure would
        // otherwise discard the readable prefix.
        size_t to_page_end = static_cast<size_t>(page_size) - (addr % static_cast<size_t>(page_size));
        size_t want = std::min({sizeof(buf), to_page_end, max_len - out.size()});
        struct iovec local_iov{buf, want};
        struct iovec remote_iov{reinterpret_cast<void*>(addr), want};
        ssize_t n = process_vm_readv(self, &local_iov, 1, &remote_iov, 1, 0);
        if (n < 0) {
            if (errno == ENOSYS || errno == EPERM || errno == EACCES) {
                int expected = 0;
                if (g_vm_read_state.compare_exchange_strong(expected, -1)) {
                    RTMS_LOG(Warn, "core", "", "process_vm_readv unavailable (errno=" << errno
                             << "); SDK metadata strings will be read without fault protection");
                }
                return false;
            }
            return true;   // unreadable (EFAULT): keep what was read (usually "")
        }
        int unknown = 0;
        g_vm_read_state.compare_exchange_strong(unknown, 1);
        const char* nul = static_cast<const char*>(memchr(buf, '\0', static_cast<size_t>(n)));
        if (nul) {
            out.append(buf, static_cast<size_t>(nul - buf));
            return true;
        }
        out.append(buf, static_cast<size_t>(n));
        addr += static_cast<uintptr_t>(n);
        if (static_cast<size_t>(n) < want) return true;
    }
    return true;   // truncated at max_len
}
#endif

// Length of a fixed-size char array field, not trusting NUL termination.
template <size_t N>
string boundedArrayString(const char (&field)[N]) {
    return string(field, strnlen(field, N));
}

}  // namespace

string safeCopyCString(const char* p, size_t max_len) {
    if (!p || reinterpret_cast<uintptr_t>(p) <= kMinValidAddress || max_len == 0) {
        return "";
    }
#if defined(__linux__)
    string out;
    if (faultSafeCopy(p, max_len, out)) return out;
#endif
    return string(p, strnlen(p, max_len));
}

AiTargetLanguage::AiTargetLanguage(const ai_target_lan& atl)
    : lid_(atl.lid),
      tone_id_(atl.toneid),
      voice_id_(boundedArrayString(atl.voice_id)),
      engine_(boundedArrayString(atl.engine)) {
#if RTMS_SDK_HAS_OPTIONS
    // Out-of-range counts are treated as no ids.
    const int capacity = static_cast<int>(std::size(atl.user_ids));
    if (atl.user_id_size > 0 && atl.user_id_size <= capacity) {
        user_ids_.assign(atl.user_ids, atl.user_ids + atl.user_id_size);
    }
#endif
}

int AiTargetLanguage::lid() const { return lid_; }
int AiTargetLanguage::toneId() const { return tone_id_; }
string AiTargetLanguage::voiceId() const { return voice_id_; }
string AiTargetLanguage::engine() const { return engine_; }
const vector<uint32_t>& AiTargetLanguage::userIds() const { return user_ids_; }

AiInterpreter::AiInterpreter(const ai_interpreter& aii)
    : lid_(aii.lid),
      timestamp_(aii.timestamp),
      channel_num_(aii.channel_num),
      sample_rate_(aii.sample_rate),
#if RTMS_SDK_HAS_OPTIONS
      voice_clone_consent_(aii.voice_clone_consent)
#else
      voice_clone_consent_(0)
#endif
{
    // A full array (target_size == capacity) is valid; out-of-range values are
    // treated as empty.
    const int capacity = static_cast<int>(std::size(aii.atl));
    int count = (aii.target_size > 0 && aii.target_size <= capacity) ? aii.target_size : 0;
    targets_.reserve(count);
    for (int i = 0; i < count; ++i)
        targets_.emplace_back(aii.atl[i]);
}

int AiInterpreter::lid() const { return lid_; }
uint64_t AiInterpreter::timestamp() const { return timestamp_; }
int AiInterpreter::channelNum() const { return channel_num_; }
int AiInterpreter::sampleRate() const { return sample_rate_; }
int AiInterpreter::voiceCloneConsent() const { return voice_clone_consent_; }
const vector<AiTargetLanguage>& AiInterpreter::targets() const { return targets_; }

Metadata::Metadata(const rtms_metadata& metadata)
    : user_name_(safeCopyCString(metadata.user_name)),
      user_id_(metadata.user_id),
#if RTMS_SDK_HAS_OPTIONS
      channel_id_(safeCopyCString(metadata.channel_id, 1024)),
#endif
      start_ts_(metadata.start_ts),
      end_ts_(metadata.end_ts),
      ai_interpreter_(metadata.aii) {}

string Metadata::userName() const { return user_name_; }
int Metadata::userId() const { return user_id_; }
string Metadata::channelId() const { return channel_id_; }
uint64_t Metadata::startTs() const { return start_ts_; }
uint64_t Metadata::endTs() const { return end_ts_; }
const AiInterpreter& Metadata::aiInterpreter() const { return ai_interpreter_; }

Session::Session(const session_info& info)
    : stat_time_(info.stat_time),
      status_(info.status) {
    // Safely handle session_id pointer (can be NULL or invalid)
    if (info.session_id && (uintptr_t)info.session_id > 0xFFFF) {
        session_id_ = std::string(info.session_id);
    } else {
        session_id_ = "";
    }

    // Safely handle stream_id pointer (can be NULL or invalid)
    if (info.stream_id && (uintptr_t)info.stream_id > 0xFFFF) {
        stream_id_ = std::string(info.stream_id);
    } else {
        stream_id_ = "";
    }

    // Safely handle fixed-size array - may not be null-terminated!
    // strnlen stops at null OR max length, whichever comes first
    meeting_id_ = std::string(info.meeting_id, strnlen(info.meeting_id, MAX_MEETING_ID_LEN));
}

string Session::sessionId() const {
    return session_id_;
}

string Session::streamId() const {
    return stream_id_;
}

string Session::meetingId() const {
    return meeting_id_;
}

int Session::statTime() const {
    return stat_time_;
}

int Session::status() const {
    return status_;
}

bool Session::isActive() const {
    return status_ == SESS_STATUS_ACTIVE;
}

bool Session::isPaused() const {
    return status_ == SESS_STATUS_PAUSED;
}

Participant::Participant(const participant_info& info)
    : id_(info.participant_id),
      name_(info.participant_name ? info.participant_name : "") {}

Participant::Participant(int id, string name) : id_(id), name_(std::move(name)) {}

int Participant::id() const {
    return id_;
}

string Participant::name() const {
    return name_;
}

BaseMediaParams::BaseMediaParams()
    : content_type_(0), codec_(0), data_opt_(0) {}

void BaseMediaParams::setContentType(int content_type) {
    content_type_ = content_type;
}

void BaseMediaParams::setCodec(int codec) {
    codec_ = codec;
}

void BaseMediaParams::setDataOpt(int data_opt) {
    data_opt_ = data_opt;
}

int BaseMediaParams::contentType() const {
    return content_type_;
}

int BaseMediaParams::codec() const {
    return codec_;
}

int BaseMediaParams::dataOpt() const {
    return data_opt_;
}

AudioParams::AudioParams()
    : BaseMediaParams(), sample_rate_(3), channel_(2),
      duration_(20), frame_size_(960) {
    // Set sensible defaults for audio streaming
    // These values work out-of-box and allow per-participant audio identification
    setContentType(2);  // RAW_AUDIO
    setCodec(4);        // OPUS
    setDataOpt(2);      // AUDIO_MULTI_STREAMS - enables per-participant audio with userId
}

AudioParams::AudioParams(int content_type, int codec, int sample_rate,
                               int channel, int data_opt, int duration, int frame_size)
    : BaseMediaParams(), sample_rate_(sample_rate), channel_(channel),
      duration_(duration), frame_size_(frame_size) {
    setContentType(content_type);
    setCodec(codec);
    setDataOpt(data_opt);
}

void AudioParams::setSampleRate(int sample_rate) {
    sample_rate_ = sample_rate;
}

void AudioParams::setChannel(int channel) {
    channel_ = channel;
}

void AudioParams::setDuration(int duration) {
    duration_ = duration;
}

void AudioParams::setFrameSize(int frame_size) {
    frame_size_ = frame_size;
}

int AudioParams::sampleRate() const {
    return sample_rate_;
}

int AudioParams::channel() const {
    return channel_;
}

int AudioParams::duration() const {
    return duration_;
}

int AudioParams::frameSize() const {
    return frame_size_;
}

audio_parameters AudioParams::toNative() const {
    audio_parameters params;
    params.content_type = contentType();
    params.codec = codec();
    params.sample_rate = sample_rate_;
    params.channel = channel_;
    params.data_opt = dataOpt();
    params.duration = duration_;
    params.frame_size = frame_size_;
    return params;
}

void AudioParams::validate() const {
    // Validate required fields are set (non-zero)
    if (contentType() == 0) {
        throw std::invalid_argument("AudioParams: contentType must be set (e.g., RAW_AUDIO=2)");
    }
    if (codec() == 0) {
        throw std::invalid_argument("AudioParams: codec must be set (e.g., OPUS=4)");
    }
    if (channel_ == 0) {
        throw std::invalid_argument("AudioParams: channel must be set (e.g., STEREO=2)");
    }
    if (dataOpt() == 0) {
        throw std::invalid_argument("AudioParams: dataOpt must be set (e.g., AUDIO_MULTI_STREAMS=2)");
    }

    // Validate codec-specific requirements
    if (codec() == 4) { // OPUS
        if (sample_rate_ != 3) { // SR_48K
            throw std::invalid_argument("AudioParams: OPUS codec requires 48kHz sample rate (sampleRate=3)");
        }
    }

    // Validate frame size matches sample rate and duration if both are set
    if (duration_ > 0 && frame_size_ > 0) {
        // Expected frame size calculation based on sample rate
        int expected_frame_size = 0;
        switch (sample_rate_) {
            case 0: expected_frame_size = 8000 * duration_ / 1000; break;   // SR_8K
            case 1: expected_frame_size = 16000 * duration_ / 1000; break;  // SR_16K
            case 2: expected_frame_size = 32000 * duration_ / 1000; break;  // SR_32K
            case 3: expected_frame_size = 48000 * duration_ / 1000; break;  // SR_48K
            default:
                throw std::invalid_argument("AudioParams: invalid sample rate value");
        }

        if (frame_size_ != expected_frame_size) {
            throw std::invalid_argument(
                "AudioParams: frameSize (" + std::to_string(frame_size_) +
                ") does not match sampleRate and duration (expected " +
                std::to_string(expected_frame_size) + " for " + std::to_string(duration_) + "ms)"
            );
        }
    }
}

VideoParams::VideoParams()
    : BaseMediaParams(), resolution_((int)MEDIA_RESOLUTION::HD), fps_(30) {
    setContentType((int)MEDIA_CONTENT_TYPE::RAW_VIDEO);
    setCodec((int)MEDIA_PAYLOAD_TYPE::H264);
    setDataOpt((int)MEDIA_DATA_OPTION::VIDEO_SINGLE_ACTIVE_STREAM);
}

VideoParams::VideoParams(int content_type, int codec, int resolution, int data_opt, int fps)
    : BaseMediaParams(), resolution_(resolution), fps_(fps) {
    setContentType(content_type);
    setCodec(codec);
    setDataOpt(data_opt);
}

void VideoParams::setResolution(int resolution)
{
    resolution_ = resolution;
}

void VideoParams::setFps(int fps) {
    fps_ = fps;
}

int VideoParams::resolution() const {
    return resolution_;
}

int VideoParams::fps() const {
    return fps_;
}

TranscriptParams::TranscriptParams()
    : BaseMediaParams(), src_language_(-1), enable_lid_(true) {
    setContentType(5);  // TEXT
}

void TranscriptParams::setSrcLanguage(int src_language) {
    src_language_ = src_language;
}

void TranscriptParams::setEnableLid(bool enable_lid) {
    enable_lid_ = enable_lid;
}

int TranscriptParams::srcLanguage() const {
    return src_language_;
}

bool TranscriptParams::enableLid() const {
    return enable_lid_;
}

transcript_parameters TranscriptParams::toNative() const {
    transcript_parameters p{};
    p.content_type  = contentType();
    p.src_language  = src_language_;
    p.enable_lid    = enable_lid_;
    return p;
}

DeskshareParams::DeskshareParams()
    : BaseMediaParams(), resolution_((int)MEDIA_RESOLUTION::HD), fps_(30) {
    setContentType((int)MEDIA_CONTENT_TYPE::RAW_VIDEO);
    setCodec((int)MEDIA_PAYLOAD_TYPE::H264);
    setDataOpt((int)MEDIA_DATA_OPTION::VIDEO_SINGLE_ACTIVE_STREAM);
}

DeskshareParams::DeskshareParams(int content_type, int codec, int resolution, int fps)
    : BaseMediaParams(), resolution_(resolution), fps_(fps) {
    setContentType(content_type);
    setCodec(codec);
}

ds_parameters DeskshareParams::toNative() const {
    ds_parameters params;
    params.content_type = contentType();
    params.codec = codec();
    params.resolution = resolution_;
    params.fps = fps_;
    return params;
}

video_parameters VideoParams::toNative() const {
    video_parameters params;
    params.content_type = contentType();
    params.codec = codec();
    params.resolution = resolution_;
    params.data_opt = dataOpt();
    params.fps = fps_;
    return params;
}

// Shared validation for video/deskshare codec and fps compatibility
static void validateCodecFps(int codec, int fps, const std::string& param_type) {
    // Codec constants from MEDIA_PAYLOAD_TYPE enum
    const int CODEC_JPG = 5;
    const int CODEC_PNG = 6;
    const int CODEC_H264 = 7;

    if (codec == CODEC_JPG || codec == CODEC_PNG) {
        if (fps > 5) {
            throw std::invalid_argument(
                param_type + ": JPG/PNG codec requires fps <= 5 (got " + std::to_string(fps) +
                "). Use H264 codec for higher frame rates."
            );
        }
    } else if (codec == CODEC_H264) {
        if (fps > 30) {
            throw std::invalid_argument(
                param_type + ": H264 codec supports max fps of 30 (got " + std::to_string(fps) + ")"
            );
        }
        if (fps <= 0) {
            throw std::invalid_argument(
                param_type + ": fps must be > 0 for H264 codec"
            );
        }
    }
}

void VideoParams::validate() const {
    validateCodecFps(codec(), fps_, "VideoParams");

    if (resolution_ == 0) {
        throw std::invalid_argument("VideoParams: resolution must be set (e.g., HD=2)");
    }
}

void DeskshareParams::validate() const {
    validateCodecFps(codec(), fps_, "DeskshareParams");
}

void DeskshareParams::setResolution(int resolution)
{
    resolution_ = resolution;
}

void DeskshareParams::setFps(int fps) {
    fps_ = fps;
}

int DeskshareParams::resolution() const {
    return resolution_;
}

int DeskshareParams::fps() const {
    return fps_;
}

MediaParams::MediaParams(): audio_params_(nullptr), video_params_(nullptr), ds_params_(nullptr) {}

MediaParams::~MediaParams() = default;

void MediaParams::setDeskshareParams(const DeskshareParams& ds_params)
{
    ds_params_ = make_unique<DeskshareParams>(ds_params);
}

void MediaParams::setAudioParams(const AudioParams& audio_params)
{
    audio_params_ = make_unique<AudioParams>(audio_params);
}

void MediaParams::setVideoParams(const VideoParams& video_params) {
    video_params_ = make_unique<VideoParams>(video_params);
}

const DeskshareParams& MediaParams::deskshareParams() const
{
    if (!ds_params_) {
        throw Exception(RTMS_SDK_NOT_EXIST, "DS parameters not set");
    }
    return *ds_params_;
}

const AudioParams& MediaParams::audioParams() const
{
    if (!audio_params_) {
        throw Exception(RTMS_SDK_NOT_EXIST, "Audio parameters not set");
    }
    return *audio_params_;
}

const VideoParams& MediaParams::videoParams() const {
    if (!video_params_) {
        throw Exception(RTMS_SDK_NOT_EXIST, "Video parameters not set");
    }
    return *video_params_;
}

bool MediaParams::hasDeskshareParams() const
{
    return ds_params_ != nullptr;
}

bool MediaParams::hasAudioParams() const
{
    return audio_params_ != nullptr;
}

bool MediaParams::hasVideoParams() const {
    return video_params_ != nullptr;
}

void MediaParams::setTranscriptParams(const TranscriptParams& transcript_params) {
    transcript_params_ = make_unique<TranscriptParams>(transcript_params);
}

const TranscriptParams& MediaParams::transcriptParams() const {
    if (!transcript_params_) {
        throw Exception(RTMS_SDK_NOT_EXIST, "Transcript parameters not set");
    }
    return *transcript_params_;
}

bool MediaParams::hasTranscriptParams() const {
    return transcript_params_ != nullptr;
}

media_parameters MediaParams::toNative() const {
    media_parameters params;
    memset(&params, 0, sizeof(params));
    params.audio_param = nullptr;
    params.video_param = nullptr;
    params.ds_param = nullptr;
    params.tr_param = nullptr;

    if (audio_params_) {
        audio_parameters* audio_params = new audio_parameters();
        *audio_params = audio_params_->toNative();
        params.audio_param = audio_params;
    }

    if (video_params_) {
        video_parameters* video_params = new video_parameters();
        *video_params = video_params_->toNative();
        params.video_param = video_params;
    }

    if (ds_params_) {
        ds_parameters* ds_params = new ds_parameters();
        *ds_params = ds_params_->toNative();
        params.ds_param = ds_params;
    }

    if (transcript_params_) {
        transcript_parameters* tr_params = new transcript_parameters();
        *tr_params = transcript_params_->toNative();
        params.tr_param = tr_params;
    }

    return params;
}

Client::Client()
    : sdk_(nullptr),
      enabled_media_types_(0),
      media_params_updated_(false),
      sdk_opened_(false),
      join_confirmed_(false),
      transport_protocol_(0),
      message_format_(0),
      ale_(false),
      ale_set_(false),
      json_mode_(false) {
    sdk_ = rtms_sdk_provider::instance()->create_sdk();
    if (!sdk_) {
        throw Exception(RTMS_SDK_FAILURE, "Failed to allocate RTMS SDK instance");
    }
}

Client::~Client() {
    try {
        if (sdk_) {
            rtms_sdk_provider::instance()->release_sdk(sdk_);
            sdk_ = nullptr;
        }
    } catch (const exception& e) {
        RTMS_LOG(Error, "core", log_stream_id_, "Error during Client destruction: " << e.what());
    }
}

namespace {

string joinInts(const std::vector<int>& values) {
    std::ostringstream oss;
    oss << "[";
    for (size_t i = 0; i < values.size(); ++i) {
        if (i) oss << ",";
        oss << values[i];
    }
    oss << "]";
    return oss.str();
}

const char* sdkResultName(int result) {
    switch (result) {
        case RTMS_SDK_OK: return "RTMS_SDK_OK";
        case RTMS_SDK_FAILURE: return "RTMS_SDK_FAILURE";
        case RTMS_SDK_TIMEOUT: return "RTMS_SDK_TIMEOUT";
        case RTMS_SDK_NOT_EXIST: return "RTMS_SDK_NOT_EXIST";
        case RTMS_SDK_WRONG_TYPE: return "RTMS_SDK_WRONG_TYPE";
        case RTMS_SDK_INVALID_STATUS: return "RTMS_SDK_INVALID_STATUS";
        case RTMS_SDK_INVALID_ARGS: return "RTMS_SDK_INVALID_ARGS";
        default: return "UNKNOWN";
    }
}

// Event ids must be unsigned. Values that cannot be subscribed are logged and
// still sent.
void warnOnSuspiciousEventIds(const std::vector<int>& events, const string& stream_id) {
    for (int event : events) {
        if (event < 0) {
            RTMS_LOG(Warn, "events", stream_id, "event id " << event
                     << " is negative; event types must be unsigned");
        } else if (event == static_cast<int>(EVENT_TYPE::UNDEFINED)) {
            RTMS_LOG(Warn, "events", stream_id, "event id 0 (UNDEFINED) is not a subscribable event");
        }
    }
}

// FIRST_PACKET_TIMESTAMP (1) and MEDIA_CONNECTION_INTERRUPTED (7) are delivered
// without a subscription. The server rejects a subscription request that
// lists them ("Invalid event type"), including every other event in it, so
// they are never sent.
// The ids to send to the server; the implicit ones go to *implicit.
std::vector<int> withoutImplicitEvents(const std::vector<int>& events, std::vector<int>* implicit) {
    std::vector<int> send;
    for (int event : events) (Client::isImplicitEvent(event) ? *implicit : send).push_back(event);
    return send;
}

// ---- Participant event payloads ------------------------------------------------
// on_event_ex delivers compact JSON, e.g.
//   {"event_type":3,"participants":[{"user_id":16778240,"user_name":"A"}],"timestamp":1796160770672}
// This reader extracts only what onUserUpdate needs and rejects malformed input.

struct ParticipantEvent {
    int event_type = -1;
    int event_code = -1;   // signalling protocol V2 (SRT, protobuf)
    std::vector<std::pair<int, string>> participants;
};

class JsonReader {
public:
    explicit JsonReader(const string& s) : s_(s) {}

    bool done() { ws(); return i_ == s_.size(); }
    bool peek(char c) { ws(); return i_ < s_.size() && s_[i_] == c; }
    bool consume(char c) { if (!peek(c)) return false; ++i_; return true; }

    bool string_(string* out) {
        if (!consume('"')) return false;
        out->clear();
        while (i_ < s_.size()) {
            char c = s_[i_++];
            if (c == '"') return true;
            if (c != '\\') { out->push_back(c); continue; }
            if (i_ >= s_.size()) return false;
            char e = s_[i_++];
            switch (e) {
                case '"': case '\\': case '/': out->push_back(e); break;
                case 'b': out->push_back('\b'); break;
                case 'f': out->push_back('\f'); break;
                case 'n': out->push_back('\n'); break;
                case 'r': out->push_back('\r'); break;
                case 't': out->push_back('\t'); break;
                case 'u': {
                    uint32_t cp;
                    if (!hex4(&cp)) return false;
                    if (cp >= 0xD800 && cp <= 0xDBFF) {
                        uint32_t lo;
                        if (i_ + 1 < s_.size() && s_[i_] == '\\' && s_[i_ + 1] == 'u') {
                            i_ += 2;
                            if (!hex4(&lo) || lo < 0xDC00 || lo > 0xDFFF) return false;
                            cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                        } else {
                            return false;
                        }
                    }
                    utf8(cp, out);
                    break;
                }
                default: return false;
            }
        }
        return false;
    }

    bool integer(long long* out) {
        ws();
        size_t start = i_;
        if (i_ < s_.size() && s_[i_] == '-') ++i_;
        size_t digits = i_;
        while (i_ < s_.size() && s_[i_] >= '0' && s_[i_] <= '9') ++i_;
        if (i_ == digits) return false;
        // A fraction or exponent is skipped; the integer part is kept.
        while (i_ < s_.size() && std::strchr(".eE+-0123456789", s_[i_]) && s_[i_] != '\0') ++i_;
        errno = 0;
        *out = std::strtoll(s_.c_str() + start, nullptr, 10);
        return errno == 0;
    }

    bool skip(int depth = 0) {
        if (depth > 32) return false;
        ws();
        if (i_ >= s_.size()) return false;
        char c = s_[i_];
        if (c == '"') { string ignored; return string_(&ignored); }
        if (c == '{' || c == '[') {
            char close = c == '{' ? '}' : ']';
            ++i_;
            if (consume(close)) return true;
            do {
                if (c == '{') {
                    string key;
                    if (!string_(&key) || !consume(':')) return false;
                }
                if (!skip(depth + 1)) return false;
            } while (consume(','));
            return consume(close);
        }
        if (c == '-' || (c >= '0' && c <= '9')) { long long ignored; return integer(&ignored); }
        for (const char* lit : {"true", "false", "null"}) {
            size_t n = std::strlen(lit);
            if (s_.compare(i_, n, lit) == 0) { i_ += n; return true; }
        }
        return false;
    }

private:
    void ws() { while (i_ < s_.size() && (s_[i_] == ' ' || s_[i_] == '\t' || s_[i_] == '\n' || s_[i_] == '\r')) ++i_; }

    bool hex4(uint32_t* out) {
        if (i_ + 4 > s_.size()) return false;
        uint32_t v = 0;
        for (int k = 0; k < 4; ++k) {
            char h = s_[i_++];
            v <<= 4;
            if (h >= '0' && h <= '9') v |= h - '0';
            else if (h >= 'a' && h <= 'f') v |= h - 'a' + 10;
            else if (h >= 'A' && h <= 'F') v |= h - 'A' + 10;
            else return false;
        }
        *out = v;
        return true;
    }

    static void utf8(uint32_t cp, string* out) {
        if (cp < 0x80) {
            out->push_back(static_cast<char>(cp));
        } else if (cp < 0x800) {
            out->push_back(static_cast<char>(0xC0 | (cp >> 6)));
            out->push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp < 0x10000) {
            out->push_back(static_cast<char>(0xE0 | (cp >> 12)));
            out->push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out->push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else {
            out->push_back(static_cast<char>(0xF0 | (cp >> 18)));
            out->push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            out->push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out->push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        }
    }

    const string& s_;
    size_t i_ = 0;
};

bool parseParticipant(JsonReader& r, std::pair<int, string>* out) {
    if (!r.consume('{')) return false;
    out->first = 0;
    out->second.clear();
    if (r.consume('}')) return true;
    do {
        string key;
        if (!r.string_(&key) || !r.consume(':')) return false;
        if (key == "user_id") {
            long long id;
            if (!r.integer(&id)) return false;
            out->first = static_cast<int>(id);
        } else if (key == "user_name" && r.peek('"')) {
            if (!r.string_(&out->second)) return false;
        } else if (!r.skip()) {
            return false;
        }
    } while (r.consume(','));
    return r.consume('}');
}

bool parseParticipantEvent(const string& json, ParticipantEvent* out) {
    JsonReader r(json);
    if (!r.consume('{')) return false;
    if (r.consume('}')) return r.done();
    do {
        string key;
        if (!r.string_(&key) || !r.consume(':')) return false;
        if (key == "event_type" || key == "event_code") {
            long long type;
            if (!r.integer(&type)) return false;
            (key == "event_type" ? out->event_type : out->event_code) = static_cast<int>(type);
        } else if (key == "participants" && r.peek('[')) {
            r.consume('[');
            if (!r.consume(']')) {
                do {
                    std::pair<int, string> p;
                    if (!parseParticipant(r, &p)) return false;
                    out->participants.push_back(std::move(p));
                } while (r.consume(','));
                if (!r.consume(']')) return false;
            }
        } else if (!r.skip()) {
            return false;
        }
    } while (r.consume(','));
    if (!r.consume('}') || !r.done()) return false;
    // On protocol V2 the event_code is authoritative: with protobuf the SDK
    // also fills event_type, with the same (V2) number.
    if (out->event_code >= 0) out->event_type = Client::eventTypeForCode(out->event_code);
    return true;
}

}  // namespace

namespace {
// The Linux RTMS SDK writes rotating log files to ./logs relative to the
// working directory and reports "failed to open file ... errno = 2" when it is
// missing (#121). Creating the directory is opt-in: ZM_RTMS_SDK_LOG_FILES=true.
void prepareSdkLogDirectory() {
#if defined(__linux__)
    const char* opt_in = std::getenv("ZM_RTMS_SDK_LOG_FILES");
    if (!opt_in || std::string(opt_in) != "true") return;
    std::error_code ec;
    std::filesystem::create_directories("logs", ec);
    if (ec) {
        RTMS_LOG(Warn, "core", "", "ZM_RTMS_SDK_LOG_FILES=true but ./logs could not be created: " << ec.message());
    } else {
        RTMS_LOG(Debug, "core", "", "SDK file logging enabled in " << std::filesystem::absolute("logs").string());
    }
#endif
}
}  // namespace

void Client::initialize(const string& ca_path, int is_verify_cert, const char* agent) {
    if (agent && agent[0] != '\0') {
        g_agent = agent;
    }
    prepareSdkLogDirectory();
    RTMS_LOG(Debug, "core", "", "initialize ca=" << (ca_path.empty() ? "(system default)" : ca_path)
             << " verify_cert=" << is_verify_cert << " agent=" << (agent ? agent : "")
             << " platform=" << platformName() << " sdk_options_api=" << RTMS_SDK_HAS_OPTIONS);
    int result = rtms_sdk_provider::instance()->init(
        ca_path.empty() ? nullptr : ca_path.c_str(),
        is_verify_cert != 0
    );
    if (result != RTMS_SDK_OK) {
        RTMS_LOG(Error, "core", "", "SDK init failed rc=" << result << " (" << sdkResultName(result) << ")");
        throw Exception(result, "Failed to initialize RTMS SDK");
    }
}

void Client::uninitialize() {
    RTMS_LOG(Debug, "core", "", "uninitialize");
    rtms_sdk_provider::instance()->uninit();
}

const char* Client::platformName() {
#if defined(__APPLE__)
#  if defined(__aarch64__) || defined(__arm64__)
    return "darwin-arm64";
#  else
    return "darwin-x64";
#  endif
#elif defined(__linux__)
#  if defined(__aarch64__)
    return "linux-arm64";
#  else
    return "linux-x64";
#  endif
#else
    return "unknown";
#endif
}

bool Client::sdkSupportsOptions() { return RTMS_SDK_HAS_OPTIONS != 0; }
bool Client::sdkSupportsChat() { return RTMS_SDK_HAS_OPTIONS != 0; }
bool Client::sdkSupportsChannelId() { return RTMS_SDK_HAS_OPTIONS != 0; }

void Client::requireSdk(const char* operation) const {
    if (!sdk_) {
        throw Exception(RTMS_SDK_INVALID_STATUS,
                        string(operation) + " failed: client has been released (create a new Client)");
    }
}

void Client::requireNotJoined(const char* operation) const {
    if (sdk_opened_) {
        throw Exception(RTMS_SDK_INVALID_STATUS, string(operation) + " must be called before join()");
    }
}

void Client::configure(const MediaParams& params, int media_types) {
    // Always store the configuration so join() can apply it later
    media_params_ = params;
    enabled_media_types_ = media_types;
    media_params_updated_ = true;
    applyMediaConfig(/*apply_defaults=*/true);
}

#if RTMS_SDK_HAS_OPTIONS
namespace {
string mediaParamsJson(const media_parameters* params) {
    string json = "{";
    if (params && params->audio_param) {
        const audio_parameters& a = *params->audio_param;
        json += "\"audio\":{\"content_type\":" + std::to_string(a.content_type) +
                ",\"codec\":" + std::to_string(a.codec) +
                ",\"sample_rate\":" + std::to_string(a.sample_rate) +
                ",\"channel\":" + std::to_string(a.channel) +
                ",\"data_opt\":" + std::to_string(a.data_opt) +
                ",\"duration\":" + std::to_string(a.duration) +
                ",\"frame_size\":" + std::to_string(a.frame_size) + "}";
    }
    json += "}";
    return json;
}
}
#endif

void Client::applyMediaConfig(bool apply_defaults) {
    // Don't call sdk_->config() until sdk_->open() has been called in join().
    // Calling config() before open() (e.g. from setOnVideoData) hangs for VIDEO.
    if (!sdk_ || !sdk_opened_) return;

    int media_types = enabled_media_types_;
#if RTMS_SDK_HAS_OPTIONS
    if (chat_rejected_) media_types &= ~MediaType::CHAT;
#endif

    // If a media type is enabled but no params were provided, fill in defaults.
    // Skip when called from setAudioParams/setVideoParams/setDeskshareParams (apply_defaults=false).
    if (apply_defaults) {
        if ((media_types & MediaType::AUDIO) && !media_params_.hasAudioParams()) {
            RTMS_LOG(Debug, "config", log_stream_id_, "audio enabled without params; using defaults (OPUS/48k/stereo/AUDIO_MULTI_STREAMS)");
            media_params_.setAudioParams(AudioParams());
        }
        if ((media_types & MediaType::VIDEO) && !media_params_.hasVideoParams()) {
            RTMS_LOG(Debug, "config", log_stream_id_, "video enabled without params; using defaults (H264/HD/30fps)");
            media_params_.setVideoParams(VideoParams());
        }
        if ((media_types & MediaType::DESKSHARE) && !media_params_.hasDeskshareParams()) {
            RTMS_LOG(Debug, "config", log_stream_id_, "deskshare enabled without params; using defaults (H264/HD/30fps)");
            media_params_.setDeskshareParams(DeskshareParams());
        }
    }

    auto callConfig = [this](media_parameters* params, int types) {
#if RTMS_SDK_HAS_OPTIONS
        if (json_mode_) {
            const string json = mediaParamsJson(params);
            return sdk_->config_json(json.data(), static_cast<int>(json.size()), types, FEATURE_RTMS_APP);
        }
        // Options-API SDK: ALE is set via set_option(); config() takes feature_ids.
        return sdk_->config(params, types, FEATURE_RTMS_APP);
#else
        return sdk_->config(params, types, ale_ ? 1 : 0, FEATURE_RTMS_APP);
#endif
    };

    const bool no_params = !media_params_.hasAudioParams() && !media_params_.hasVideoParams() &&
                           !media_params_.hasDeskshareParams() && !media_params_.hasTranscriptParams();

    // RAII owner so every heap-allocated native param is freed on all paths.
    struct NativeParamsOwner {
        media_parameters native{};
        ~NativeParamsOwner() {
            delete native.audio_param;
            delete native.video_param;
            delete native.ds_param;
            delete native.tr_param;
        }
    } owner;
    if (!no_params) {
        owner.native = media_params_.toNative();
    }
    media_parameters* native_ptr = no_params ? nullptr : &owner.native;

    RTMS_LOG(Trace, "config", log_stream_id_, "config media_types=" << media_types
             << (no_params ? " params=NULL" : "")
             << (owner.native.audio_param ? " audio{codec=" + std::to_string(owner.native.audio_param->codec) +
                    ",rate=" + std::to_string(owner.native.audio_param->sample_rate) +
                    ",ch=" + std::to_string(owner.native.audio_param->channel) +
                    ",data_opt=" + std::to_string(owner.native.audio_param->data_opt) + "}" : string())
             << (owner.native.video_param ? " video{codec=" + std::to_string(owner.native.video_param->codec) +
                    ",res=" + std::to_string(owner.native.video_param->resolution) +
                    ",fps=" + std::to_string(owner.native.video_param->fps) +
                    ",data_opt=" + std::to_string(owner.native.video_param->data_opt) + "}" : string())
             << (owner.native.tr_param ? " transcript{src_language=" + std::to_string(owner.native.tr_param->src_language) +
                    ",enable_lid=" + std::to_string(owner.native.tr_param->enable_lid) + "}" : string()));

    int result = callConfig(native_ptr, media_types);

#if RTMS_SDK_HAS_OPTIONS
    // Chat has no native params in media_parameters. If config() fails with the
    // CHAT bit, retry without it so audio/video/transcript keep streaming.
    if (result != RTMS_SDK_OK && (media_types & MediaType::CHAT) && (media_types & ~MediaType::CHAT)) {
        RTMS_LOG(Warn, "config", log_stream_id_, "config with CHAT failed rc=" << result << " ("
                 << sdkResultName(result) << "); retrying without chat so other media keep streaming; "
                    "chat stays disabled for this session");
        result = callConfig(native_ptr, media_types & ~MediaType::CHAT);
        if (result == RTMS_SDK_OK) chat_rejected_ = true;
    }
#endif

    if (result != RTMS_SDK_OK) {
        RTMS_LOG(Warn, "config", log_stream_id_, "config failed rc=" << result << " (" << sdkResultName(result)
                 << ") media_types=" << media_types);
    }
    throwIfError(result, no_params ? "configure with null params" : "configure");
}

void Client::enableVideo(bool enable) {
    updateMediaConfiguration(MediaType::VIDEO, enable);
}

void Client::enableAudio(bool enable) {
    updateMediaConfiguration(MediaType::AUDIO, enable);
}

void Client::enableTranscript(bool enable) {
    updateMediaConfiguration(MediaType::TRANSCRIPT, enable);
}

void Client::enableDeskshare(bool enable) {
    updateMediaConfiguration(MediaType::DESKSHARE, enable);
}

void Client::enableChat(bool enable) {
#if RTMS_SDK_HAS_OPTIONS
    if (enable) chat_rejected_ = false;   // explicit request: try chat again
    updateMediaConfiguration(MediaType::CHAT, enable);
#else
    if (enable) {
        RTMS_LOG(Warn, "core", log_stream_id_, "chat data is not supported by the RTMS SDK on this platform ("
                 << platformName() << "); enableChat(true) has no effect");
    }
#endif
}

void Client::updateMediaConfiguration(int mediaType, bool enable) {

    if (enable) {
        enabled_media_types_ |= mediaType;
    } else {
        enabled_media_types_ &= ~mediaType;
    }

    if (sdk_ && sdk_opened_) {
        try {
            applyMediaConfig(/*apply_defaults=*/true);
        } catch (const Exception& e) {
            RTMS_LOG(Warn, "config", log_stream_id_, "Failed to update media configuration: " << e.what());
        }
    }
}

// ---- Connection options -----------------------------------------------------

void Client::validateTransportProtocol(int protocol) {
    if (protocol != static_cast<int>(TRANSPORT_PROTOCOL::WEBSOCKET) &&
        protocol != static_cast<int>(TRANSPORT_PROTOCOL::SRT)) {
        throw Exception(RTMS_SDK_INVALID_ARGS,
                        "Invalid transport protocol " + std::to_string(protocol) +
                        ": expected TransportProtocol.WEBSOCKET (1) or TransportProtocol.SRT (5)");
    }
#if !RTMS_SDK_HAS_OPTIONS
    if (protocol != static_cast<int>(TRANSPORT_PROTOCOL::WEBSOCKET)) {
        throw Exception(RTMS_SDK_NOT_EXIST,
                        string("SRT transport is not supported by the RTMS SDK on this platform (") +
                        platformName() + ")");
    }
#endif
}

void Client::validateMessageFormat(int format) {
    if (format != static_cast<int>(MESSAGE_FORMAT::JSON) &&
        format != static_cast<int>(MESSAGE_FORMAT::PROTOBUF)) {
        throw Exception(RTMS_SDK_INVALID_ARGS,
                        "Invalid message format " + std::to_string(format) +
                        ": expected MessageFormat.JSON (1) or MessageFormat.PROTOBUF (2)");
    }
#if !RTMS_SDK_HAS_OPTIONS
    if (format != static_cast<int>(MESSAGE_FORMAT::JSON)) {
        throw Exception(RTMS_SDK_NOT_EXIST,
                        string("Protobuf message format is not supported by the RTMS SDK on this platform (") +
                        platformName() + ")");
    }
#endif
}

void Client::validateJsonMode(bool enable) {
#if !RTMS_SDK_HAS_OPTIONS
    if (enable) {
        throw Exception(RTMS_SDK_NOT_EXIST,
                        string("JSON mode is not supported by the RTMS SDK on this platform (") +
                        platformName() + ")");
    }
#else
    (void)enable;
#endif
}

void Client::validateProxyCompatibility(int protocol, const string& proxy_type) {
    if (protocol == static_cast<int>(TRANSPORT_PROTOCOL::SRT) && !proxy_type.empty()) {
        throw Exception(RTMS_SDK_INVALID_ARGS,
                        "SRT transport cannot be combined with a proxy (setProxy); "
                        "use TransportProtocol.WEBSOCKET or remove the proxy");
    }
}

void Client::setTransportProtocol(int protocol) {
    requireSdk("setTransportProtocol");
    requireNotJoined("setTransportProtocol");
    validateTransportProtocol(protocol);
    validateProxyCompatibility(protocol, proxy_type_);
    transport_protocol_ = protocol;
    RTMS_LOG(Debug, "config", log_stream_id_, "transport protocol set to " << protocol);
}

void Client::setMessageFormat(int format) {
    requireSdk("setMessageFormat");
    requireNotJoined("setMessageFormat");
    validateMessageFormat(format);
    message_format_ = format;
    RTMS_LOG(Debug, "config", log_stream_id_, "message format set to " << format);
}

void Client::setApplicationLayerEncryption(bool enable) {
    requireSdk("setApplicationLayerEncryption");
    requireNotJoined("setApplicationLayerEncryption");
    ale_ = enable;
    ale_set_ = true;
    RTMS_LOG(Debug, "config", log_stream_id_, "application-layer encryption " << (enable ? "enabled" : "disabled"));
}

void Client::setJsonMode(bool enable) {
    requireSdk("setJsonMode");
    requireNotJoined("setJsonMode");
    validateJsonMode(enable);
    json_mode_ = enable;
    RTMS_LOG(Debug, "config", log_stream_id_, "json mode " << (enable ? "enabled" : "disabled"));
}

int Client::transportProtocol() const { return transport_protocol_; }
int Client::messageFormat() const { return message_format_; }
bool Client::applicationLayerEncryption() const { return ale_; }
bool Client::jsonMode() const { return json_mode_; }

void Client::applyConnectionOptions() {
#if RTMS_SDK_HAS_OPTIONS
    auto apply = [this](int key, int value, const char* name) {
        int v = value;
        int result = sdk_->set_option(key, &v);
        RTMS_LOG(Debug, "config", log_stream_id_, "set_option " << name << "=" << value
                 << " rc=" << result << " (" << sdkResultName(result) << ")");
        throwIfError(result, string("set_option(") + name + ")");
    };
    if (ale_set_) apply(RTMS_FEATURE_OPT_ALE, ale_ ? 1 : 0, "ALE");
    if (transport_protocol_) apply(RTMS_FEATURE_OPT_TRANSMIT_PROTOCOL, transport_protocol_, "TRANSMIT_PROTOCOL");
    if (message_format_) apply(RTMS_FEATURE_OPT_MESSAGE_FORMAT, message_format_, "MESSAGE_FORMAT");
    // The server accepts SRT and protobuf only on signalling protocol V2; the SDK defaults to V1.
    if (usesProtocolV2()) {
        apply(RTMS_FEATURE_OPT_PROTOCOL_VERSION, PROTOCOL_V2, "PROTOCOL_VERSION");
    }
#endif
    // Without the options API, ALE is passed through config(); transport/format
    // can only be the defaults (enforced by the validators), so there is
    // nothing to apply.
}

// ---- Callback registration ----------------------------------------------------

void Client::setOnJoinConfirm(JoinConfirmFn callback) {
    lock_guard<mutex> lock(mutex_);
    join_confirm_callback_ = std::move(callback);
}

void Client::setOnSessionUpdate(SessionUpdateFn callback) {
    lock_guard<mutex> lock(mutex_);
    session_update_callback_ = std::move(callback);
}

void Client::setOnUserUpdate(UserUpdateFn callback) {
    {
        lock_guard<mutex> lock(mutex_);
        user_update_callback_ = std::move(callback);
    }
    RTMS_LOG(Debug, "events", log_stream_id_, "onUserUpdate registered; auto-subscribing [2,3,4]");
    subscribeEvent({
        (int)EVENT_TYPE::ACTIVE_SPEAKER_CHANGE,
        (int)EVENT_TYPE::PARTICIPANT_JOIN,
        (int)EVENT_TYPE::PARTICIPANT_LEAVE,
    });
}

void Client::setOnDeskshareData(DsDataFn callback){
    {
        lock_guard<mutex> lock(mutex_);
        ds_data_callback_ = std::move(callback);
    }
    updateMediaConfiguration(MediaType::DESKSHARE);
}

void Client::setOnAudioData(AudioDataFn callback) {
    {
        lock_guard<mutex> lock(mutex_);
        audio_data_callback_ = std::move(callback);
    }
    updateMediaConfiguration(MediaType::AUDIO);
}

void Client::setOnVideoData(VideoDataFn callback) {
    {
        lock_guard<mutex> lock(mutex_);
        video_data_callback_ = std::move(callback);
    }
    updateMediaConfiguration(MediaType::VIDEO);
}

void Client::setOnTranscriptData(TranscriptDataFn callback) {
    {
        lock_guard<mutex> lock(mutex_);
        transcript_data_callback_ = std::move(callback);
    }
    updateMediaConfiguration(MediaType::TRANSCRIPT);
}

bool Client::setOnChatData(ChatDataFn callback) {
    {
        lock_guard<mutex> lock(mutex_);
        chat_data_callback_ = std::move(callback);
    }
#if RTMS_SDK_HAS_OPTIONS
    chat_rejected_ = false;   // explicit request: try chat again
    updateMediaConfiguration(MediaType::CHAT);
    return true;
#else
    RTMS_LOG(Warn, "core", log_stream_id_, "chat data is not supported by the RTMS SDK on this platform ("
             << platformName() << "); the onChatData callback will not fire");
    return false;
#endif
}

bool Client::setOnAudioDataJson(AudioDataJsonFn callback) {
    {
        lock_guard<mutex> lock(mutex_);
        audio_data_json_callback_ = std::move(callback);
    }
#if RTMS_SDK_HAS_OPTIONS
    updateMediaConfiguration(MediaType::AUDIO);
    return true;
#else
    RTMS_LOG(Warn, "core", log_stream_id_, "audio JSON data is not supported by the RTMS SDK on this platform ("
             << platformName() << "); the onAudioDataJson callback will not fire");
    return false;
#endif
}

bool Client::setOnChatDataJson(ChatDataJsonFn callback) {
    {
        lock_guard<mutex> lock(mutex_);
        chat_data_json_callback_ = std::move(callback);
    }
#if RTMS_SDK_HAS_OPTIONS
    chat_rejected_ = false;
    updateMediaConfiguration(MediaType::CHAT);
    return true;
#else
    RTMS_LOG(Warn, "core", log_stream_id_, "chat JSON data is not supported by the RTMS SDK on this platform ("
             << platformName() << "); the onChatDataJson callback will not fire");
    return false;
#endif
}

void Client::setOnLeave(LeaveFn callback) {
    lock_guard<mutex> lock(mutex_);
    leave_callback_ = std::move(callback);
}

void Client::setOnEventEx(EventExFn callback) {
    lock_guard<mutex> lock(mutex_);
    event_ex_callback_ = std::move(callback);
}

// ---- Event subscriptions --------------------------------------------------------

int Client::eventTypeForCode(int code) {
    switch (static_cast<EVENT_CODE>(code)) {
        case EVENT_CODE::FIRST_PACKET_TIMESTAMP:        return static_cast<int>(EVENT_TYPE::FIRST_PACKET_TIMESTAMP);
        case EVENT_CODE::MEDIA_CONNECTION_INTERRUPTED:  return static_cast<int>(EVENT_TYPE::MEDIA_CONNECTION_INTERRUPTED);
        case EVENT_CODE::MEETING_ACTIVE_SPEAKER_CHANGE: return static_cast<int>(EVENT_TYPE::ACTIVE_SPEAKER_CHANGE);
        case EVENT_CODE::MEETING_PARTICIPANT_JOIN:      return static_cast<int>(EVENT_TYPE::PARTICIPANT_JOIN);
        case EVENT_CODE::MEETING_PARTICIPANT_LEAVE:     return static_cast<int>(EVENT_TYPE::PARTICIPANT_LEAVE);
        case EVENT_CODE::MEETING_SHARING_START:         return static_cast<int>(EVENT_TYPE::SHARING_START);
        case EVENT_CODE::MEETING_SHARING_STOP:          return static_cast<int>(EVENT_TYPE::SHARING_STOP);
        case EVENT_CODE::MEETING_PARTICIPANT_VIDEO_ON:  return static_cast<int>(EVENT_TYPE::PARTICIPANT_VIDEO_ON);
        case EVENT_CODE::MEETING_PARTICIPANT_VIDEO_OFF: return static_cast<int>(EVENT_TYPE::PARTICIPANT_VIDEO_OFF);
        default:                                        return -1;
    }
}

int Client::eventCodeForType(int type) {
    switch (static_cast<EVENT_TYPE>(type)) {
        case EVENT_TYPE::FIRST_PACKET_TIMESTAMP:       return static_cast<int>(EVENT_CODE::FIRST_PACKET_TIMESTAMP);
        case EVENT_TYPE::MEDIA_CONNECTION_INTERRUPTED: return static_cast<int>(EVENT_CODE::MEDIA_CONNECTION_INTERRUPTED);
        case EVENT_TYPE::ACTIVE_SPEAKER_CHANGE:        return static_cast<int>(EVENT_CODE::MEETING_ACTIVE_SPEAKER_CHANGE);
        case EVENT_TYPE::PARTICIPANT_JOIN:             return static_cast<int>(EVENT_CODE::MEETING_PARTICIPANT_JOIN);
        case EVENT_TYPE::PARTICIPANT_LEAVE:            return static_cast<int>(EVENT_CODE::MEETING_PARTICIPANT_LEAVE);
        case EVENT_TYPE::SHARING_START:                return static_cast<int>(EVENT_CODE::MEETING_SHARING_START);
        case EVENT_TYPE::SHARING_STOP:                 return static_cast<int>(EVENT_CODE::MEETING_SHARING_STOP);
        case EVENT_TYPE::PARTICIPANT_VIDEO_ON:         return static_cast<int>(EVENT_CODE::MEETING_PARTICIPANT_VIDEO_ON);
        case EVENT_TYPE::PARTICIPANT_VIDEO_OFF:        return static_cast<int>(EVENT_CODE::MEETING_PARTICIPANT_VIDEO_OFF);
        default:                                       return -1;
    }
}

bool Client::usesProtocolV2() const {
    return transport_protocol_ == static_cast<int>(TRANSPORT_PROTOCOL::SRT) ||
           message_format_ == static_cast<int>(MESSAGE_FORMAT::PROTOBUF);
}

std::vector<int> Client::wireEventIds(const std::vector<int>& events) const {
    // V1 subscribes by event_type and V2 by event_code. Values already in the
    // other scheme are converted; anything else (e.g. ZCC event codes) is sent
    // unchanged.
    // Values below 1000 are event types: the common event codes (1-4) overlap
    // them, so they are never read as codes.
    const bool v2 = usesProtocolV2();
    const int first_meeting_code = static_cast<int>(EVENT_CODE::MEETING_ACTIVE_SPEAKER_CHANGE);
    std::vector<int> wire;
    wire.reserve(events.size());
    for (int event : events) {
        const bool is_code = event >= first_meeting_code;
        int mapped = -1;
        if (v2 && !is_code) mapped = eventCodeForType(event);
        if (!v2 && is_code) mapped = eventTypeForCode(event);
        wire.push_back(mapped >= 0 ? mapped : event);
    }
    if (wire != events) {
        RTMS_LOG(Debug, "events", log_stream_id_, "event ids " << joinInts(events) << " sent as "
                 << (v2 ? "protocol V2 event codes " : "event types ") << joinInts(wire));
    }
    return wire;
}

bool Client::isImplicitEvent(int event) {
    return event == static_cast<int>(EVENT_TYPE::FIRST_PACKET_TIMESTAMP) ||
           event == static_cast<int>(EVENT_TYPE::MEDIA_CONNECTION_INTERRUPTED);
}

void Client::subscribeEvent(const std::vector<int>& events) {
    if (events.empty()) return;
    requireSdk("subscribeEvent");

    warnOnSuspiciousEventIds(events, log_stream_id_);

    std::vector<int> implicit;
    const std::vector<int> to_send = withoutImplicitEvents(events, &implicit);

    std::unique_lock<mutex> lock(mutex_);
    for (int event : implicit) {
        if (std::find(subscribed_events_.begin(), subscribed_events_.end(), event) == subscribed_events_.end()) {
            subscribed_events_.push_back(event);
        }
    }
    if (!implicit.empty()) {
        RTMS_LOG(Debug, "events", log_stream_id_, "event " << joinInts(implicit)
                 << " is delivered without a subscription; not sent in the subscription request");
    }
    if (to_send.empty()) return;

    // Tearing down (release() is clearing callbacks): the auto-subscriptions in
    // setOnUserUpdate/setOnParticipantVideo must not reach an SDK session that
    // may already be gone, or release() fails before freeing the handle.
    if (closing_) {
        RTMS_LOG(Trace, "events", log_stream_id_, "subscribe " << joinInts(events) << " skipped: client is closing");
        return;
    }

    // If not yet joined, queue the subscriptions for later
    if (!join_confirmed_) {
        for (int event : to_send) {
            if (std::find(pending_event_subscriptions_.begin(),
                         pending_event_subscriptions_.end(), event) ==
                         pending_event_subscriptions_.end()) {
                pending_event_subscriptions_.push_back(event);
            }
        }
        RTMS_LOG(Trace, "events", log_stream_id_, "subscribe " << joinInts(to_send)
                 << " queued until join confirm; pending=" << joinInts(pending_event_subscriptions_));
        return;
    }

    // Already joined - subscribe immediately (release lock first to avoid holding during SDK call)
    lock.unlock();
    std::vector<int> wire = wireEventIds(to_send);
    int result = sdk_->subscribe_event(wire.data(), static_cast<int>(wire.size()));
    RTMS_LOG(Trace, "events", log_stream_id_, "subscribe_event " << joinInts(to_send)
             << " rc=" << result << " (" << sdkResultName(result) << ")");
    lock.lock();

    if (result != RTMS_SDK_OK) {
        RTMS_LOG(Warn, "events", log_stream_id_, "subscribe_event " << joinInts(to_send)
                 << " failed rc=" << result << " (" << sdkResultName(result) << ")");
        throw Exception(result, "subscribe_event failed");
    }

    // Track subscribed events for cleanup
    for (int event : to_send) {
        if (std::find(subscribed_events_.begin(), subscribed_events_.end(), event) == subscribed_events_.end()) {
            subscribed_events_.push_back(event);
        }
    }
}

void Client::unsubscribeEvent(const std::vector<int>& requested) {
    if (requested.empty()) return;
    requireSdk("unsubscribeEvent");

    // Implicit events were never sent, so there is nothing to unsubscribe on the server.
    std::vector<int> implicit;
    const std::vector<int> events = withoutImplicitEvents(requested, &implicit);
    if (!implicit.empty()) {
        lock_guard<mutex> lock(mutex_);
        for (int event : implicit) {
            subscribed_events_.erase(std::remove(subscribed_events_.begin(), subscribed_events_.end(), event),
                                     subscribed_events_.end());
        }
    }
    if (events.empty()) return;

    {
        lock_guard<mutex> lock(mutex_);
        if (!join_confirmed_) {
            // Not joined yet: just drop the events from the pending queue so
            // they are never subscribed.
            for (int event : events) {
                pending_event_subscriptions_.erase(
                    std::remove(pending_event_subscriptions_.begin(), pending_event_subscriptions_.end(), event),
                    pending_event_subscriptions_.end());
            }
            RTMS_LOG(Trace, "events", log_stream_id_, "unsubscribe " << joinInts(events)
                     << " before join confirm; pending=" << joinInts(pending_event_subscriptions_));
            return;
        }
    }

    std::vector<int> wire = wireEventIds(events);
    int result = sdk_->unsubscribe_event(wire.data(), static_cast<int>(wire.size()));
    RTMS_LOG(Trace, "events", log_stream_id_, "unsubscribe_event " << joinInts(events)
             << " rc=" << result << " (" << sdkResultName(result) << ")");
    throwIfError(result, "unsubscribe_event");

    // Remove from tracked events
    lock_guard<mutex> lock(mutex_);
    for (int event : events) {
        subscribed_events_.erase(
            std::remove(subscribed_events_.begin(), subscribed_events_.end(), event),
            subscribed_events_.end()
        );
    }
}

std::vector<int> Client::subscribedEvents() const {
    lock_guard<mutex> lock(mutex_);
    return subscribed_events_;
}

std::vector<int> Client::pendingEvents() const {
    lock_guard<mutex> lock(mutex_);
    return pending_event_subscriptions_;
}

std::vector<int> Client::failedSubscriptions() const {
    lock_guard<mutex> lock(mutex_);
    return failed_event_subscriptions_;
}

// ---- Media params -------------------------------------------------------------

void Client::setDeskshareParams(const DeskshareParams& ds_params)
{
    // Validate before setting (throws on invalid params)
    ds_params.validate();

    media_params_.setDeskshareParams(ds_params);

    // If deskshare is already enabled, reconfigure with the new params
    // without filling in defaults for other media types
    if (enabled_media_types_ & MediaType::DESKSHARE) {
        try {
            applyMediaConfig(/*apply_defaults=*/false);
        } catch (const Exception& e) {
            RTMS_LOG(Warn, "config", log_stream_id_, "Failed to reconfigure deskshare params: " << e.what());
        }
    }
}

void Client::setVideoParams(const VideoParams& video_params)
{
    // Validate before setting (throws on invalid params)
    video_params.validate();

    media_params_.setVideoParams(video_params);

    // If video is already enabled, reconfigure with the new params
    // without filling in defaults for other media types
    if (enabled_media_types_ & MediaType::VIDEO) {
        try {
            applyMediaConfig(/*apply_defaults=*/false);
        } catch (const Exception& e) {
            RTMS_LOG(Warn, "config", log_stream_id_, "Failed to reconfigure video params: " << e.what());
        }
    }
}

void Client::setAudioParams(const AudioParams& audio_params)
{
    // Validate before setting (throws on invalid params)
    audio_params.validate();

    media_params_.setAudioParams(audio_params);

    // If audio is already enabled, reconfigure with the new params
    // without filling in defaults for other media types
    if (enabled_media_types_ & MediaType::AUDIO) {
        try {
            applyMediaConfig(/*apply_defaults=*/false);
        } catch (const Exception& e) {
            RTMS_LOG(Warn, "config", log_stream_id_, "Failed to reconfigure audio params: " << e.what());
        }
    }
}

void Client::setTranscriptParams(const TranscriptParams& transcript_params)
{
    media_params_.setTranscriptParams(transcript_params);

    // If transcript is already enabled, reconfigure with the new params
    if (enabled_media_types_ & MediaType::TRANSCRIPT) {
        try {
            applyMediaConfig(/*apply_defaults=*/false);
        } catch (const Exception& e) {
            RTMS_LOG(Warn, "config", log_stream_id_, "Failed to reconfigure transcript params: " << e.what());
        }
    }
}

void Client::setProxy(const string& proxy_type, const string& proxy_url)
{
    requireSdk("setProxy");
    validateProxyCompatibility(transport_protocol_, proxy_type);
    int result = sdk_->set_proxy(proxy_type.c_str(), proxy_url.c_str());
    // Never log the proxy URL: it may embed credentials.
    RTMS_LOG(Debug, "config", log_stream_id_, "set_proxy type=" << proxy_type << " rc=" << result);
    if (result != 0) {
        throw Exception(result, "setProxy failed: Operation failed");
    }
    proxy_type_ = proxy_type;
}

void Client::subscribeVideo(int user_id, bool subscribe)
{
    requireSdk("subscribeVideo");
    int result = sdk_->send_subscript_video(user_id, subscribe);
    RTMS_LOG(Debug, "video", log_stream_id_, "send_subscript_video user_id=" << user_id
             << " subscribe=" << subscribe << " rc=" << result);
    throwIfError(result, "subscribeVideo");
}

void Client::setOnParticipantVideo(ParticipantVideoFn callback)
{
    {
        lock_guard<mutex> lock(mutex_);
        participant_video_callback_ = std::move(callback);
    }
    RTMS_LOG(Debug, "events", log_stream_id_, "onParticipantVideo registered; auto-subscribing [8,9]");
    subscribeEvent({
        (int)EVENT_TYPE::PARTICIPANT_VIDEO_ON,
        (int)EVENT_TYPE::PARTICIPANT_VIDEO_OFF,
    });
}

void Client::setOnVideoSubscribed(VideoSubscribedFn callback)
{
    lock_guard<mutex> lock(mutex_);
    video_subscribed_callback_ = std::move(callback);
}

// ---- Lifecycle ------------------------------------------------------------------

void Client::join(const string& meeting_uuid, const string& rtms_stream_id,
                    const string& signature, const string& server_url, int timeout) {
    requireSdk("join");
    log_stream_id_ = rtms_stream_id;

    // Never log the signature itself.
    RTMS_LOG(Debug, "core", log_stream_id_, "join meeting_uuid=" << meeting_uuid
             << " server_url=" << server_url << " timeout=" << timeout
             << " signature_len=" << signature.size()
             << " media_types=" << enabled_media_types_
             << " pending_events=" << joinInts(pendingEvents()));

    // Register this client as the sink — replaces the old static callback registry
    int result = sdk_->open(this);
    RTMS_LOG(Trace, "core", log_stream_id_, "open rc=" << result << " (" << sdkResultName(result) << ")");
    throwIfError(result, "open");
    sdk_opened_ = true;
    chat_rejected_ = false;   // new session
    seen_audio_ = seen_video_ = seen_ds_ = seen_transcript_ = seen_chat_ = false;

    // Connection options must be applied before sdk_->join().
    applyConnectionOptions();

    // Apply any media configuration that was registered before join() via
    // setOnAudioData / setOnVideoData / setVideoParams etc. Those calls stored
    // the state in media_params_ / enabled_media_types_ but deferred the actual
    // sdk_->config() call until now (after open).
    if (enabled_media_types_ > 0) {
        try {
            applyMediaConfig(/*apply_defaults=*/true);
        } catch (const Exception& e) {
            RTMS_LOG(Warn, "config", log_stream_id_, "Failed to configure media types before join: " << e.what());
        }
    }

    result = sdk_->join(meeting_uuid.c_str(), rtms_stream_id.c_str(),
                        signature.c_str(), server_url.c_str(), timeout);
    RTMS_LOG(Debug, "core", log_stream_id_, "sdk join rc=" << result << " (" << sdkResultName(result) << ")");
    throwIfError(result, "join");

    lock_guard<mutex> lock(mutex_);
    meeting_uuid_ = meeting_uuid;
    rtms_stream_id_ = rtms_stream_id;
}

void Client::poll() {
    // No-op after release(): a poll timer that outlives the session must not
    // dereference a released SDK handle.
    if (!sdk_) return;
    int result = sdk_->poll();
    if (result != RTMS_SDK_OK) {
        RTMS_LOG(Trace, "core", log_stream_id_, "poll rc=" << result << " (" << sdkResultName(result) << ")");
    }
    throwIfError(result, "poll");
}

void Client::markClosed() {
    lock_guard<mutex> lock(mutex_);
    sdk_opened_ = false;
    closing_ = true;
}

void Client::release() {
    // Idempotent: a second release()/leave() is a no-op.
    if (!sdk_) return;

    int result = sdk_->leave(0);
    RTMS_LOG(Debug, "core", log_stream_id_, "leave rc=" << result << " (" << sdkResultName(result) << ")");

    {
        lock_guard<mutex> lock(mutex_);
        sdk_opened_ = false;
        join_confirmed_ = false;
        pending_event_subscriptions_.clear();
        subscribed_events_.clear();
    }

    rtms_sdk_provider::instance()->release_sdk(sdk_);
    sdk_ = nullptr;
}

string Client::uuid() const {
    lock_guard<mutex> lock(mutex_);
    return meeting_uuid_;
}

string Client::streamId() const {
    lock_guard<mutex> lock(mutex_);
    return rtms_stream_id_;
}

void Client::throwIfError(int result, const string& operation) const {
    if (result != RTMS_SDK_OK) {
        string error_message;
        switch (result) {
            case RTMS_SDK_FAILURE:
                error_message = "Operation failed";
                break;
            case RTMS_SDK_TIMEOUT:
                error_message = "Operation timed out";
                break;
            case RTMS_SDK_NOT_EXIST:
                error_message = "Resource does not exist";
                break;
            case RTMS_SDK_WRONG_TYPE:
                error_message = "Wrong type";
                break;
            case RTMS_SDK_INVALID_STATUS:
                error_message = "Invalid status";
                break;
            case RTMS_SDK_INVALID_ARGS:
                error_message = "Invalid arguments";
                break;
            default:
                error_message = "Unknown error";
                break;
        }
        throw Exception(result, operation + " failed: " + error_message);
    }
}

void Client::processPendingSubscriptions() {
    // Called with mutex_ already held
    if (pending_event_subscriptions_.empty()) return;

    // Process all pending subscriptions now that we're joined
    std::vector<int> wire = wireEventIds(pending_event_subscriptions_);
    int result = sdk_ ? sdk_->subscribe_event(wire.data(), static_cast<int>(wire.size())) : RTMS_SDK_INVALID_STATUS;

    RTMS_LOG(Trace, "events", log_stream_id_, "flush pending subscriptions "
             << joinInts(pending_event_subscriptions_) << " rc=" << result << " (" << sdkResultName(result) << ")");

    if (result == RTMS_SDK_OK) {
        // Move pending to subscribed
        for (int event : pending_event_subscriptions_) {
            if (std::find(subscribed_events_.begin(), subscribed_events_.end(), event) ==
                subscribed_events_.end()) {
                subscribed_events_.push_back(event);
            }
        }
    } else {
        // Record failures so they are observable.
        RTMS_LOG(Warn, "events", log_stream_id_, "event subscription " << joinInts(pending_event_subscriptions_)
                 << " was rejected by the SDK after join confirm (rc=" << result << " " << sdkResultName(result)
                 << "); these events will not be delivered");
        for (int event : pending_event_subscriptions_) {
            if (std::find(failed_event_subscriptions_.begin(), failed_event_subscriptions_.end(), event) ==
                failed_event_subscriptions_.end()) {
                failed_event_subscriptions_.push_back(event);
            }
        }
    }
    pending_event_subscriptions_.clear();
}

// ============================================================================
// rtms_sdk_sink virtual overrides
//
// User callbacks are copied under mutex_ and invoked WITHOUT holding it, so a
// callback may call back into the client (e.g. subscribeEvent() from
// onJoinConfirm) without self-deadlocking on the non-recursive mutex.
// ============================================================================

void Client::on_join_confirm(int reason) {
    JoinConfirmFn callback;
    {
        lock_guard<mutex> lock(mutex_);

        // Mark as joined FIRST
        join_confirmed_ = true;

        if (reason != 0) {
            RTMS_LOG(Warn, "core", log_stream_id_, "join confirm reported failure reason=" << reason
                     << "; pending subscriptions " << joinInts(pending_event_subscriptions_) << " are still flushed");
        } else {
            RTMS_LOG(Debug, "core", log_stream_id_, "join confirmed");
        }

        // Process any pending event subscriptions before user callback
        processPendingSubscriptions();
        callback = join_confirm_callback_;
    }

    // Then invoke user callback
    if (callback) {
        callback(reason);
    }
}

void Client::on_session_update(int op, struct session_info* sess) {
    if (!sess) return;
    SessionUpdateFn callback;
    {
        lock_guard<mutex> lock(mutex_);
        callback = session_update_callback_;
    }
    Session session(*sess);
    RTMS_LOG(Debug, "session", log_stream_id_, "session update op=" << op << " session_id=" << session.sessionId()
             << " status=" << session.status());
    if (callback) {
        callback(op, session);
    }
}

// onUserUpdate is driven by the participant join/leave events (see on_event_ex).
// The SDK's own user-update callback is not used: it does not report every
// leave, and using both would deliver each change twice.
void Client::on_user_update(int op, struct participant_info* pi) {
    RTMS_LOG(Trace, "events", log_stream_id_, "sdk user update op=" << op
             << " participant_id=" << (pi ? pi->participant_id : -1) << " (onUserUpdate uses participant events)");
}

namespace {
// Logs the first frame of each media type at TRACE, so traces show that data
// is flowing without flooding the log.
void traceFirstFrame(std::atomic<bool>& seen, const char* media, const string& stream_id,
                     int size, uint64_t timestamp, const Metadata& md) {
    if (seen.load(std::memory_order_relaxed) || !::rtms::log::enabled(::rtms::log::Level::Trace)) return;
    if (seen.exchange(true)) return;
    RTMS_LOG(Trace, "media", stream_id, "first " << media << " frame size=" << size << " ts=" << timestamp
             << " user_id=" << md.userId() << " user_name_len=" << md.userName().size()
             << " channel_id_len=" << md.channelId().size());
}
}  // namespace

void Client::on_ds_data(unsigned char* data_buf, int size, uint64_t timestamp, struct rtms_metadata* md) {
    if (!(data_buf && size > 0 && md)) return;
    DsDataFn callback;
    {
        lock_guard<mutex> lock(mutex_);
        callback = ds_data_callback_;
    }
    if (!callback) return;
    vector<uint8_t> data(data_buf, data_buf + size);
    Metadata metadata(*md);
    traceFirstFrame(seen_ds_, "deskshare", log_stream_id_, size, timestamp, metadata);
    callback(data, timestamp, metadata);
}

void Client::on_audio_data(unsigned char* data_buf, int size, uint64_t timestamp, struct rtms_metadata* md) {
    if (!(data_buf && size > 0 && md)) return;
    AudioDataFn callback;
    {
        lock_guard<mutex> lock(mutex_);
        callback = audio_data_callback_;
    }
    if (!callback) return;
    vector<uint8_t> data(data_buf, data_buf + size);
    Metadata metadata(*md);
    traceFirstFrame(seen_audio_, "audio", log_stream_id_, size, timestamp, metadata);
    callback(data, timestamp, metadata);
}

void Client::on_video_data(unsigned char* data_buf, int size, uint64_t timestamp, struct rtms_metadata* md) {
    if (!(data_buf && size > 0 && md)) return;
    VideoDataFn callback;
    {
        lock_guard<mutex> lock(mutex_);
        callback = video_data_callback_;
    }
    if (!callback) return;
    vector<uint8_t> data(data_buf, data_buf + size);
    Metadata metadata(*md);
    traceFirstFrame(seen_video_, "video", log_stream_id_, size, timestamp, metadata);
    callback(data, timestamp, metadata);
}

void Client::on_transcript_data(unsigned char* data_buf, int size, uint64_t timestamp, struct rtms_metadata* md) {
    if (!(data_buf && size > 0 && md)) return;
    TranscriptDataFn callback;
    {
        lock_guard<mutex> lock(mutex_);
        callback = transcript_data_callback_;
    }
    if (!callback) return;
    vector<uint8_t> data(data_buf, data_buf + size);
    Metadata metadata(*md);
    traceFirstFrame(seen_transcript_, "transcript", log_stream_id_, size, timestamp, metadata);
    callback(data, timestamp, metadata);
}

#if RTMS_SDK_HAS_OPTIONS
void Client::on_chat_data(unsigned char* data_buf, int size, uint64_t timestamp, struct rtms_metadata* md) {
    if (!(data_buf && size > 0)) return;
    ChatDataFn callback;
    {
        lock_guard<mutex> lock(mutex_);
        callback = chat_data_callback_;
    }
    if (!callback) return;
    vector<uint8_t> data(data_buf, data_buf + size);
    // Chat metadata is passed through and read defensively.
    rtms_metadata empty{};
    Metadata metadata(md ? *md : empty);
    traceFirstFrame(seen_chat_, "chat", log_stream_id_, size, timestamp, metadata);
    callback(data, timestamp, metadata);
}

void Client::on_audio_data_json(unsigned char* data_buf, int size, uint64_t timestamp, const char* json, int json_len) {
    if (!(data_buf && size > 0)) return;
    AudioDataJsonFn callback;
    {
        lock_guard<mutex> lock(mutex_);
        callback = audio_data_json_callback_;
    }
    if (!callback) return;
    vector<uint8_t> data(data_buf, data_buf + size);
    string json_str = (json && json_len > 0) ? string(json, json_len) : string();
    callback(data, timestamp, json_str);
}

void Client::on_chat_data_json(unsigned char* data_buf, int size, uint64_t timestamp, const char* json, int json_len) {
    if (!(data_buf && size > 0)) return;
    ChatDataJsonFn callback;
    {
        lock_guard<mutex> lock(mutex_);
        callback = chat_data_json_callback_;
    }
    if (!callback) return;
    vector<uint8_t> data(data_buf, data_buf + size);
    string json_str = (json && json_len > 0) ? string(json, json_len) : string();
    callback(data, timestamp, json_str);
}
#endif

void Client::on_leave(int reason) {
    LeaveFn callback;
    {
        lock_guard<mutex> lock(mutex_);
        callback = leave_callback_;
    }
    RTMS_LOG(Debug, "core", log_stream_id_, "leave reason=" << reason);
    if (callback) {
        callback(reason);
    }
}

void Client::on_event_ex(const std::string& compact_str) {
    if (compact_str.empty()) return;
    EventExFn callback;
    UserUpdateFn user_update;
    {
        lock_guard<mutex> lock(mutex_);
        callback = event_ex_callback_;
        user_update = user_update_callback_;
    }
    RTMS_LOG(Trace, "events", log_stream_id_, "on_event_ex " << compact_str
             << (callback || user_update ? "" : " (no handler registered)"));
    if (callback) {
        callback(compact_str);
    }
    if (user_update) {
        deliverUserUpdates(compact_str, user_update);
    }
}

void Client::deliverUserUpdates(const std::string& compact_str, const UserUpdateFn& callback) {
    ParticipantEvent event;
    if (!parseParticipantEvent(compact_str, &event)) return;
    int op;
    if (event.event_type == static_cast<int>(EVENT_TYPE::PARTICIPANT_JOIN)) {
        op = USER_JOIN;
    } else if (event.event_type == static_cast<int>(EVENT_TYPE::PARTICIPANT_LEAVE)) {
        op = USER_LEAVE;
    } else {
        return;
    }
    for (const auto& p : event.participants) {
        callback(op, Participant(p.first, p.second));
    }
}

void Client::on_participant_video(std::vector<int> users, bool is_on) {
    ParticipantVideoFn callback;
    {
        lock_guard<mutex> lock(mutex_);
        callback = participant_video_callback_;
    }
    RTMS_LOG(Trace, "video", log_stream_id_, "participant video " << (is_on ? "on" : "off") << " users=" << joinInts(users));
    if (callback) {
        callback(users, is_on);
    }
}

void Client::on_video_subscript_resp(int user_id, int status, std::string error) {
    VideoSubscribedFn callback;
    {
        lock_guard<mutex> lock(mutex_);
        callback = video_subscribed_callback_;
    }
    RTMS_LOG(Debug, "video", log_stream_id_, "video subscription response user_id=" << user_id
             << " status=" << status << (error.empty() ? "" : " error=" + error));
    if (callback) {
        callback(user_id, status, error);
    }
}

}  // namespace rtms
