import type { Store } from "../core.js";

// Sets up the agent owner's private chat in its own workspace, so no group shares its notes or
// connections. Does nothing if the chat already exists.
export async function ensurePrivateChat(store: Store, { botId, ownerId, budgetMicros }: { botId: string; ownerId: string; budgetMicros: number }): Promise<void> {
  // A private chat's id is the person's user id.
  if (await store.resolveChat(botId, ownerId)) return;
  const workspaceId = `private-${botId}-${ownerId}`;
  await store.seed({
    botId, workspaceId, name: "Private chat", ownerId, budgetMicros, grants: [],
    scopes: [{ id: workspaceId, workspaceId, chatId: ownerId, name: "Private chat", kind: "dm", ownerId, active: true, workspacePublic: false, timezone: "UTC", policyRevision: 1, collectedSince: Date.now(), budgetMicros }],
    memberships: [{ scopeId: workspaceId, userId: ownerId, role: "member" }],
  });
}
