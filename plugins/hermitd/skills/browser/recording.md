# Recording a browser task

These rules cover the agent's browser only. Read the syntax with `skills get core --ref video-recording` through the wrapper.

Record only when the operator asks to see how a task went or asks for a recording. Record at a low frame rate with the visible cursor and a contact sheet, into a temporary folder outside the project.

Stop the recording before any step that shows a secret (a sign-in page, a Take over link, a saved login, `browser-store-copied`), and start a new one after it. Never record a person in control of the browser.

Send the contact sheet image first, in the same conversation, with the channel's own attachment tool. Send the video only if the operator asks for it. Delete both files once they are sent or the operator declines the video.

If recording fails because ffmpeg is missing, say so in one line and offer screenshots instead. The fix is installing ffmpeg on the host, or adding `ffmpeg` to `docker.packages` when voice-note transcription is off. Change nothing yourself.
