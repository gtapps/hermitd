/** The address a tool's sign-in ends on, as pasted in chat: this machine, with a one-use code in it. */
export const CALLBACK_ADDRESS = /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/[^\s<>|"]*[?&](?:amp;)?code=[^\s<>|"]*/i;
