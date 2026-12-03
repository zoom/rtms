// Playwright selectors for the Meeting SDK Web Client View UI (checked against
// @zoom/meetingsdk 6.10.5). Client View has no camera API, so camera on/off
// and some fallbacks click the toolbar. Each entry is a list tried in order:
// class names first, then aria-label / visible text, which survive restyling.

export const SELECTORS = {
  // Preview page (shown unless disablePreview is honored).
  previewJoin: [
    'button.preview-join-button:not(.preview-join-app-button)',
    'role=button[name=/^join$/i]',
  ],

  // Audio dialog and footer audio button.
  joinComputerAudio: [
    'button.join-audio-by-voip__join-btn',
    'role=button[name=/join audio by computer/i]',
    'button:has-text("Join Audio by Computer")',
  ],
  footerJoinAudio: [
    'button.join-audio-container__btn[aria-label="join audio"]',
    'role=button[name=/^join audio$/i]',
  ],
  unmute: [
    'button.join-audio-container__btn[aria-label="unmute my microphone"]',
    'role=button[name=/^unmute my microphone$/i]',
    '#foot-bar button:has-text("Unmute")',
  ],
  muted: ['button.join-audio-container__btn[aria-label="unmute my microphone"]'],
  unmuted: ['button.join-audio-container__btn[aria-label="mute my microphone"]'],

  // Footer video button: aria-label is "start my video" / "stop my video".
  startVideo: [
    'button.send-video-container__btn[aria-label="start my video"]',
    'role=button[name=/^start (my )?video$/i]',
    '#foot-bar button:has-text("Start Video")',
  ],
  stopVideo: [
    'button.send-video-container__btn[aria-label="stop my video"]',
    'role=button[name=/^stop (my )?video$/i]',
    '#foot-bar button:has-text("Stop Video")',
  ],

  // Screen share.
  shareEntry: [
    'button.sharing-entry-button-container',
    'role=button[name=/^share screen$/i]',
  ],
  stopShare: [
    'button.sharer-button--stop',
    'role=button[name=/^stop share$/i]',
    'button:has-text("Stop Share")',
    'button:has-text("Stop Sharing")',
  ],

  // Leave: footer button, then the confirmation popup's "Leave Meeting".
  leave: ['button.footer__leave-btn', 'role=button[name=/^leave$/i]'],
  leaveConfirm: ['role=button[name=/^leave meeting$/i]', 'button:has-text("Leave Meeting")'],
};

// Text of buttons on informational dialogs that are safe to dismiss (consent
// / disclaimer / notice popups). Never includes anything that leaves.
export const DISMISS_BUTTON_TEXT = /^(got it|ok|okay|continue|i agree|agree|accept|confirm|close)$/i;
