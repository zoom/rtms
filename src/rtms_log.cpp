#include "rtms_log.h"

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <mutex>

namespace rtms {
namespace log {

namespace {

#ifdef RTMS_DEBUG
constexpr Level kDefaultLevel = Level::Trace;
#else
constexpr Level kDefaultLevel = Level::Info;
#endif

std::string lower(std::string s) {
    std::transform(s.begin(), s.end(), s.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return s;
}

bool parseLevel(const std::string& name, Level& out) {
    const std::string n = lower(name);
    if (n == "off" || n == "none" || n == "silent") { out = Level::Off; return true; }
    if (n == "error") { out = Level::Error; return true; }
    if (n == "warn" || n == "warning") { out = Level::Warn; return true; }
    if (n == "info") { out = Level::Info; return true; }
    if (n == "debug") { out = Level::Debug; return true; }
    if (n == "trace") { out = Level::Trace; return true; }
    return false;
}

Level initialLevel() {
    const char* env = std::getenv("ZM_RTMS_LOG_LEVEL");
    Level lvl = kDefaultLevel;
    if (env && *env) {
        parseLevel(env, lvl);
    }
    const char* enabled = std::getenv("ZM_RTMS_LOG_ENABLED");
    if (enabled && lower(enabled) == "false") {
        lvl = Level::Off;
    }
    return lvl;
}

bool stderrForced() {
    const char* env = std::getenv("ZM_RTMS_LOG_SINK");
    return env && lower(env) == "stderr";
}

struct State {
    std::atomic<int> level{static_cast<int>(initialLevel())};
    std::atomic<int> sink{static_cast<int>(Sink::Stderr)};
    const bool force_stderr = stderrForced();
    std::mutex mutex;
    std::deque<Record> queue;
    size_t capacity = 10000;
    uint64_t dropped = 0;
};

State& state() {
    static State s;   // thread-safe init (C++11 magic statics)
    return s;
}

int64_t nowMs() {
    using namespace std::chrono;
    return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

void writeStderr(const Record& r) {
    std::fprintf(stderr, "rtms.%-6s | %lld | %-5s | %s%s%s\n",
                 r.component.c_str(),
                 static_cast<long long>(r.timestamp_ms),
                 levelName(r.level),
                 r.stream_id.empty() ? "" : "[",
                 r.stream_id.empty() ? "" : (r.stream_id + "] ").c_str(),
                 r.message.c_str());
    std::fflush(stderr);
}

}  // namespace

Level level() {
    return static_cast<Level>(state().level.load(std::memory_order_relaxed));
}

void setLevel(Level lvl) {
    state().level.store(static_cast<int>(lvl), std::memory_order_relaxed);
}

bool setLevelFromString(const std::string& name) {
    Level lvl;
    if (!parseLevel(name, lvl)) return false;
    setLevel(lvl);
    return true;
}

const char* levelName(Level lvl) {
    switch (lvl) {
        case Level::Off:   return "OFF";
        case Level::Error: return "ERROR";
        case Level::Warn:  return "WARN";
        case Level::Info:  return "INFO";
        case Level::Debug: return "DEBUG";
        case Level::Trace: return "TRACE";
    }
    return "?";
}

Sink sink() {
    State& s = state();
    return s.force_stderr ? Sink::Stderr : static_cast<Sink>(s.sink.load(std::memory_order_relaxed));
}

void setSink(Sink new_sink) {
    state().sink.store(static_cast<int>(new_sink), std::memory_order_relaxed);
}

void write(Level lvl, const std::string& component, const std::string& message,
           const std::string& stream_id) {
    if (!enabled(lvl)) return;
    Record r{nowMs(), lvl, component, message, stream_id};
    if (sink() == Sink::Stderr) {
        writeStderr(r);
        return;
    }
    State& s = state();
    std::lock_guard<std::mutex> lock(s.mutex);
    if (s.capacity == 0) {
        ++s.dropped;
        return;
    }
    while (s.queue.size() >= s.capacity) {
        s.queue.pop_front();
        ++s.dropped;
    }
    s.queue.push_back(std::move(r));
}

std::vector<Record> drain() {
    State& s = state();
    std::vector<Record> out;
    uint64_t dropped = 0;
    {
        std::lock_guard<std::mutex> lock(s.mutex);
        out.reserve(s.queue.size() + 1);
        dropped = s.dropped;
        s.dropped = 0;
        if (dropped > 0) {
            out.push_back(Record{nowMs(), Level::Warn, "core",
                                 "log queue overflow: dropped " + std::to_string(dropped) +
                                     " record(s); drain more often or lower ZM_RTMS_LOG_LEVEL",
                                 ""});
        }
        for (auto& r : s.queue) out.push_back(std::move(r));
        s.queue.clear();
    }
    return out;
}

uint64_t droppedSinceLastDrain() {
    State& s = state();
    std::lock_guard<std::mutex> lock(s.mutex);
    return s.dropped;
}

void setQueueCapacity(size_t capacity) {
    State& s = state();
    std::lock_guard<std::mutex> lock(s.mutex);
    s.capacity = capacity;
    while (s.queue.size() > s.capacity) {
        s.queue.pop_front();
        ++s.dropped;
    }
}

}  // namespace log
}  // namespace rtms
