import type { OpenClawConfig, RuntimeEnv } from "openclaw/plugin-sdk";
import type { NimConfig, NimSessionType } from "./types.js";
import { sendMessageNim, replyMessageNim, splitMessageIntoChunks } from "./send.js";
import { sendImageNim, sendFileNim, sendAudioNim, sendVideoNim, inferMessageType } from "./media.js";
import { getNimRuntime } from "./runtime.js";

/**
 * Reply payload type from Clawdbot SDK
 */
type ReplyPayload = {
  text?: string;
  mediaUrl?: string;
  mediaUrls?: string[];
  channelData?: Record<string, unknown>;
};

/**
 * Create a reply dispatcher for NIM messages.
 * Uses the Clawdbot SDK's createReplyDispatcherWithTyping for proper integration.
 */
export function createNimReplyDispatcher(params: {
  cfg: OpenClawConfig;
  agentId: string;
  runtime: RuntimeEnv;
  senderId: string;
  sessionType?: NimSessionType;
  /** 原始消息的 V2NIMMessage 对象，用于群组回复引用 */
  originalRawMsg?: unknown;
  /** @ 机器人的发送者 accid，用于群组回复强制推送 */
  originalSenderId?: string;
}) {
  const { cfg, runtime, senderId, sessionType = "p2p", originalRawMsg, originalSenderId } = params;
  const nimCfg = cfg.channels?.nim as NimConfig | undefined;
  const log = runtime?.log ?? console.log;
  const chunkLimit = nimCfg?.advanced?.textChunkLimit ?? 4000;

  // Fix: freeze the reply target at dispatcher creation time so that even if the
  // outer `senderId` variable were ever reassigned in a future refactor, the
  // deliver closure always sends to the correct conversation partner.
  // A unique dispatcherId is generated for each instance to make concurrent-request
  // log traces unambiguous — critical for diagnosing cross-conversation reply leaks.
  const boundSenderId = senderId;
  const dispatcherId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  if (!boundSenderId) {
    throw new Error(`[nim] createNimReplyDispatcher: senderId must not be empty (dispatcherId: ${dispatcherId})`);
  }

  // Get the core runtime which has the full channel.reply interface
  const core = getNimRuntime();

  log(
    `[nim] reply dispatcher created — id: ${dispatcherId}, session: ${sessionType}, target: ${boundSenderId}, atSender: ${originalSenderId ?? "n/a"}`,
  );

  /**
   * Deliver function that sends a reply message to NIM.
   * Called by the SDK dispatcher for each block/tool/final reply.
   *
   * IMPORTANT: all sends use `boundSenderId` (captured at creation time) rather
   * than reading `senderId` from the outer scope each time.  This makes it
   * explicit that the target is fixed for the lifetime of this dispatcher and
   * prevents accidental misrouting if the surrounding code is ever refactored.
   *
   * @param payload - The reply payload containing text and/or media
   */
  const deliver = async (payload: ReplyPayload, info?: { kind: string }): Promise<void> => {
    const mediaList = payload.mediaUrls ?? (payload.mediaUrl ? [payload.mediaUrl] : []);
    const text = payload.text ?? "";

    log(`[nim][${dispatcherId}] delivering reply — target: ${boundSenderId}, kind: ${info?.kind ?? "unknown"}, text length: ${text.length}, media count: ${mediaList.length}`);

    // If no content, skip
    if (!text && mediaList.length === 0) {
      log(`[nim][${dispatcherId}] skipping empty reply payload — target: ${boundSenderId}`);
      return;
    }

    try {
      // Send media first if present
      if (mediaList.length > 0) {
        for (const mediaUrl of mediaList) {
          const mediaType = inferMessageType(mediaUrl);
          log(
            `[nim][${dispatcherId}] sending media — target: ${boundSenderId}, type: ${mediaType}, file: ${mediaUrl}`,
          );
          
          if (mediaType === "image") {
            await sendImageNim({ cfg, to: boundSenderId, imagePath: mediaUrl });
          } else if (mediaType === "audio") {
            // For audio files, we need duration - for now use a default duration
            // In a real implementation, you might want to extract this from the file metadata
            await sendAudioNim({ cfg, to: boundSenderId, audioPath: mediaUrl, duration: 0 });
          } else if (mediaType === "video") {
            // For video files, we need duration, width, and height - for now use defaults
            // In a real implementation, you might want to extract these from the file metadata
            await sendVideoNim({ 
              cfg, 
              to: boundSenderId, 
              videoPath: mediaUrl, 
              duration: 0, 
              width: 1920, 
              height: 1080 
            });
          } else {
            await sendFileNim({ cfg, to: boundSenderId, filePath: mediaUrl });
          }
          log(`[nim][${dispatcherId}] media sent — target: ${boundSenderId}`);
        }
      }

      // Send text if present
      if (text) {
        const isTeamReply = (sessionType === "team" || sessionType === "superTeam") && originalRawMsg && originalSenderId;
        log(
          `[nim][${dispatcherId}] reply mode selected — target: ${boundSenderId}, session: ${sessionType}, reply: ${isTeamReply ? "quoted" : "standard"}`,
        );
        const chunks = splitMessageIntoChunks(text, chunkLimit);
        log(`[nim][${dispatcherId}] reply chunking — target: ${boundSenderId}, chunks: ${chunks.length}, limit: ${chunkLimit}`);
        for (const chunk of chunks) {
          if (isTeamReply) {
            log(
              `[nim][${dispatcherId}] sending reply chunk — target: ${boundSenderId}, session: ${sessionType}, force-push: [${originalSenderId}]`,
            );
            const result = await replyMessageNim({
              cfg,
              to: boundSenderId,
              text: chunk,
              originalMsg: originalRawMsg,
              forcePushAccountIds: [originalSenderId],
              sessionType,
            });
            log(
              `[nim][${dispatcherId}] reply result — target: ${boundSenderId}, message id: ${result.msgId ?? "unknown"}, status: ${result.success ? "sent" : "failed"}`,
            );
          } else {
            const result = await sendMessageNim({
              cfg,
              to: boundSenderId,
              text: chunk,
              sessionType,
            });
            if (!result.success) {
              log(`[nim][${dispatcherId}] send failed — target: ${boundSenderId}, error: ${result.error ?? "unknown"}`);
            }
          }
          log(
            `[nim][${dispatcherId}] reply chunk sent — target: ${boundSenderId}, length: ${chunk.length}${isTeamReply ? `, mention: ${originalSenderId}` : ""}`,
          );
        }
      }
    } catch (err) {
      log(`[nim][${dispatcherId}] reply send failed — target: ${boundSenderId}, error: ${String(err)}`);
      throw err;
    }
  };

  // Use the SDK's createReplyDispatcherWithTyping for proper dispatcher structure
  const { dispatcher, replyOptions: sdkReplyOptions, markDispatchIdle } = 
    core.channel.reply.createReplyDispatcherWithTyping({
      deliver,
      humanDelay: { mode: "off" },
      onIdle: () => {
        log(`[nim][${dispatcherId}] reply dispatcher idle — target: ${boundSenderId}`);
      },
      onError: (err: Error, info: { kind: string }) => {
        log(`[nim][${dispatcherId}] reply dispatcher error — target: ${boundSenderId}, kind: ${info.kind}, error: ${String(err)}`);
      },
      onSkip: (_payload: unknown, info: { kind: string; reason: string }) => {
        log(`[nim][${dispatcherId}] reply skipped by normalizer — target: ${boundSenderId}, kind: ${info.kind}, reason: ${info.reason}`);
      },
    });

  const replyOptions = {
    channel: "nim" as const,
    targetId: boundSenderId,
    ...sdkReplyOptions,
  };

  return {
    dispatcher,
    replyOptions,
    markDispatchIdle,
    isIdle: () => false, // The SDK dispatcher handles idle state internally
  };
}
