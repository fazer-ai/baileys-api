const prefix = "@baileys-api:cluster";

export const clusterKeys = {
  lease: (phoneNumber: string) => `${prefix}:lease:${phoneNumber}`,
  // Monotonic per-phone counter, bumped on every successful acquire. Owner
  // epochs strictly increase across successive owners, so a stale owner can
  // always be detected by comparing epochs.
  leaseEpoch: (phoneNumber: string) => `${prefix}:lease-epoch:${phoneNumber}`,
  instance: (instanceId: string) => `${prefix}:instance:${instanceId}`,
  instancePattern: `${prefix}:instance:*`,
  handoff: (phoneNumber: string) => `${prefix}:handoff:${phoneNumber}`,
  cooldown: (phoneNumber: string) => `${prefix}:cooldown:${phoneNumber}`,
  // Backoff state for phones whose reconnect cycles keep failing — see
  // cluster/quarantineStore.ts.
  quarantine: (phoneNumber: string) => `${prefix}:quarantine:${phoneNumber}`,
  // Backoff state for phones whose sends keep stalling — see
  // cluster/sendStallStore.ts. Deliberately a sibling of `quarantine` rather
  // than the same key: quarantine means "do not CLAIM this phone", this means
  // "do not RESTART it again yet", and a healthy open clears quarantine (which
  // a stall restart produces seconds later, so the backoff would never grow).
  sendStall: (phoneNumber: string) => `${prefix}:send-stall:${phoneNumber}`,
  eventsChannel: `${prefix}:events`,
};

export const mediaOwnerKey = (messageId: string) =>
  `@baileys-api:media-owner:${messageId}`;

// Held while one connection downloads a message's media, so the other
// connections that received the same message (every member of a group gets
// the same key.id) wait for that file instead of downloading it again.
export const mediaClaimKey = (messageId: string) =>
  `@baileys-api:media-claim:${messageId}`;

// What is stored under a message id's media file, as one JSON record written
// in the same transaction as the owner key: the owner, the fileSha256 and type
// of the media it came from, the sha256 of the stored bytes and when they were
// stored. The id alone does not identify the bytes (the send endpoint accepts a
// caller-chosen messageId), so a stored file is only reused for a message whose
// media matches the record, and only while the file still matches it.
export const mediaRecordKey = (messageId: string) =>
  `@baileys-api:media-record:${messageId}`;
