#ifndef RTMS_LOG_H
#define RTMS_LOG_H

// Runtime-configurable logging for the RTMS C++ core.
//
// Records are NOT written from inside SDK callbacks or while locks are held.
// By default they go to a bounded in-memory queue that each language binding
// drains (after poll() and after API calls) and forwards to its own logger
// (index.ts Logger / Python logging). This avoids lock inversion with the
// client mutex, the Python GIL and the JS thread.
//
// Configuration:
//   ZM_RTMS_LOG_LEVEL = off|error|warn|info|debug|trace   (default: info)
//   ZM_RTMS_LOG_SINK  = queue|stderr   (stderr writes synchronously; use for
//                                       crash debugging. default: stderr until
//                                       a binding attaches, then queue)
// Building with -DRTMS_DEBUG=ON makes TRACE the default level.

#include <atomic>
#include <cstdint>
#include <functional>
#include <sstream>
#include <string>
#include <vector>

namespace rtms {
namespace log {

// Numeric values match LogLevel in index.ts and rtms.LogLevel in Python.
enum class Level : int {
    Off   = -1,
    Error = 0,
    Warn  = 1,
    Info  = 2,
    Debug = 3,
    Trace = 4,
};

enum class Sink : int {
    Stderr = 0,   // write synchronously to stderr
    Queue  = 1,   // buffer for the binding to drain
};

struct Record {
    int64_t     timestamp_ms;   // Unix epoch milliseconds
    Level       level;
    std::string component;      // e.g. "core", "events", "sdk"
    std::string message;
    std::string stream_id;      // RTMS stream id when known, else ""
};

// Current level (atomic; cheap to read from any thread).
Level level();
void setLevel(Level level);
bool setLevelFromString(const std::string& name);   // false if unrecognised
const char* levelName(Level level);

inline bool enabled(Level lvl) {
    return lvl != Level::Off && static_cast<int>(lvl) <= static_cast<int>(level());
}

Sink sink();
void setSink(Sink sink);   // ignored when ZM_RTMS_LOG_SINK forces stderr

// Emit a record (no-op if the level is disabled).
void write(Level level, const std::string& component, const std::string& message,
           const std::string& stream_id = "");

// Move all queued records out (oldest first). Called by bindings.
std::vector<Record> drain();

// Number of records discarded because the queue was full since the last drain.
uint64_t droppedSinceLastDrain();

// Maximum queued records before the oldest are dropped (default 10000).
void setQueueCapacity(size_t capacity);

}  // namespace log
}  // namespace rtms

// RTMS_LOG(level, component, stream_id, expr): the stream expression is only
// evaluated when the level is enabled.
//   RTMS_LOG(Trace, "events", stream_, "subscribe events=" << ids);
#define RTMS_LOG(LVL, COMPONENT, STREAM_ID, EXPR)                                  \
    do {                                                                           \
        if (::rtms::log::enabled(::rtms::log::Level::LVL)) {                       \
            std::ostringstream rtms_log_oss_;                                      \
            rtms_log_oss_ << EXPR;                                                 \
            ::rtms::log::write(::rtms::log::Level::LVL, (COMPONENT),               \
                               rtms_log_oss_.str(), (STREAM_ID));                  \
        }                                                                          \
    } while (0)

#endif  // RTMS_LOG_H
