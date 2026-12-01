import { lanClientScript } from "../../../../../internal/voice/lan-client-sdk.ts";
import { LAN_REMOTE_AUDIO_SCRIPT } from "./client-audio-script.ts";

export const LAN_REMOTE_CLIENT_SCRIPT = lanClientScript(
	LAN_REMOTE_AUDIO_SCRIPT,
);
