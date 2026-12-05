# Recording a browser task

These rules cover the agent's browser only. Read the syntax with `skills get core --ref video-recording` through the wrapper, with a named `--session` as for `skills get core`.

Record only when the operator asks to see how a task went or asks for a recording. Record at a low frame rate with the visible cursor and a contact sheet, into a temporary folder outside the project. A recording captures only the tab that is active when it starts, so start it in the tab the task works in.

Stop the recording before any step that shows a secret (a sign-in page, a Take over link, a saved login, `browser-store-copied`), and start a new one only once that step is over: after the hand back, and for `browser-store-copied` after `saved` or a cancel. Never record a person in control of the browser. The wrapper refuses `record stop` while a person has control or a store is armed. If a store is already armed with a recording running, cancel it with `browser-store-copied-cancel`, stop the recording, reopen the console page and run `browser-store-copied` again. Stop the recording before you release the claim or close the browser.

Send the contact sheet image first, in the same conversation, with the channel's own attachment tool. Send the video only if the operator asks for it. Delete both files once they are sent or the operator declines the video.

If recording fails because ffmpeg is missing, say so in one line and offer screenshots instead. The fix is installing ffmpeg on the host, or adding `ffmpeg` to `docker.packages` when voice-note transcription is off. Change nothing yourself.
