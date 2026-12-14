// OpenClaw plugin entry for hermitd-relay. The SDK import is dynamic so a missing or
// renamed GatewayClient shows up in the self-check instead of failing the plugin load:
// the claim hooks keep holding allowlisted chats either way.
import { createBridge } from "./bridge.js";

export default {
  id: "hermitd-relay",
  name: "hermitd relay",
  description: "Hands allowlisted conversations to a hermitd agent instead of an OpenClaw agent turn",
  register(api) {
    createBridge(api, async () => (await import("openclaw/plugin-sdk/gateway-runtime")).GatewayClient);
  },
};
