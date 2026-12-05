/**
 * C++ unit tests for the v1.2 core changes:
 *   - 2026-11 SDK integration (set_option, SRT, protobuf, ALE, chat,
 *     channel_id, AI interpreter user ids) and legacy-SDK fallbacks
 *   - config() feature_ids / ALE plumbing on both SDK generations
 *   - lifecycle hardening (#131, #103): idempotent release, post-release calls
 *   - event subscription observability (ZSEE-210961)
 *   - defensive metadata reads (uninitialized SDK metadata)
 *   - core logging (rtms_log.h)
 *
 * Built against whichever SDK headers CMake finds; tests that only apply to
 * one SDK generation are guarded with RTMS_SDK_HAS_OPTIONS.
 */

#include <catch2/catch_test_macros.hpp>
#include <catch2/matchers/catch_matchers_string.hpp>

#include "rtms.h"
#include "rtms_log.h"
#include "mock_sdk.h"

#include <algorithm>
#include <cstring>
#include <string>
#include <vector>

#if defined(__linux__)
#include <sys/mman.h>
#include <unistd.h>
#endif

using namespace rtms;
using Catch::Matchers::ContainsSubstring;

namespace {

struct Reset {
    Reset() {
        g_mock_state.reset();
        log::setLevel(log::Level::Info);
        log::setSink(log::Sink::Queue);
        (void)log::drain();
    }
    ~Reset() {
        log::setSink(log::Sink::Stderr);
        (void)log::drain();
    }
};

void joinClient(Client& c) {
    c.join("uuid-1", "stream-1", "sig", "wss://example.zoom.us");
}

size_t indexOf(const std::vector<std::string>& log, const std::string& prefix) {
    for (size_t i = 0; i < log.size(); ++i) {
        if (log[i].rfind(prefix, 0) == 0) return i;
    }
    return log.size();
}

bool anyRecordContains(const std::vector<log::Record>& records, log::Level lvl, const std::string& needle) {
    return std::any_of(records.begin(), records.end(), [&](const log::Record& r) {
        return r.level == lvl && r.message.find(needle) != std::string::npos;
    });
}

}  // namespace

// ============================================================================
// config() plumbing
// ============================================================================

TEST_CASE("config() always passes FEATURE_RTMS_APP as feature_ids", "[client][config][sdk]") {
    Reset _;
    Client c;
    c.setOnAudioData([](const vector<uint8_t>&, uint64_t, const Metadata&) {});
    joinClient(c);
    REQUIRE(g_mock_state.config_calls >= 1);
    // Regression guard: with the 2026-11 header, passing the old ALE argument
    // positionally would silently bind to feature_ids (sending 0).
    CHECK(g_mock_state.last_feature_ids == FEATURE_RTMS_APP);
}

TEST_CASE("Application-layer encryption is off by default (v1.1 behaviour)", "[client][options][ale]") {
    Reset _;
    Client c;
    c.setOnAudioData([](const vector<uint8_t>&, uint64_t, const Metadata&) {});
    joinClient(c);
    CHECK(g_mock_state.last_ale == 0);
    CHECK_FALSE(c.applicationLayerEncryption());
#if RTMS_SDK_HAS_OPTIONS
    CHECK(g_mock_state.set_option_calls == 0);   // nothing set -> nothing applied
#endif
}

TEST_CASE("setApplicationLayerEncryption(true) reaches the SDK on both SDK generations", "[client][options][ale]") {
    Reset _;
    Client c;
    c.setOnAudioData([](const vector<uint8_t>&, uint64_t, const Metadata&) {});
    c.setApplicationLayerEncryption(true);
    joinClient(c);
    CHECK(g_mock_state.last_ale == 1);
#if RTMS_SDK_HAS_OPTIONS
    const auto& log = g_mock_state.call_log;
    size_t open_i = indexOf(log, "open");
    size_t opt_i = indexOf(log, "set_option:1=1");
    size_t join_i = indexOf(log, "join");
    REQUIRE(opt_i < log.size());
    CHECK(open_i < opt_i);
    CHECK(opt_i < join_i);
#endif
}

TEST_CASE("enableX(false) clears only that media type (bitmask fix)", "[client][config]") {
    Reset _;
    Client c;
    c.setOnAudioData([](const vector<uint8_t>&, uint64_t, const Metadata&) {});
    c.setOnVideoData([](const vector<uint8_t>&, uint64_t, const Metadata&) {});
    joinClient(c);
    REQUIRE((g_mock_state.last_media_types & (SDK_AUDIO | SDK_VIDEO)) == (SDK_AUDIO | SDK_VIDEO));

    c.enableAudio(false);
    CHECK((g_mock_state.last_media_types & SDK_AUDIO) == 0);
    CHECK((g_mock_state.last_media_types & SDK_VIDEO) == SDK_VIDEO);
}

TEST_CASE("Transcript-only client passes non-null params to config()", "[client][config][transcript]") {
    Reset _;
    Client c;
    TranscriptParams tp;
    tp.setSrcLanguage(static_cast<int>(TRANSCRIPT_LANGUAGE::ENGLISH));
    c.setTranscriptParams(tp);
    c.setOnTranscriptData([](const vector<uint8_t>&, uint64_t, const Metadata&) {});
    joinClient(c);
    CHECK_FALSE(g_mock_state.last_config_params_null);
    REQUIRE(g_mock_state.last_transcript_params.has_value());
    CHECK(g_mock_state.last_transcript_params->src_language == static_cast<int>(TRANSCRIPT_LANGUAGE::ENGLISH));
}

// ============================================================================
// Connection options: transport protocol / message format
// ============================================================================

TEST_CASE("Invalid transport/format values are rejected with INVALID_ARGS", "[client][options]") {
    Reset _;
    Client c;
    try {
        c.setTransportProtocol(3);   // UDP: not accepted by the SDK
        FAIL("expected exception");
    } catch (const Exception& e) {
        CHECK(e.code() == RTMS_SDK_INVALID_ARGS);
        CHECK_THAT(e.what(), ContainsSubstring("Invalid transport protocol 3"));
    }
    try {
        c.setMessageFormat(7);
        FAIL("expected exception");
    } catch (const Exception& e) {
        CHECK(e.code() == RTMS_SDK_INVALID_ARGS);
        CHECK_THAT(e.what(), ContainsSubstring("Invalid message format 7"));
    }
}

TEST_CASE("Default transport/format values are accepted on every platform", "[client][options]") {
    Reset _;
    Client c;
    REQUIRE_NOTHROW(c.setTransportProtocol(static_cast<int>(TRANSPORT_PROTOCOL::WEBSOCKET)));
    REQUIRE_NOTHROW(c.setMessageFormat(static_cast<int>(MESSAGE_FORMAT::JSON)));
    REQUIRE_NOTHROW(joinClient(c));
}

TEST_CASE("Options must be set before join()", "[client][options]") {
    Reset _;
    Client c;
    joinClient(c);
    try {
        c.setTransportProtocol(static_cast<int>(TRANSPORT_PROTOCOL::WEBSOCKET));
        FAIL("expected exception");
    } catch (const Exception& e) {
        CHECK(e.code() == RTMS_SDK_INVALID_STATUS);
        CHECK_THAT(e.what(), ContainsSubstring("must be called before join()"));
    }
    CHECK_THROWS_AS(c.setMessageFormat(1), Exception);
    CHECK_THROWS_AS(c.setApplicationLayerEncryption(true), Exception);
    CHECK_THROWS_AS(c.setJsonMode(true), Exception);
}

TEST_CASE("setJsonMode(false) is accepted on every platform", "[client][options][json-mode]") {
    Reset _;
    Client c;
    CHECK_FALSE(c.jsonMode());
    REQUIRE_NOTHROW(c.setJsonMode(false));
    CHECK_FALSE(c.jsonMode());
}

#if RTMS_SDK_HAS_OPTIONS

TEST_CASE("SRT and protobuf are applied via set_option before join", "[client][options][sdk-options]") {
    Reset _;
    Client c;
    c.setTransportProtocol(static_cast<int>(TRANSPORT_PROTOCOL::SRT));
    c.setMessageFormat(static_cast<int>(MESSAGE_FORMAT::PROTOBUF));
    joinClient(c);

    const auto& opts = g_mock_state.options_set;
    CHECK(std::find(opts.begin(), opts.end(), std::make_pair((int)RTMS_FEATURE_OPT_TRANSMIT_PROTOCOL, (int)SRT)) != opts.end());
    CHECK(std::find(opts.begin(), opts.end(), std::make_pair((int)RTMS_FEATURE_OPT_MESSAGE_FORMAT, (int)RTMS_MESSAGE_FORMAT_PROTOBUF)) != opts.end());
    CHECK(indexOf(g_mock_state.call_log, "set_option:2=5") < indexOf(g_mock_state.call_log, "join"));
    // The server accepts SRT and protobuf only on signalling protocol V2.
    CHECK(std::find(opts.begin(), opts.end(), std::make_pair((int)RTMS_FEATURE_OPT_PROTOCOL_VERSION, (int)PROTOCOL_V2)) != opts.end());
    CHECK(indexOf(g_mock_state.call_log, "set_option:4=2") < indexOf(g_mock_state.call_log, "join"));
}

TEST_CASE("SRT alone and protobuf alone each select protocol V2", "[client][options][sdk-options]") {
    for (int which = 0; which < 2; which++) {
        Reset _;
        Client c;
        if (which == 0) c.setTransportProtocol(static_cast<int>(TRANSPORT_PROTOCOL::SRT));
        else c.setMessageFormat(static_cast<int>(MESSAGE_FORMAT::PROTOBUF));
        joinClient(c);
        const auto& opts = g_mock_state.options_set;
        CHECK(std::find(opts.begin(), opts.end(), std::make_pair((int)RTMS_FEATURE_OPT_PROTOCOL_VERSION, (int)PROTOCOL_V2)) != opts.end());
    }
}

TEST_CASE("WebSocket + JSON joins leave the protocol version at the SDK default", "[client][options][sdk-options]") {
    Reset _;
    Client c;
    c.setApplicationLayerEncryption(true);
    joinClient(c);
    for (const auto& o : g_mock_state.options_set) CHECK(o.first != (int)RTMS_FEATURE_OPT_PROTOCOL_VERSION);
}

TEST_CASE("set_option failure fails join()", "[client][options][sdk-options]") {
    Reset _;
    Client c;
    c.setTransportProtocol(static_cast<int>(TRANSPORT_PROTOCOL::SRT));
    g_mock_state.set_option_result = RTMS_SDK_INVALID_ARGS;
    try {
        joinClient(c);
        FAIL("expected exception");
    } catch (const Exception& e) {
        CHECK(e.code() == RTMS_SDK_INVALID_ARGS);
        CHECK_THAT(e.what(), ContainsSubstring("set_option(TRANSMIT_PROTOCOL)"));
    }
    CHECK(g_mock_state.join_calls == 0);
}

TEST_CASE("SRT cannot be combined with a proxy (either order)", "[client][options][proxy][sdk-options]") {
    Reset _;
    SECTION("proxy first") {
        Client c;
        c.setProxy("http", "http://proxy.local:3128");
        CHECK_THROWS_WITH(c.setTransportProtocol(static_cast<int>(TRANSPORT_PROTOCOL::SRT)),
                          ContainsSubstring("SRT transport cannot be combined with a proxy"));
    }
    SECTION("SRT first") {
        Client c;
        c.setTransportProtocol(static_cast<int>(TRANSPORT_PROTOCOL::SRT));
        CHECK_THROWS_WITH(c.setProxy("http", "http://proxy.local:3128"),
                          ContainsSubstring("SRT transport cannot be combined with a proxy"));
        CHECK(g_mock_state.proxy_calls == 0);
    }
}

#else  // legacy SDK (e.g. darwin-arm64 on macos-1.0.4)

TEST_CASE("Legacy SDK: SRT and protobuf report 'not supported on this platform'", "[client][options][legacy]") {
    Reset _;
    Client c;
    try {
        c.setTransportProtocol(static_cast<int>(TRANSPORT_PROTOCOL::SRT));
        FAIL("expected exception");
    } catch (const Exception& e) {
        CHECK(e.code() == RTMS_SDK_NOT_EXIST);
        CHECK_THAT(e.what(), ContainsSubstring("not supported by the RTMS SDK on this platform"));
    }
    CHECK_THROWS_WITH(c.setMessageFormat(static_cast<int>(MESSAGE_FORMAT::PROTOBUF)),
                      ContainsSubstring("not supported by the RTMS SDK on this platform"));
    CHECK_THROWS_WITH(c.setJsonMode(true),
                      ContainsSubstring("not supported by the RTMS SDK on this platform"));
    CHECK_FALSE(c.jsonMode());
}

TEST_CASE("Legacy SDK: JSON callbacks return false and warn", "[client][options][json-mode][legacy]") {
    Reset _;
    Client c;
    CHECK_FALSE(c.setOnAudioDataJson([](const vector<uint8_t>&, uint64_t, const string&) {}));
    CHECK_FALSE(c.setOnChatDataJson([](const vector<uint8_t>&, uint64_t, const string&) {}));
    CHECK(anyRecordContains(log::drain(), log::Level::Warn, "is not supported by the RTMS SDK on this platform"));
}

#endif

TEST_CASE("SDK capability queries match the build", "[client][capabilities]") {
    CHECK(Client::sdkSupportsOptions() == (RTMS_SDK_HAS_OPTIONS != 0));
    CHECK(Client::sdkSupportsChat() == (RTMS_SDK_HAS_OPTIONS != 0));
    CHECK(Client::sdkSupportsChannelId() == (RTMS_SDK_HAS_OPTIONS != 0));
    CHECK(std::string(Client::platformName()).size() > 0);
}


#if RTMS_SDK_HAS_OPTIONS

TEST_CASE("Default path still configures through config()", "[client][config][json-mode][sdk-options]") {
    Reset _;
    Client c;
    c.setOnAudioData([](const vector<uint8_t>&, uint64_t, const Metadata&) {});
    joinClient(c);
    CHECK(g_mock_state.config_calls > 0);
    CHECK(g_mock_state.config_json_calls == 0);
    CHECK(std::find(g_mock_state.call_log.begin(), g_mock_state.call_log.end(), "config_json") == g_mock_state.call_log.end());
}

TEST_CASE("JSON mode configures through config_json() with the audio params", "[client][config][json-mode][sdk-options]") {
    Reset _;
    Client c;
    c.setJsonMode(true);
    CHECK(c.jsonMode());
    REQUIRE(c.setOnAudioDataJson([](const vector<uint8_t>&, uint64_t, const string&) {}));
    joinClient(c);
    CHECK(g_mock_state.config_calls == 0);
    CHECK(g_mock_state.config_json_calls > 0);
    CHECK(g_mock_state.last_feature_ids == FEATURE_RTMS_APP);
    CHECK((g_mock_state.last_media_types & SDK_AUDIO) == SDK_AUDIO);
    CHECK(g_mock_state.last_config_json ==
          R"({"audio":{"content_type":2,"codec":4,"sample_rate":3,"channel":2,"data_opt":2,"duration":20,"frame_size":960}})");
    CHECK(indexOf(g_mock_state.call_log, "config_json") < indexOf(g_mock_state.call_log, "join"));
}

TEST_CASE("JSON mode with chat only sends an empty media object", "[client][config][json-mode][sdk-options]") {
    Reset _;
    Client c;
    c.setJsonMode(true);
    REQUIRE(c.setOnChatDataJson([](const vector<uint8_t>&, uint64_t, const string&) {}));
    joinClient(c);
    CHECK(g_mock_state.config_calls == 0);
    CHECK(g_mock_state.config_json_calls > 0);
    CHECK((g_mock_state.last_media_types & SDK_CHAT) == SDK_CHAT);
    CHECK(g_mock_state.last_config_json == "{}");
}

TEST_CASE("on_audio_data_json delivers the payload and json", "[client][callbacks][json-mode][sdk-options]") {
    Reset _;
    Client c;
    std::vector<uint8_t> received;
    uint64_t received_ts = 0;
    std::string received_json;
    c.setJsonMode(true);
    c.setOnAudioDataJson([&](const vector<uint8_t>& data, uint64_t ts, const string& json) {
        received = data;
        received_ts = ts;
        received_json = json;
    });
    joinClient(c);

    unsigned char buf[] = {0x01, 0x02, 0x03};
    std::string json = R"({"user_id":16778240,"user_name":"Fred"})";
    mock_trigger_audio_data_json(buf, 3, 999ULL, json.data(), static_cast<int>(json.size()));
    CHECK(received == std::vector<uint8_t>({0x01, 0x02, 0x03}));
    CHECK(received_ts == 999ULL);
    CHECK(received_json == json);
}

TEST_CASE("on_chat_data_json delivers the payload and json", "[client][callbacks][json-mode][sdk-options]") {
    Reset _;
    Client c;
    std::string received;
    uint64_t received_ts = 0;
    std::string received_json;
    c.setJsonMode(true);
    c.setOnChatDataJson([&](const vector<uint8_t>& data, uint64_t ts, const string& json) {
        received.assign(data.begin(), data.end());
        received_ts = ts;
        received_json = json;
    });
    joinClient(c);

    std::string msg = "hello";
    std::string json = R"({"message_id":"m1","sender":{"user_id":16778240,"user_name":"Fred"}})";
    mock_trigger_chat_data_json(reinterpret_cast<unsigned char*>(msg.data()), static_cast<int>(msg.size()), 42,
                                json.data(), static_cast<int>(json.size()));
    CHECK(received == msg);
    CHECK(received_ts == 42);
    CHECK(received_json == json);
}

TEST_CASE("JSON callbacks ignore null buffers and null json", "[client][callbacks][json-mode][sdk-options]") {
    Reset _;
    Client c;
    bool called = false;
    std::string received_json = "unset";
    c.setOnAudioDataJson([&](const vector<uint8_t>&, uint64_t, const string& json) {
        called = true;
        received_json = json;
    });
    joinClient(c);
    mock_trigger_audio_data_json(nullptr, 3, 0, "{}", 2);
    CHECK_FALSE(called);
    unsigned char buf[] = {0x01};
    mock_trigger_audio_data_json(buf, 1, 0, nullptr, 0);
    CHECK(called);
    CHECK(received_json.empty());
}

#endif

// ============================================================================
// Chat
// ============================================================================

#if RTMS_SDK_HAS_OPTIONS

TEST_CASE("setOnChatData enables CHAT and delivers payloads", "[client][chat][sdk-options]") {
    Reset _;
    Client c;
    std::string received;
    uint64_t received_ts = 0;
    REQUIRE(c.setOnChatData([&](const vector<uint8_t>& data, uint64_t ts, const Metadata&) {
        received.assign(data.begin(), data.end());
        received_ts = ts;
    }));
    joinClient(c);
    CHECK((g_mock_state.last_media_types & SDK_CHAT) == SDK_CHAT);

    std::string msg = R"({"content":"hello"})";
    rtms_metadata md{};
    mock_trigger_chat_data(reinterpret_cast<unsigned char*>(msg.data()), static_cast<int>(msg.size()), 42, &md);
    CHECK(received == msg);
    CHECK(received_ts == 42);
}

TEST_CASE("Chat metadata is passed through from the SDK", "[client][chat][sdk-options]") {
    Reset _;
    Client c;
    std::string name;
    int user_id = 0;
    c.setOnChatData([&](const vector<uint8_t>&, uint64_t, const Metadata& m) {
        name = m.userName();
        user_id = m.userId();
    });
    joinClient(c);

    char user_name[] = "Ada";
    rtms_metadata md{};
    md.user_name = user_name;
    md.user_id = 77;
    unsigned char payload[] = {'x'};
    mock_trigger_chat_data(payload, 1, 1, &md);
    CHECK(name == "Ada");
    CHECK(user_id == 77);
}

TEST_CASE("Chat with null metadata still delivers the payload", "[client][chat][sdk-options]") {
    Reset _;
    Client c;
    int calls = 0;
    c.setOnChatData([&](const vector<uint8_t>&, uint64_t, const Metadata& m) {
        ++calls;
        CHECK(m.userName().empty());
    });
    joinClient(c);
    unsigned char payload[] = {'x'};
    mock_trigger_chat_data(payload, 1, 1, nullptr);
    CHECK(calls == 1);
}

TEST_CASE("A config() rejection of CHAT does not take down other media", "[client][chat][sdk-options]") {
    Reset _;
    g_mock_state.config_result_with_chat = RTMS_SDK_INVALID_ARGS;
    Client c;
    c.setOnAudioData([](const vector<uint8_t>&, uint64_t, const Metadata&) {});
    c.setOnChatData([](const vector<uint8_t>&, uint64_t, const Metadata&) {});
    REQUIRE_NOTHROW(joinClient(c));
    // Last successful config is audio without chat.
    CHECK((g_mock_state.last_media_types & SDK_AUDIO) == SDK_AUDIO);
    CHECK((g_mock_state.last_media_types & SDK_CHAT) == 0);
}

TEST_CASE("A rejected CHAT bit is not retried on every later reconfigure", "[client][chat][sdk-options]") {
    Reset _;
    g_mock_state.config_result_with_chat = RTMS_SDK_INVALID_ARGS;
    Client c;
    c.setOnAudioData([](const vector<uint8_t>&, uint64_t, const Metadata&) {});
    c.setOnChatData([](const vector<uint8_t>&, uint64_t, const Metadata&) {});
    joinClient(c);
    (void)log::drain();
    const size_t before = g_mock_state.config_media_types_history.size();

    c.setAudioParams(AudioParams());
    c.enableVideo(true);

    const auto& history = g_mock_state.config_media_types_history;
    REQUIRE(history.size() > before);
    for (size_t i = before; i < history.size(); ++i) CHECK((history[i] & SDK_CHAT) == 0);
    CHECK_FALSE(anyRecordContains(log::drain(), log::Level::Warn, "config with CHAT failed"));

    // An explicit request tries chat again (and falls back again on rejection)
    const size_t before_retry = history.size();
    c.enableChat(true);
    bool retried_chat = false;
    for (size_t i = before_retry; i < history.size(); ++i) retried_chat |= (history[i] & SDK_CHAT) != 0;
    CHECK(retried_chat);
    CHECK((history.back() & SDK_CHAT) == 0);
}

#else

TEST_CASE("Legacy SDK: setOnChatData returns false and never sets CHAT", "[client][chat][legacy]") {
    Reset _;
    Client c;
    CHECK_FALSE(c.setOnChatData([](const vector<uint8_t>&, uint64_t, const Metadata&) {}));
    c.setOnAudioData([](const vector<uint8_t>&, uint64_t, const Metadata&) {});
    joinClient(c);
    CHECK((g_mock_state.last_media_types & SDK_CHAT) == 0);
    CHECK(anyRecordContains(log::drain(), log::Level::Warn, "chat data is not supported"));
}

#endif

// ============================================================================
// Metadata: channel_id, AI interpreter additions, defensive reads
// ============================================================================

#if RTMS_SDK_HAS_OPTIONS

TEST_CASE("Metadata exposes ZCC channel_id", "[data][metadata][sdk-options]") {
    char channel[] = "chan-0042";
    rtms_metadata md{};
    md.user_id = -1;
    md.channel_id = channel;
    Metadata m(md);
    CHECK(m.channelId() == "chan-0042");
    CHECK(m.userId() == -1);
}

TEST_CASE("Metadata channel_id null -> empty string", "[data][metadata][sdk-options]") {
    rtms_metadata md{};
    md.channel_id = nullptr;
    CHECK(Metadata(md).channelId().empty());
}

TEST_CASE("AI interpreter exposes per-target user ids and voice clone consent", "[data][metadata][sdk-options]") {
    rtms_metadata md{};
    md.aii.voice_clone_consent = 1;
    md.aii.target_size = 1;
    md.aii.atl[0].user_id_size = 2;
    md.aii.atl[0].user_ids[0] = 4000000000u;   // > INT32_MAX: stays unsigned
    md.aii.atl[0].user_ids[1] = 7u;
    Metadata m(md);
    CHECK(m.aiInterpreter().voiceCloneConsent() == 1);
    REQUIRE(m.aiInterpreter().targets().size() == 1);
    const auto& ids = m.aiInterpreter().targets()[0].userIds();
    REQUIRE(ids.size() == 2);
    CHECK(ids[0] == 4000000000u);
    CHECK(ids[1] == 7u);
}

TEST_CASE("AI interpreter user_id_size out of range -> no ids", "[data][metadata][sdk-options]") {
    rtms_metadata md{};
    md.aii.target_size = 1;
    md.aii.atl[0].user_id_size = MAX_AI_TARGET_USER_NUM + 1;
    CHECK(Metadata(md).aiInterpreter().targets()[0].userIds().empty());
    md.aii.atl[0].user_id_size = -5;
    CHECK(Metadata(md).aiInterpreter().targets()[0].userIds().empty());
}

#else

TEST_CASE("Legacy SDK: channelId/userIds/voiceCloneConsent are empty", "[data][metadata][legacy]") {
    rtms_metadata md{};
    md.aii.target_size = 1;
    Metadata m(md);
    CHECK(m.channelId().empty());
    CHECK(m.aiInterpreter().voiceCloneConsent() == 0);
    CHECK(m.aiInterpreter().targets()[0].userIds().empty());
}

#endif

TEST_CASE("AI interpreter accepts a full target array (off-by-one fix)", "[data][metadata]") {
    rtms_metadata md{};
    const int capacity = static_cast<int>(sizeof(md.aii.atl) / sizeof(md.aii.atl[0]));
    md.aii.target_size = capacity;
    CHECK(static_cast<int>(Metadata(md).aiInterpreter().targets().size()) == capacity);
    md.aii.target_size = capacity + 1;   // out of range = not populated
    CHECK(Metadata(md).aiInterpreter().targets().empty());
}

TEST_CASE("Fixed-size voice_id/engine arrays are read without NUL termination", "[data][metadata]") {
    rtms_metadata md{};
    md.aii.target_size = 1;
    std::memset(md.aii.atl[0].voice_id, 'v', sizeof(md.aii.atl[0].voice_id));   // no NUL
    std::memset(md.aii.atl[0].engine, 'e', sizeof(md.aii.atl[0].engine));
    Metadata m(md);
    CHECK(m.aiInterpreter().targets()[0].voiceId().size() == sizeof(md.aii.atl[0].voice_id));
    CHECK(m.aiInterpreter().targets()[0].engine().size() == sizeof(md.aii.atl[0].engine));
}

TEST_CASE("safeCopyCString handles null, low addresses and truncation", "[data][safe-read]") {
    CHECK(safeCopyCString(nullptr).empty());
    CHECK(safeCopyCString(reinterpret_cast<const char*>(0x10)).empty());
    CHECK(safeCopyCString("hello") == "hello");
    CHECK(safeCopyCString("hello world", 5) == "hello");
    std::string big(10000, 'x');
    CHECK(safeCopyCString(big.c_str()).size() == 4096);
}

#if defined(__linux__)

TEST_CASE("safeCopyCString does not crash on unmapped memory (Linux)", "[data][safe-read][linux]") {
    long page = sysconf(_SC_PAGESIZE);
    void* mem = mmap(nullptr, page * 2, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    REQUIRE(mem != MAP_FAILED);
    char* first = static_cast<char*>(mem);
    char* second = first + page;
    REQUIRE(mprotect(second, page, PROT_NONE) == 0);

    SECTION("pointer into an inaccessible page -> empty") {
        CHECK(safeCopyCString(second).empty());
    }
    SECTION("string running into an inaccessible page -> readable prefix") {
        std::memset(first, 'a', page);   // no NUL before the guard page
        CHECK(safeCopyCString(second - 3) == "aaa");
    }
    munmap(mem, page * 2);
}

TEST_CASE("Metadata built from garbage (uninitialized) SDK memory does not crash (Linux)", "[data][metadata][safe-read][linux]") {
    // Simulates the SDK passing an uninitialized rtms_metadata (observed for
    // chat/video/deskshare in the 2026-11 build): pointer fields are garbage.
    rtms_metadata md;
    std::memset(&md, 0xAA, sizeof(md));
    Metadata m(md);
    CHECK(m.userName().empty());   // 0xAAAA... is not a readable address
    CHECK(m.channelId().empty());
    CHECK(m.aiInterpreter().targets().empty());   // target_size is out of range
}

#endif

// ============================================================================
// Lifecycle hardening (#131, #103)
// ============================================================================

TEST_CASE("release() is idempotent and post-release calls are safe", "[client][lifecycle]") {
    Reset _;
    Client c;
    joinClient(c);
    c.release();
    REQUIRE_NOTHROW(c.release());
    CHECK(g_mock_state.leave_calls == 1);
    CHECK(g_mock_state.release_calls == 1);

    REQUIRE_NOTHROW(c.poll());   // stale poll timer: no-op
    CHECK_THROWS_WITH(c.join("u", "s", "sig", "wss://x"), ContainsSubstring("client has been released"));
    CHECK_THROWS_AS(c.setProxy("http", "http://p"), Exception);
    CHECK_THROWS_AS(c.subscribeVideo(1, true), Exception);
    CHECK_THROWS_AS(c.subscribeEvent({2}), Exception);
}

// ============================================================================
// Event subscription observability (ZSEE-210961)
// ============================================================================

TEST_CASE("unsubscribeEvent before join removes the event from the pending queue", "[client][events]") {
    Reset _;
    Client c;
    c.subscribeEvent({2, 5});
    c.unsubscribeEvent({5});
    CHECK(c.pendingEvents() == std::vector<int>{2});
    CHECK(g_mock_state.unsubscribe_calls == 0);

    joinClient(c);
    mock_trigger_join_confirm(0);
    CHECK(g_mock_state.last_subscribed_events == std::vector<int>{2});
}

TEST_CASE("A rejected pending flush is recorded and logged, not silently dropped", "[client][events]") {
    Reset _;
    Client c;
    c.subscribeEvent({8, 2, 5, 6});
    joinClient(c);
    g_mock_state.subscribe_result = RTMS_SDK_INVALID_ARGS;
    mock_trigger_join_confirm(0);

    CHECK(c.subscribedEvents().empty());
    CHECK(c.failedSubscriptions() == std::vector<int>({8, 2, 5, 6}));
    CHECK(c.pendingEvents().empty());
    CHECK(anyRecordContains(log::drain(), log::Level::Warn, "[8,2,5,6] was rejected by the SDK"));
}

TEST_CASE("Successful flush lists subscribed events in order", "[client][events]") {
    Reset _;
    Client c;
    c.subscribeEvent({8, 2, 5, 6});
    joinClient(c);
    mock_trigger_join_confirm(0);
    CHECK(g_mock_state.last_subscribed_events == std::vector<int>({8, 2, 5, 6}));
    CHECK(c.subscribedEvents() == std::vector<int>({8, 2, 5, 6}));
    CHECK(c.failedSubscriptions().empty());
}

TEST_CASE("A join-confirm callback may subscribe without deadlocking", "[client][events][callbacks]") {
    Reset _;
    Client c;
    bool subscribed_inside = false;
    c.setOnJoinConfirm([&](int) {
        c.subscribeEvent({2});   // re-enters the client (used to self-deadlock)
        subscribed_inside = true;
    });
    joinClient(c);
    mock_trigger_join_confirm(0);
    CHECK(subscribed_inside);
    CHECK(g_mock_state.last_subscribed_events == std::vector<int>{2});
}

TEST_CASE("TRACE logging records the exact subscription batch and rc", "[client][events][log]") {
    Reset _;
    log::setLevel(log::Level::Trace);
    Client c;
    c.subscribeEvent({2});
    joinClient(c);
    mock_trigger_join_confirm(0);
    auto records = log::drain();
    CHECK(anyRecordContains(records, log::Level::Trace, "subscribe [2] queued until join confirm"));
    CHECK(anyRecordContains(records, log::Level::Trace, "flush pending subscriptions [2] rc=0 (RTMS_SDK_OK)"));
}

#if RTMS_SDK_HAS_OPTIONS
TEST_CASE("Protocol V2 (SRT or protobuf) subscribes by event code", "[client][events][sdk-options]") {
    for (int variant = 0; variant < 2; ++variant) {
        Reset _;
        Client c;
        if (variant == 0) c.setTransportProtocol((int)TRANSPORT_PROTOCOL::SRT);
        else c.setMessageFormat((int)MESSAGE_FORMAT::PROTOBUF);
        c.subscribeEvent({2, 3, 4, 7});
        joinClient(c);
        mock_trigger_join_confirm(0);
        CHECK(g_mock_state.last_subscribed_events == std::vector<int>({1000, 1001, 1002}));
        // Tracked lists keep the ids the app used.
        CHECK(c.subscribedEvents() == std::vector<int>({7, 2, 3, 4}));

        c.subscribeEvent({5, 6, 8, 9});
        CHECK(g_mock_state.last_subscribed_events == std::vector<int>({1003, 1004, 1005, 1006}));
        c.subscribeEvent({1001, 2005});   // codes already: sent unchanged
        CHECK(g_mock_state.last_subscribed_events == std::vector<int>({1001, 2005}));
        c.unsubscribeEvent({2});
        CHECK(g_mock_state.last_unsubscribed_events == std::vector<int>({1000}));
    }
}
#endif

TEST_CASE("Protocol V1 subscribes by event type", "[client][events]") {
    Reset _;
    Client c;
    c.subscribeEvent({2, 3});
    joinClient(c);
    mock_trigger_join_confirm(0);
    CHECK(g_mock_state.last_subscribed_events == std::vector<int>({2, 3}));
    c.subscribeEvent({1000, 1004, 2005});   // meeting codes map back; others are sent unchanged
    CHECK(g_mock_state.last_subscribed_events == std::vector<int>({2, 6, 2005}));
}

TEST_CASE("Negative event ids are flagged (still sent)", "[client][events][log]") {
    Reset _;
    Client c;
    c.subscribeEvent({-1});
    CHECK(c.pendingEvents() == std::vector<int>{-1});
    CHECK(anyRecordContains(log::drain(), log::Level::Warn, "is negative"));
}

TEST_CASE("on_event_ex payloads are traced", "[client][events][log]") {
    Reset _;
    log::setLevel(log::Level::Trace);
    Client c;
    joinClient(c);
    mock_trigger_event_ex(R"({"event_type":2,"user_id":1})");
    CHECK(anyRecordContains(log::drain(), log::Level::Trace, "on_event_ex {\"event_type\":2"));
}

// ============================================================================
// Constants
// ============================================================================

TEST_CASE("New event constants have the documented values", "[constants]") {
    CHECK((int)EVENT_CODE::MEETING_ACTIVE_SPEAKER_CHANGE == 1000);
    CHECK((int)EVENT_CODE::ZCC_VOICE_CONFERENCE_PARTICIPANT_LEFT == 2021);
    CHECK((int)EVENT_CODE::ZP_CALL_TRANSFER_COMPLETED == 3003);
    CHECK((int)ZCC_VOICE_EVENT_TYPE::CONFERENCE_PARTICIPANT_LEFT == 29);
    CHECK((int)ZCC_VOICE_EVENT_TYPE::QUEUE_WAITING == 34);
    // ZCC: code = legacy type + 1992
    CHECK((int)EVENT_CODE::ZCC_VOICE_QUEUE_WAITING == (int)ZCC_VOICE_EVENT_TYPE::QUEUE_WAITING + 1992);
    CHECK((int)EVENT_TYPE::CHAT_GROUP_MEMBER_STATUS_UPDATE == 14);
    CHECK((int)TRANSPORT_PROTOCOL::SRT == 5);
    CHECK((int)MESSAGE_FORMAT::PROTOBUF == 2);
}

// ============================================================================
// Core logging
// ============================================================================

TEST_CASE("Log level filtering and OFF", "[log]") {
    Reset _;
    log::setLevel(log::Level::Warn);
    log::write(log::Level::Info, "core", "hidden");
    log::write(log::Level::Warn, "core", "shown", "stream-x");
    auto records = log::drain();
    REQUIRE(records.size() == 1);
    CHECK(records[0].message == "shown");
    CHECK(records[0].stream_id == "stream-x");

    log::setLevel(log::Level::Off);
    log::write(log::Level::Error, "core", "nothing");
    CHECK(log::drain().empty());
}

TEST_CASE("Log level names parse case-insensitively", "[log]") {
    Reset _;
    CHECK(log::setLevelFromString("TRACE"));
    CHECK(log::level() == log::Level::Trace);
    CHECK(log::setLevelFromString("off"));
    CHECK(log::level() == log::Level::Off);
    CHECK_FALSE(log::setLevelFromString("loud"));
}

TEST_CASE("Log queue overflow drops oldest and reports it", "[log]") {
    Reset _;
    log::setQueueCapacity(3);
    for (int i = 0; i < 5; ++i) log::write(log::Level::Error, "core", "m" + std::to_string(i));
    auto records = log::drain();
    log::setQueueCapacity(10000);
    REQUIRE(records.size() == 4);   // overflow notice + 3 newest
    CHECK_THAT(records[0].message, ContainsSubstring("dropped 2 record(s)"));
    CHECK(records[1].message == "m2");
    CHECK(records[3].message == "m4");
}
