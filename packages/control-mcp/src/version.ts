import { readOwnVersion } from "@wemind/wechat-ilink-core";

export const VERSION = readOwnVersion(import.meta.url, "@wemind/control-mcp") ?? "0.0.0-unknown";
