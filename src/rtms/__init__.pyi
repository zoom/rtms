"""
Zoom RTMS SDK - Python Type Stubs
Real-Time Media Streaming SDK for Python
"""

from typing import Callable, Dict, Any, Optional, List, Literal, Mapping, TypedDict, Union
from concurrent.futures import Executor
from typing import Awaitable, Coroutine

# ============================================================================
# Data Classes
# ============================================================================

class Session:
    """Information about a Zoom meeting session"""
    @property
    def sessionId(self) -> str: ...
    @property
    def streamId(self) -> str: ...
    @property
    def meetingId(self) -> str: ...
    @property
    def statTime(self) -> int: ...
    @property
    def status(self) -> int: ...
    @property
    def isActive(self) -> bool: ...
    @property
    def isPaused(self) -> bool: ...

class Participant:
    """Information about a participant in a Zoom meeting"""
    @property
    def id(self) -> int: ...
    @property
    def name(self) -> str: ...

class AiTargetLanguage:
    """A single target language entry from an AI interpreter stream"""
    @property
    def lid(self) -> int: ...
    @property
    def toneId(self) -> int: ...
    @property
    def voiceId(self) -> str: ...
    @property
    def engine(self) -> str: ...
    @property
    def userIds(self) -> list[int]:
        """Participant user ids this target applies to (empty when not provided). Unsigned 32-bit."""
        ...
    # snake_case aliases
    @property
    def tone_id(self) -> int: ...
    @property
    def voice_id(self) -> str: ...
    @property
    def user_ids(self) -> list[int]: ...

class AiInterpreter:
    """AI interpreter metadata attached to an audio stream"""
    @property
    def lid(self) -> int: ...
    @property
    def timestamp(self) -> int: ...
    @property
    def channelNum(self) -> int: ...
    @property
    def sampleRate(self) -> int: ...
    @property
    def voiceCloneConsent(self) -> int:
        """Voice-clone consent flag (0 when not provided)"""
        ...
    @property
    def targets(self) -> list[AiTargetLanguage]: ...
    # snake_case aliases
    @property
    def channel_num(self) -> int: ...
    @property
    def sample_rate(self) -> int: ...
    @property
    def voice_clone_consent(self) -> int: ...

class Metadata:
    """Metadata about a participant in a Zoom meeting"""
    @property
    def userName(self) -> str:
        """Display name ("" when not provided, e.g. for ZCC audio/transcript)"""
        ...
    @property
    def userId(self) -> int: ...
    @property
    def channelId(self) -> str:
        """ZCC channel id. ZCC audio/transcript carry no user id:
        attribute speech by channelId. "" when not provided or unsupported."""
        ...
    @property
    def startTs(self) -> int:
        """Start timestamp in ms (for transcripts: start of the utterance)"""
        ...
    @property
    def endTs(self) -> int:
        """End timestamp in ms (for transcripts: end of the utterance)"""
        ...
    @property
    def aiInterpreter(self) -> AiInterpreter: ...
    # snake_case aliases
    @property
    def user_name(self) -> str: ...
    @property
    def user_id(self) -> int: ...
    @property
    def channel_id(self) -> str: ...
    @property
    def start_ts(self) -> int: ...
    @property
    def end_ts(self) -> int: ...
    @property
    def ai_interpreter(self) -> AiInterpreter: ...

# ============================================================================
# Parameter Classes
# ============================================================================

class AudioParams:
    """
    Audio streaming parameters with sensible defaults.

    Default values (work out-of-box for per-participant audio):
    - content_type: RAW_AUDIO (2)
    - codec: OPUS (4)
    - sample_rate: SR_48K (3)
    - channel: STEREO (2)
    - data_opt: AUDIO_MULTI_STREAMS (2) - enables userId in audio metadata
    - duration: 20 ms
    - frame_size: 960 samples (48kHz × 20ms)

    Users can omit setAudioParams() entirely or override individual fields.
    """
    def __init__(
        self,
        content_type: int = 2,
        codec: int = 4,
        sample_rate: int = 3,
        channel: int = 2,
        data_opt: int = 2,
        duration: int = 20,
        frame_size: int = 960
    ) -> None: ...

    @property
    def contentType(self) -> int: ...
    @contentType.setter
    def contentType(self, value: int) -> None: ...

    @property
    def codec(self) -> int: ...
    @codec.setter
    def codec(self, value: int) -> None: ...

    @property
    def sampleRate(self) -> int: ...
    @sampleRate.setter
    def sampleRate(self, value: int) -> None: ...

    @property
    def channel(self) -> int: ...
    @channel.setter
    def channel(self, value: int) -> None: ...

    @property
    def dataOpt(self) -> int: ...
    @dataOpt.setter
    def dataOpt(self, value: int) -> None: ...

    @property
    def duration(self) -> int: ...
    @duration.setter
    def duration(self, value: int) -> None: ...

    @property
    def frameSize(self) -> int: ...
    @frameSize.setter
    def frameSize(self, value: int) -> None: ...

class VideoParams:
    """Video streaming parameters"""
    def __init__(
        self,
        content_type: int = 0,
        codec: int = 0,
        resolution: int = 0,
        data_opt: int = 0,
        fps: int = 0
    ) -> None: ...

    @property
    def contentType(self) -> int: ...
    @contentType.setter
    def contentType(self, value: int) -> None: ...

    @property
    def codec(self) -> int: ...
    @codec.setter
    def codec(self, value: int) -> None: ...

    @property
    def resolution(self) -> int: ...
    @resolution.setter
    def resolution(self, value: int) -> None: ...

    @property
    def dataOpt(self) -> int: ...
    @dataOpt.setter
    def dataOpt(self, value: int) -> None: ...

    @property
    def fps(self) -> int: ...
    @fps.setter
    def fps(self, value: int) -> None: ...

class DeskshareParams:
    """Deskshare streaming parameters"""
    def __init__(
        self,
        content_type: int = 0,
        codec: int = 0,
        resolution: int = 0,
        fps: int = 0
    ) -> None: ...

    @property
    def contentType(self) -> int: ...
    @contentType.setter
    def contentType(self, value: int) -> None: ...

    @property
    def codec(self) -> int: ...
    @codec.setter
    def codec(self, value: int) -> None: ...

    @property
    def resolution(self) -> int: ...
    @resolution.setter
    def resolution(self, value: int) -> None: ...

    @property
    def fps(self) -> int: ...
    @fps.setter
    def fps(self, value: int) -> None: ...

    @property
    def data_opt(self) -> int:
        """Accepted for symmetry with VideoParams but not sent to the SDK:
        deskshare has no data option, so setting it has no effect."""
        ...
    @data_opt.setter
    def data_opt(self, value: int) -> None: ...

class TranscriptParams:
    """Transcript streaming parameters (see Client.set_transcript_params)"""
    def __init__(self) -> None: ...

    @property
    def content_type(self) -> int:
        """Content type (default TEXT, 5)."""
        ...
    @content_type.setter
    def content_type(self, value: int) -> None: ...
    @property
    def contentType(self) -> int: ...
    @contentType.setter
    def contentType(self, value: int) -> None: ...

    @property
    def src_language(self) -> int:
        """Source language (TranscriptLanguage); -1 (NONE) lets the server auto-detect."""
        ...
    @src_language.setter
    def src_language(self, value: int) -> None: ...
    @property
    def srcLanguage(self) -> int: ...
    @srcLanguage.setter
    def srcLanguage(self, value: int) -> None: ...

    @property
    def enable_lid(self) -> bool:
        """Enable language identification (default True)."""
        ...
    @enable_lid.setter
    def enable_lid(self, value: bool) -> None: ...
    @property
    def enableLid(self) -> bool: ...
    @enableLid.setter
    def enableLid(self, value: bool) -> None: ...

# ============================================================================
# Callback Types
# ============================================================================

class EventParticipantInfo(TypedDict):
    """Participant info for event callbacks"""
    userId: int
    userName: str  # Optional in leave events

ParticipantEventCallback = Callable[
    [Literal['join', 'leave'], int, List[EventParticipantInfo]], None
]
"""Callback for participant join/leave events: (event, timestamp, participants)"""

ActiveSpeakerEventCallback = Callable[[int, int, str], None]
"""Callback for active speaker events: (timestamp, userId, userName)"""

SharingEventCallback = Callable[
    [Literal['start', 'stop'], int, Optional[int], Optional[str]], None
]
"""Callback for sharing events: (event, timestamp, userId?, userName?)"""

EventExCallback = Callable[[str], None]
"""Callback for raw JSON event data: (eventData)"""

# ============================================================================
# Client Class
# ============================================================================
# EventLoop and EventLoopPool
# ============================================================================

class EventLoop:
    """
    An SDK I/O thread that owns one or more Client lifecycles.

    Manages alloc/join/poll/release on a single dedicated OS thread, satisfying
    the C SDK's thread-affinity requirement.
    """
    def __init__(self, poll_interval: float = 0.01, name: Optional[str] = None) -> None: ...

    @property
    def client_count(self) -> int: ...

    def add(self, client: 'Client') -> None:
        """Assign a client to this loop. Must be called before client.join()."""
        ...

    def run(self, stop_on_empty: bool = False) -> None:
        """Run the event loop on the current thread (blocking)."""
        ...

    async def run_async(self, stop_on_empty: bool = False) -> None:
        """Run the event loop as an asyncio coroutine."""
        ...

    def start(self) -> 'EventLoop':
        """Start the event loop in a background daemon thread. Returns self."""
        ...

    def stop(self) -> None:
        """Signal the loop to stop after the current poll cycle."""
        ...

    def join(self, timeout: Optional[float] = None) -> None:
        """Wait for the background thread to finish (only valid after start())."""
        ...


class EventLoopPool:
    """
    A pool of EventLoops for distributing clients across N loops.

    run() and run_async() drive every loop on one thread: the C SDK only works
    on the thread that initialized it. Use executor= for parallel callbacks.

    Example::

        pool = rtms.EventLoopPool(threads=4)

        @rtms.on_webhook_event
        def handle(payload):
            client = rtms.Client(executor=EXECUTOR)
            client.on_audio_data(on_audio)
            pool.add(client)
            client.join(payload['payload'])

        await pool.run_async()
    """
    def __init__(
        self,
        threads: int = 4,
        poll_interval: float = 0.01,
        strategy: Literal['least_loaded', 'round_robin'] = 'least_loaded',
    ) -> None: ...

    @property
    def loops(self) -> List[EventLoop]: ...

    @property
    def client_count(self) -> int: ...

    def add(self, client: 'Client') -> EventLoop:
        """Route client to a loop per the strategy. Returns the assigned EventLoop."""
        ...

    def run(self, stop_on_empty: bool = False) -> None:
        """Run all loops on the current thread (blocking)."""
        ...

    async def run_async(self, stop_on_empty: bool = False) -> None:
        """Run all loops as concurrent asyncio coroutines."""
        ...

    def stop(self) -> None:
        """Stop all loops."""
        ...


# ============================================================================

class Client:
    """RTMS Client for connecting to Zoom real-time media streams"""

    def __init__(self, executor: Optional[Executor] = None) -> None: ...

    def __enter__(self) -> "Client": ...
    def __exit__(self, *_: Any) -> bool: ...

    @staticmethod
    def initialize(ca_path: str, is_verify_cert: int = 1, agent: Optional[str] = None) -> None:
        """Initialize the RTMS SDK"""
        ...

    @staticmethod
    def uninitialize() -> None:
        """Uninitialize the RTMS SDK"""
        ...

    def join(
        self,
        meeting_uuid: Optional[str] = None,
        webinar_uuid: Optional[str] = None,
        session_id: Optional[str] = None,
        engagement_id: Optional[str] = None,
        rtms_stream_id: Optional[str] = None,
        server_urls: Optional[str] = None,
        signature: Optional[str] = None,
        timeout: int = -1,
        ca: Optional[str] = None,
        client: Optional[str] = None,
        secret: Optional[str] = None,
        poll_interval: int = 10,
        **kwargs: Any
    ) -> bool:
        """Join a Zoom RTMS session.

        For Meeting SDK events (meeting.rtms_started), use meeting_uuid.
        For Webinar events (webinar.rtms_started), use webinar_uuid.
        For Video SDK events (session.rtms_started), use session_id.
        For ZCC events (engagement.rtms_started), use engagement_id.
        """
        ...

    def poll(self) -> None:
        """Poll for events (call periodically)"""
        ...

    def release(self) -> None:
        """Release client resources"""
        ...

    def alloc(self) -> None:
        """Allocate the C SDK handle. Called by the owning EventLoop's thread;
        applications normally never call it directly."""
        ...

    def is_allocated(self) -> bool:
        """True once alloc() has created the C SDK handle."""
        ...

    def subscribe_video(self, user_id: int, subscribe: bool) -> None:
        """Subscribe to (or unsubscribe from) one participant's video.

        Use with VideoParams.dataOpt = DataOption.VIDEO_SINGLE_INDIVIDUAL_STREAM.
        The result arrives via on_video_subscribed().
        """
        ...
    def subscribeVideo(self, user_id: int, subscribe: bool) -> None: ...

    def on_participant_video(self, callback: Callable[[List[int], bool], None]) -> None:
        """Register a callback for participant video on/off: (user_ids, is_on)."""
        ...
    def onParticipantVideo(self, callback: Callable[[List[int], bool], None]) -> None: ...

    def on_video_subscribed(self, callback: Callable[[int, int, str], None]) -> None:
        """Register a callback for subscribe_video() results: (user_id, status, error)."""
        ...
    def onVideoSubscribed(self, callback: Callable[[int, int, str], None]) -> None: ...

    def leave(self) -> bool:
        """Leave the RTMS session"""
        ...

    def stop(self) -> bool:
        """Stop the RTMS client (alias for leave)"""
        ...

    def uuid(self) -> str:
        """Get meeting UUID"""
        ...

    def stream_id(self) -> str:
        """Get stream ID"""
        ...
    def streamId(self) -> str:
        """Get stream ID (legacy camelCase alias)"""
        ...

    def enable_audio(self, enable: bool) -> None:
        """Enable/disable audio streaming"""
        ...
    def enableAudio(self, enable: bool) -> None:
        """Enable/disable audio streaming (legacy camelCase alias)"""
        ...

    def enable_video(self, enable: bool) -> None:
        """Enable/disable video streaming"""
        ...
    def enableVideo(self, enable: bool) -> None:
        """Enable/disable video streaming (legacy camelCase alias)"""
        ...

    def enable_transcript(self, enable: bool) -> None:
        """Enable/disable transcript streaming"""
        ...
    def enableTranscript(self, enable: bool) -> None:
        """Enable/disable transcript streaming (legacy camelCase alias)"""
        ...

    def enable_deskshare(self, enable: bool) -> None:
        """Enable/disable deskshare streaming"""
        ...
    def enableDeskshare(self, enable: bool) -> None:
        """Enable/disable deskshare streaming (legacy camelCase alias)"""
        ...

    def set_audio_params(self, params: AudioParams) -> None:
        """Set audio parameters"""
        ...
    def setAudioParams(self, params: AudioParams) -> None:
        """Set audio parameters (legacy camelCase alias)"""
        ...

    def set_video_params(self, params: VideoParams) -> None:
        """Set video parameters"""
        ...
    def setVideoParams(self, params: VideoParams) -> None:
        """Set video parameters (legacy camelCase alias)"""
        ...

    def set_deskshare_params(self, params: DeskshareParams) -> None:
        """Set deskshare parameters"""
        ...
    def setDeskshareParams(self, params: DeskshareParams) -> None:
        """Set deskshare parameters (legacy camelCase alias)"""
        ...

    def set_transcript_params(self, params: TranscriptParams) -> None:
        """Set transcript parameters"""
        ...
    def setTranscriptParams(self, params: TranscriptParams) -> None:
        """Set transcript parameters (legacy camelCase alias)"""
        ...

    def set_proxy(self, proxy_type: str, proxy_url: str) -> None:
        """Configure a proxy for SDK connections (cannot be combined with SRT transport)"""
        ...
    def setProxy(self, proxy_type: str, proxy_url: str) -> None:
        """Configure a proxy for SDK connections (legacy camelCase alias)"""
        ...

    def set_transport_protocol(self, protocol: int) -> None:
        """
        Select the media transport (TransportProtocol.WEBSOCKET default, or SRT). Call before join().

        Raises:
            RTMSException: invalid value; SRT when SDK_FEATURES['SRT'] == 0 ("not supported
                by the RTMS SDK on this platform"); SRT combined with set_proxy(); after join().
        """
        ...
    def setTransportProtocol(self, protocol: int) -> None:
        """Select the media transport (camelCase alias)"""
        ...

    def set_message_format(self, format: int) -> None:
        """
        Select the SDK <-> server message format (MessageFormat.JSON default, or PROTOBUF). Call before join().

        Raises:
            RTMSException: invalid value; PROTOBUF when SDK_FEATURES['PROTOBUF'] == 0; after join().
        """
        ...
    def setMessageFormat(self, format: int) -> None:
        """Select the message format (camelCase alias)"""
        ...

    def set_application_layer_encryption(self, enable: bool) -> None:
        """Enable/disable application-layer encryption of media payloads (off by default). Call before join()."""
        ...
    def setApplicationLayerEncryption(self, enable: bool) -> None:
        """Enable/disable application-layer encryption (camelCase alias)"""
        ...

    def set_json_mode(self, enable: bool) -> None:
        """
        Enable/disable JSON mode: media is configured with the SDK's JSON handshake and
        delivered through on_audio_data_json / on_chat_data_json. Call before join().

        Raises:
            RTMSException: True when SDK_FEATURES['SET_OPTION'] == 0; after join().
        """
        ...
    def setJsonMode(self, enable: bool) -> None:
        """Enable/disable JSON mode (camelCase alias)"""
        ...

    def enable_chat(self, enable: bool) -> None:
        """Enable/disable meeting chat data (see SDK_FEATURES['CHAT'])"""
        ...
    def enableChat(self, enable: bool) -> None:
        """Enable/disable meeting chat data (camelCase alias)"""
        ...

    def get_subscribed_events(self) -> List[int]:
        """Event types the SDK accepted (diagnostics)"""
        ...
    def getSubscribedEvents(self) -> List[int]: ...
    def get_pending_events(self) -> List[int]:
        """Event types queued until the client is allocated / join is confirmed (diagnostics)"""
        ...
    def getPendingEvents(self) -> List[int]: ...
    def get_failed_subscriptions(self) -> List[int]:
        """Event types the SDK rejected when queued subscriptions were flushed (diagnostics)"""
        ...
    def getFailedSubscriptions(self) -> List[int]: ...

    def on_join_confirm(self, callback: Callable[[int], None]) -> None:
        """Register join confirm callback"""
        ...
    def onJoinConfirm(self, callback: Callable[[int], None]) -> None:
        """Register join confirm callback (legacy camelCase alias)"""
        ...

    def on_session_update(self, callback: Callable[[int, Session], None]) -> None:
        """Register session update callback"""
        ...
    def onSessionUpdate(self, callback: Callable[[int, Session], None]) -> None:
        """Register session update callback (legacy camelCase alias)"""
        ...

    def on_user_update(self, callback: Callable[[int, Participant], None]) -> None:
        """Register a participant join/leave callback, called once per participant.

        Driven by the participant join and leave events, which are subscribed
        automatically. ``op`` is USER_JOIN or USER_LEAVE. For the event timestamp
        and batched participants, use on_participant_event.
        """
        ...
    def onUserUpdate(self, callback: Callable[[int, Participant], None]) -> None:
        """Register user update callback (legacy camelCase alias)"""
        ...

    def _wrap_callback(self, callback: Callable) -> Callable:
        """Wrap a callback for executor or asyncio dispatch."""
        ...

    def on_audio_data(self, callback: Callable[[bytes, int, int, Metadata], None]) -> None:
        """Register audio data callback. Supports executor and async coroutines."""
        ...
    onAudioData: Callable  # camelCase alias

    def on_video_data(self, callback: Callable[[bytes, int, int, Metadata], None]) -> None:
        """Register video data callback. Supports executor and async coroutines."""
        ...
    onVideoData: Callable  # camelCase alias

    def on_deskshare_data(self, callback: Callable[[bytes, int, int, Metadata], None]) -> None:
        """Register deskshare data callback. Supports executor and async coroutines."""
        ...
    onDeskshareData: Callable  # camelCase alias

    def on_transcript_data(self, callback: Callable[[bytes, int, int, Metadata], None]) -> None:
        """Register transcript data callback. Supports executor and async coroutines."""
        ...
    onTranscriptData: Callable  # camelCase alias

    def on_chat_data(self, callback: Callable[[bytes, int, int, Metadata], None]) -> None:
        """
        Register a meeting chat callback. Supports executor and async coroutines.

        When chat is not supported by this platform's SDK (SDK_FEATURES['CHAT'] == 0)
        a warning is logged and the callback never fires.
        """
        ...
    onChatData: Callable  # camelCase alias

    def on_audio_data_json(self, callback: Callable[[bytes, int, str], None]) -> None:
        """
        Register an audio JSON-mode callback. Supports executor and async coroutines.

        Requires set_json_mode(True). When JSON mode is not supported by this platform's SDK
        (SDK_FEATURES['SET_OPTION'] == 0) a warning is logged and the callback never fires.
        """
        ...
    onAudioDataJson: Callable

    def on_chat_data_json(self, callback: Callable[[bytes, int, str], None]) -> None:
        """
        Register a chat JSON-mode callback. Supports executor and async coroutines.

        Requires set_json_mode(True). When JSON mode is not supported by this platform's SDK
        (SDK_FEATURES['SET_OPTION'] == 0) a warning is logged and the callback never fires.
        """
        ...
    onChatDataJson: Callable

    def on_leave(self, callback: Callable[[int], None]) -> None:
        """Register leave callback. Polling of this client stops automatically after it returns."""
        ...
    def onLeave(self, callback: Callable[[int], None]) -> None:
        """Register leave callback (legacy camelCase alias)"""
        ...

    def on_participant_event(self, callback: ParticipantEventCallback) -> bool:
        """
        Register participant join/leave event callback.

        This automatically subscribes to EVENT_PARTICIPANT_JOIN and EVENT_PARTICIPANT_LEAVE.

        Args:
            callback: Function called with (event, timestamp, participants)
                - event: 'join' or 'leave'
                - timestamp: Unix timestamp in milliseconds
                - participants: List of participant info dicts with userId and userName

        Returns:
            True if callback was set successfully
        """
        ...
    def onParticipantEvent(self, callback: ParticipantEventCallback) -> bool:
        """Register participant join/leave event callback (legacy camelCase alias)"""
        ...

    def on_active_speaker_event(self, callback: ActiveSpeakerEventCallback) -> bool:
        """
        Register active speaker change event callback.

        This automatically subscribes to EVENT_ACTIVE_SPEAKER_CHANGE.

        Args:
            callback: Function called with (timestamp, userId, userName)
                - timestamp: Unix timestamp in milliseconds
                - userId: The user ID of the active speaker
                - userName: The display name of the active speaker

        Returns:
            True if callback was set successfully
        """
        ...
    def onActiveSpeakerEvent(self, callback: ActiveSpeakerEventCallback) -> bool:
        """Register active speaker change event callback (legacy camelCase alias)"""
        ...

    def on_sharing_event(self, callback: SharingEventCallback) -> bool:
        """
        Register sharing start/stop event callback.

        This automatically subscribes to EVENT_SHARING_START and EVENT_SHARING_STOP.
        Note: These events only work when the RTMS app has DESKSHARE scope permission.

        Args:
            callback: Function called with (event, timestamp, userId, userName)
                - event: 'start' or 'stop'
                - timestamp: Unix timestamp in milliseconds
                - userId: User ID (only for 'start' events)
                - userName: Display name (only for 'start' events)

        Returns:
            True if callback was set successfully
        """
        ...
    def onSharingEvent(self, callback: SharingEventCallback) -> bool:
        """Register sharing start/stop event callback (legacy camelCase alias)"""
        ...

    def on_media_connection_interrupted(self, callback: Callable[[int], None]) -> bool:
        """
        Register media connection interrupted event callback.

        This automatically subscribes to EVENT_MEDIA_CONNECTION_INTERRUPTED.

        Args:
            callback: Function called with (timestamp,) when media connection is interrupted

        Returns:
            True if callback was set successfully
        """
        ...
    def onMediaConnectionInterrupted(self, callback: Callable[[int], None]) -> bool:
        """Register media connection interrupted event callback (legacy camelCase alias)"""
        ...

    def on_event_ex(self, callback: EventExCallback) -> bool:
        """
        Register raw JSON event callback.

        This provides access to the raw JSON event data from the SDK.
        Use this when you need custom event handling or access to all event types.
        This callback is called IN ADDITION to typed callbacks, not instead of.

        Args:
            callback: Function called with raw JSON string

        Returns:
            True if callback was set successfully
        """
        ...
    def onEventEx(self, callback: EventExCallback) -> bool:
        """Register raw JSON event callback (legacy camelCase alias)"""
        ...

    def subscribe_event(self, events: List[int]) -> None:
        """
        Subscribe to receive specific event types.

        Note: Typed event callbacks (on_participant_event, on_active_speaker_event, etc.)
        automatically subscribe to their respective events. Subscriptions made before
        join() are queued and sent once the join is confirmed.

        Args:
            events: List of event type constants (e.g., [EVENT_PARTICIPANT_JOIN, EVENT_PARTICIPANT_LEAVE])

        Raises:
            RTMSException: if the SDK rejects an immediate (post-join) subscription
        """
        ...
    def subscribeEvent(self, events: List[int]) -> None:
        """Subscribe to event types (legacy camelCase alias)"""
        ...

    def unsubscribe_event(self, events: List[int]) -> bool:
        """
        Unsubscribe from specific event types.

        Args:
            events: List of event type constants (e.g., [EVENT_PARTICIPANT_JOIN, EVENT_PARTICIPANT_LEAVE])

        Returns:
            True if unsubscription was successful
        """
        ...
    def unsubscribeEvent(self, events: List[int]) -> bool:
        """Unsubscribe from event types (legacy camelCase alias)"""
        ...

    def on_webhook_event(
        self,
        callback: Optional[Callable[[Dict[str, Any]], None]] = None,
        port: Optional[int] = None,
        path: Optional[str] = None,
        secret: Optional[str] = None,
        verify: Optional[bool] = None
    ) -> Callable[[Dict[str, Any]], None]:
        """Register webhook event handler (verifies x-zm-signature when a webhook secret is available)"""
        ...

# ============================================================================
# Constants - Media Types
# ============================================================================

MEDIA_TYPE_AUDIO: int
MEDIA_TYPE_VIDEO: int
MEDIA_TYPE_DESKSHARE: int
MEDIA_TYPE_TRANSCRIPT: int
MEDIA_TYPE_CHAT: int
MEDIA_TYPE_ALL: int

# ============================================================================
# Constants - Session Events
# ============================================================================

SESSION_EVENT_ADD: int
SESSION_EVENT_STOP: int
SESSION_EVENT_PAUSE: int
SESSION_EVENT_RESUME: int

# ============================================================================
# Constants - User Events
# ============================================================================

USER_JOIN: int
USER_LEAVE: int

# ============================================================================
# Constants - Event Types (for subscribeEvent/unsubscribeEvent)
# These match EVENT_TYPE from Zoom's C SDK
# ============================================================================

EVENT_UNDEFINED: int
EVENT_FIRST_PACKET_TIMESTAMP: int
EVENT_ACTIVE_SPEAKER_CHANGE: int
EVENT_PARTICIPANT_JOIN: int
EVENT_PARTICIPANT_LEAVE: int
EVENT_SHARING_START: int
EVENT_SHARING_STOP: int
EVENT_MEDIA_CONNECTION_INTERRUPTED: int
EVENT_PARTICIPANT_VIDEO_ON: int
EVENT_PARTICIPANT_VIDEO_OFF: int
EVENT_CONSUMER_ANSWERED: int
EVENT_CONSUMER_END: int
EVENT_USER_ANSWERED: int
EVENT_USER_END: int
EVENT_USER_HOLD: int
EVENT_USER_UNHOLD: int
EVENT_CHAT_GROUP_CREATE: int
EVENT_CHAT_GROUP_DELETE: int
EVENT_CHAT_GROUP_MEMBERS_ADD: int
EVENT_CHAT_GROUP_MEMBERS_DELETE: int
EVENT_CHAT_GROUP_MEMBER_STATUS_UPDATE: int

# Platform the native module was built for, e.g. "linux-x64" or "darwin-arm64"
SDK_PLATFORM: str
# Capabilities of the RTMS SDK this module was built against (1 = supported):
# keys SET_OPTION, SRT, PROTOBUF, CHAT, CHANNEL_ID
SDK_FEATURES: Dict[str, int]

# ============================================================================
# Constants - Status Codes
# ============================================================================

RTMS_SDK_OK: int
RTMS_SDK_FAILURE: int
RTMS_SDK_TIMEOUT: int
RTMS_SDK_NOT_EXIST: int
RTMS_SDK_WRONG_TYPE: int
RTMS_SDK_INVALID_STATUS: int
RTMS_SDK_INVALID_ARGS: int

SESS_STATUS_ACTIVE: int
SESS_STATUS_PAUSED: int

# ============================================================================
# Parameter Enums
# ============================================================================

from enum import IntEnum

class AudioContentType(IntEnum): ...
class AudioCodec(IntEnum): ...
class AudioSampleRate(IntEnum): ...
class AudioChannel(IntEnum): ...

class DataOption(IntEnum):
    UNDEFINED: int
    AUDIO_MIXED_STREAM: int
    AUDIO_MULTI_STREAMS: int
    VIDEO_SINGLE_ACTIVE_STREAM: int
    VIDEO_SINGLE_INDIVIDUAL_STREAM: int
    VIDEO_MIXED_GALLERY_VIEW: int

AudioDataOption = DataOption  # legacy alias
VideoDataOption = DataOption  # legacy alias

class VideoContentType(IntEnum): ...
class VideoCodec(IntEnum): ...
class VideoResolution(IntEnum): ...

class MediaDataType(IntEnum): ...
class SessionState(IntEnum): ...
class StreamState(IntEnum): ...
class EventType(IntEnum): ...
class ZccVoiceEventType(IntEnum):
    """Zoom Contact Center voice events (includes CONFERENCE_PARTICIPANT_LEFT=29)"""
    ...
class EventCode(IntEnum):
    """Globally unique event codes: common 0-999, meeting 1000-1999, ZCC 2000-2999, Zoom Phone 3000-3999"""
    ...
class TransportProtocol(IntEnum):
    WEBSOCKET: int
    SRT: int
class MessageFormat(IntEnum):
    JSON: int
    PROTOBUF: int
class MessageType(IntEnum): ...
class StopReason(IntEnum): ...
class TranscriptLanguage(IntEnum): ...

# ============================================================================
# SDK Initialization Functions
# ============================================================================

def initialize(ca_path: Optional[str] = None) -> bool:
    """
    Initialize the RTMS SDK.

    Note: The SDK is automatically initialized when you create a Client instance.
    You only need to call this if you want to initialize with a custom CA path.

    Args:
        ca_path: Path to the CA certificate file.

    Returns:
        True if initialization was successful
    """
    ...

def uninitialize() -> bool:
    """
    Uninitialize the RTMS SDK.

    Call this when you're done using the SDK to release resources.

    Returns:
        True if uninitialization was successful
    """
    ...

# ============================================================================
# Utility Functions
# ============================================================================

def generate_signature(client: str, secret: str, uuid: str, stream_id: str) -> str:
    """
    Generate a signature for RTMS authentication.

    Args:
        client: Zoom OAuth client ID
        secret: Zoom OAuth client secret
        uuid: Meeting UUID
        stream_id: RTMS stream ID

    Returns:
        Hex-encoded HMAC-SHA256 signature
    """
    ...

# ============================================================================
# Webhook Functions
# ============================================================================

def onWebhookEvent(
    callback: Optional[Callable[[Dict[str, Any]], None]] = None,
    port: Optional[int] = None,
    path: Optional[str] = None,
    secret: Optional[str] = None,
    verify: Optional[bool] = None
) -> Callable[[Dict[str, Any]], None]:
    """
    Start a webhook server to receive events from Zoom.

    This function creates an HTTP server that listens for webhook events from Zoom.
    When a webhook event is received, it parses the JSON payload and passes it to
    the provided callback function.

    Can be used as a decorator or a direct function call.

    Args:
        callback: Function to call when a webhook is received
        port: Port to listen on. Defaults to ZM_RTMS_PORT env var or 8080
        path: URL path to listen on. Defaults to ZM_RTMS_PATH env var or '/'
        secret: Webhook Secret Token (defaults to ZM_RTMS_WEBHOOK_SECRET). When available,
            x-zm-signature is verified (401 on failure) and endpoint.url_validation answered.
        verify: Verify signatures (default: True when a secret is available)

    Returns:
        Decorator function if used as a decorator
    """
    ...

# Alias for backwards compatibility
on_webhook_event = onWebhookEvent

def verify_webhook_signature(
    payload: Union[bytes, str, Mapping[str, Any]],
    timestamp: Optional[str],
    signature: Optional[str],
    secret: Optional[str] = None,
    tolerance_seconds: int = 300,
) -> bool:
    """
    Verify a Zoom webhook signature (x-zm-signature). Prefer the raw body bytes.

    Raises:
        ValueError: if no secret is available (pass it or set ZM_RTMS_WEBHOOK_SECRET)
    """
    ...
verifyWebhookSignature = verify_webhook_signature

def webhook_validation_response(plain_token: str, secret: Optional[str] = None) -> Dict[str, str]:
    """Build {"plainToken", "encryptedToken"} for endpoint.url_validation (verified requests only)."""
    ...
webhookValidationResponse = webhook_validation_response

class WebhookResult:
    """Result of a framework-agnostic webhook handler call"""
    status: int
    body: Dict[str, Any]
    headers: Dict[str, str]
    payload: Optional[Dict[str, Any]]
    def json(self) -> str: ...

def webhook_handler(
    callback: Callable[[Dict[str, Any]], Any],
    *,
    secret: Optional[str] = None,
    verify: Optional[bool] = None,
    tolerance_seconds: int = 300,
) -> Callable[[Union[bytes, str, Mapping[str, Any]], Optional[Mapping[str, str]]], WebhookResult]:
    """Framework-agnostic handler: call with (body, headers), get a WebhookResult (FastAPI, Flask, ...)."""
    ...

def webhook_handler_async(
    callback: Callable[[Dict[str, Any]], Any],
    *,
    secret: Optional[str] = None,
    verify: Optional[bool] = None,
    tolerance_seconds: int = 300,
) -> Callable[[Union[bytes, str, Mapping[str, Any]], Optional[Mapping[str, str]]], Awaitable[WebhookResult]]:
    """Async variant of webhook_handler (aiohttp, Starlette, ...); awaits coroutine callbacks."""
    ...

# ============================================================================
# Event Loop Functions
# ============================================================================

def run(
    poll_interval: float = 0.01,
    stop_on_empty: bool = False,
    executor: Optional[Executor] = None,
) -> None:
    """
    Start the RTMS event loop (blocking).

    Polls all active clients in a loop, processing webhook-triggered joins and
    dispatching callbacks. Blocks until KeyboardInterrupt or rtms.stop() is called.

    Args:
        poll_interval: Time in seconds between poll cycles (default: 0.01 = 10ms)
        stop_on_empty: If True, stop when no clients remain (default: False)
        executor: Optional global executor for callback dispatch on all clients that
            do not have their own executor set.

    Example:
        >>> import rtms
        >>> @rtms.onWebhookEvent
        >>> def handle(payload):
        >>>     client = rtms.Client()
        >>>     client.on_transcript_data(lambda d,s,t,m: print(m.userName, d))
        >>>     client.join(payload['payload'])
        >>> rtms.run()
    """
    ...

async def run_async(
    poll_interval: float = 0.01,
    stop_on_empty: bool = False,
    executor: Optional[Executor] = None,
) -> None:
    """
    Start the RTMS event loop as an asyncio coroutine.

    Drop-in async replacement for rtms.run(). Uses asyncio.sleep() instead of
    time.sleep(), yielding control back to the event loop between poll cycles so
    it composes naturally with aiohttp, FastAPI, asyncpg, and other async frameworks.

    Args:
        poll_interval: Time in seconds between poll cycles (default: 0.01 = 10ms)
        stop_on_empty: If True, stop when no clients remain (default: False)
        executor: Optional global executor for callback dispatch.

    Example:
        >>> import asyncio, rtms
        >>> async def main():
        >>>     await asyncio.gather(rtms.run_async(), my_server.start())
        >>> asyncio.run(main())
    """
    ...

def stop() -> None:
    """
    Signal the event loop to stop.

    Call this from another thread or coroutine to gracefully stop rtms.run()
    or rtms.run_async().
    """
    ...

# ============================================================================
# Logging
# ============================================================================

class LogLevel(IntEnum):
    """Available log levels for RTMS SDK logging"""
    OFF: int
    ERROR: int
    WARN: int
    INFO: int
    DEBUG: int
    TRACE: int

class LogFormat:
    """Available log output formats"""
    PROGRESSIVE: str
    JSON: str

TRACE_LOGGING_LEVEL: int  # stdlib logging level used for TRACE with backend='logging' (5)

def log_trace(component: str, message: str, details: Optional[Dict[str, Any]] = None) -> None:
    """Log a trace message"""
    ...

def log_debug(component: str, message: str, details: Optional[Dict[str, Any]] = None) -> None:
    """Log a debug message"""
    ...

def log_info(component: str, message: str, details: Optional[Dict[str, Any]] = None) -> None:
    """Log an info message"""
    ...

def log_warn(component: str, message: str, details: Optional[Dict[str, Any]] = None) -> None:
    """Log a warning message"""
    ...

def log_error(component: str, message: str, details: Optional[Dict[str, Any]] = None) -> None:
    """Log an error message"""
    ...

class LogRecordDict(TypedDict):
    timestamp: str
    level: int
    level_name: str
    component: str
    message: str
    details: Optional[Any]
    stream_id: Optional[str]
    source: Literal['python', 'native']

def configure_logger(options: Dict[str, Any]) -> None:
    """
    Configure the logger.

    Options: level (LogLevel or name, also applied to the native core), format
    ('progressive'|'json'), enabled (bool), backend ('print' default | 'logging'
    for the stdlib logging module, loggers 'rtms.<component>'), sink
    (callable(LogRecordDict) or None).
    """
    ...
